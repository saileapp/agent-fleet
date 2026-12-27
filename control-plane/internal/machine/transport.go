package machine

import (
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"sync"
	"time"

	"github.com/hashicorp/yamux"
)

const Suffix = ".af-machine.invalid"
const timeout = 10 * time.Second
const maxMessage = 128 << 10

// Requests carry only workspace configuration. The local executor chooses all
// host paths, container names, Docker options and the image.
type Request struct {
	Op               string
	Workspace        string
	Token, Key, Next string
	Env              []string
	Memory           int64
	CPU              int
}
type reply struct {
	State  string
	Failed bool
}
type Executor interface {
	Do(context.Context, string, Request) (string, error)
	Agent(context.Context, string) (net.Conn, error)
}
type link struct {
	mu      sync.Mutex
	session *yamux.Session
}
type Hub struct {
	dir     string
	allowed func(string) bool
	links   sync.Map
}

func NewHub(dir string) (*Hub, error) {
	if dir == "" {
		return nil, errors.New("missing machine registry")
	}
	if err := os.MkdirAll(dir, 0700); err != nil {
		return nil, err
	}
	s, err := os.Stat(dir)
	if err != nil {
		return nil, err
	}
	if !s.IsDir() || s.Mode().Perm()&0077 != 0 {
		return nil, errors.New("machine registry must be a private directory (0700)")
	}
	return &Hub{dir: dir}, nil
}
func (h *Hub) link(id string) *link {
	v, _ := h.links.LoadOrStore(id, &link{})
	return v.(*link)
}

func muxConfig() *yamux.Config {
	cfg := yamux.DefaultConfig()
	cfg.LogOutput = io.Discard
	cfg.StreamOpenTimeout = timeout
	cfg.ConnectionWriteTimeout = timeout
	cfg.StreamCloseTimeout = 5 * time.Second
	return cfg
}

func (h *Hub) Serve(l net.Listener) error {
	pending := make(chan struct{}, 64)
	for {
		c, e := l.Accept()
		if e != nil {
			return e
		}
		select {
		case pending <- struct{}{}:
			go func() {
				defer func() { <-pending }()
				if h.accept(c) != nil {
					c.Close()
				}
			}()
		default:
			c.Close()
		}
	}
}

func (h *Hub) accept(c net.Conn) error {
	c.SetDeadline(time.Now().Add(timeout))
	var i Invitation
	if json.NewDecoder(io.LimitReader(c, 2048)).Decode(&i) != nil || !validID.MatchString(i.Member) || len(i.Credential) != 64 {
		return denied
	}
	if h.allowed != nil && !h.allowed(i.Member) {
		return denied
	}
	if _, err := os.Stat(file(h.dir, i.Member)); err != nil {
		return denied
	}
	l := h.link(i.Member)
	l.mu.Lock()
	defer l.mu.Unlock()
	r, err := read(h.dir, i.Member)
	if err != nil {
		return denied
	}
	ip, _, _ := net.SplitHostPort(c.RemoteAddr().String())
	if r.Source != "" && ip != r.Source {
		return denied
	}
	if (h.allowed != nil && (r.Operation != "boot" || r.Source == "")) || (h.allowed == nil && r.Operation != "") {
		return denied
	}
	if r.Credential == "" {
		if r.Ticket == "" || !r.Expires.After(time.Now()) || r.Ticket != digest(i.Ticket) {
			return denied
		}
		r.Credential = digest(i.Credential)
		r.Ticket = ""
		if err = writeFile(file(h.dir, i.Member), r); err != nil {
			return err
		}
	} else if r.Credential != digest(i.Credential) {
		return denied
	}
	if _, err = c.Write([]byte{1}); err != nil {
		return err
	}
	c.SetDeadline(time.Time{})
	sess, err := yamux.Client(c, muxConfig())
	if err != nil {
		return err
	}
	if l.session != nil {
		l.session.Close()
	}
	l.session = sess
	return nil
}

var ErrOffline = errors.New("remote machine is offline or not enrolled")

func (h *Hub) Online(id string) bool {
	l := h.link(id)
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.session != nil && !l.session.IsClosed()
}
func (h *Hub) open(ctx context.Context, id string, kind byte) (net.Conn, error) {
	if !validID.MatchString(id) {
		return nil, ErrOffline
	}
	l := h.link(id)
	l.mu.Lock()
	s := l.session
	l.mu.Unlock()
	if s == nil || s.IsClosed() {
		return nil, ErrOffline
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	ch := make(chan net.Conn)
	child, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	go func() {
		stream, err := s.Open()
		if err != nil {
			stream = nil
		}
		select {
		case ch <- stream:
		case <-child.Done():
			if stream != nil {
				stream.Close()
			}
		}
	}()
	select {
	case <-child.Done():
		return nil, child.Err()
	case stream := <-ch:
		if stream == nil {
			return nil, ErrOffline
		}
		stream.SetWriteDeadline(time.Now().Add(timeout))
		if _, err := stream.Write([]byte{kind}); err != nil {
			stream.Close()
			return nil, err
		}
		stream.SetWriteDeadline(time.Time{})
		return stream, nil
	}
}
func (h *Hub) Dial(ctx context.Context, id string) (net.Conn, error) { return h.open(ctx, id, 'A') }

func (h *Hub) Call(ctx context.Context, id string, req Request) (string, error) {
	c, err := h.open(ctx, id, 'C')
	if err != nil {
		return "", err
	}
	defer c.Close()
	stop := context.AfterFunc(ctx, func() { c.Close() })
	defer stop()
	c.SetDeadline(time.Now().Add(90 * time.Second))
	if err = json.NewEncoder(c).Encode(req); err != nil {
		return "", err
	}
	var res reply
	if err = json.NewDecoder(io.LimitReader(c, 1024)).Decode(&res); err != nil {
		return "", err
	}
	if res.Failed {
		return "", fmt.Errorf("runner %s failed", req.Op)
	}
	switch res.State {
	case "starting", "running", "stopped", "none":
		return res.State, nil
	}
	return "", errors.New("invalid worker state")
}

// Connect runs one TLS session. The service manager retries on disconnect.
func Connect(ctx context.Context, addr, path string, config *tls.Config, exec Executor) error {
	id, e := loadIdentity(path)
	if e != nil {
		return e
	}
	d := tls.Dialer{Config: config, NetDialer: &net.Dialer{Timeout: timeout}}
	c, e := d.DialContext(ctx, "tcp", addr)
	if e != nil {
		return e
	}
	defer c.Close()
	stop := context.AfterFunc(ctx, func() { c.Close() })
	defer stop()
	c.SetDeadline(time.Now().Add(timeout))
	if e = json.NewEncoder(c).Encode(id); e != nil {
		return e
	}
	var ack [1]byte
	if _, e = io.ReadFull(c, ack[:]); e != nil || ack[0] != 1 {
		return denied
	}
	if id.Ticket != "" {
		id.Ticket = ""
		if e = writeFile(path, id); e != nil {
			return e
		}
	}
	c.SetDeadline(time.Time{})
	sess, e := yamux.Server(c, muxConfig())
	if e != nil {
		return e
	}
	defer sess.Close()
	slots := make(chan struct{}, 128)
	for {
		stream, e := sess.Accept()
		if e != nil {
			return e
		}
		select {
		case slots <- struct{}{}:
			go func() { defer func() { <-slots }(); serveStream(ctx, stream, id.Member, exec) }()
		default:
			stream.Close()
		}
	}
}

func serveStream(ctx context.Context, c net.Conn, id string, exec Executor) {
	defer c.Close()
	c.SetDeadline(time.Now().Add(timeout))
	var kind [1]byte
	if _, err := io.ReadFull(c, kind[:]); err != nil {
		return
	}
	switch kind[0] {
	case 'C':
		var q Request
		if json.NewDecoder(io.LimitReader(c, maxMessage)).Decode(&q) != nil || !validID.MatchString(q.Workspace) {
			return
		}
		switch q.Op {
		case "start", "state", "stop":
		default:
			return
		}
		c.SetDeadline(time.Now().Add(90 * time.Second))
		child, cancel := context.WithTimeout(ctx, 85*time.Second)
		defer cancel()
		state, err := exec.Do(child, id, q)
		json.NewEncoder(c).Encode(reply{State: state, Failed: err != nil})
	case 'A':
		a, err := exec.Agent(ctx, id)
		if err != nil {
			return
		}
		defer a.Close()
		c.SetDeadline(time.Time{})
		done := make(chan struct{})
		go func() { io.Copy(a, c); close(done); a.Close() }()
		io.Copy(c, a)
		c.Close()
		<-done
	}
}
