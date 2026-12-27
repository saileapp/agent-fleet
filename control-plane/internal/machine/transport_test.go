package machine

import (
	"bufio"
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

const member = "abcdef0123456789abcdef0123456789"
const other = "0123456789abcdef0123456789abcdef"

type fakeWorker struct {
	mu     sync.Mutex
	state  string
	agent  string
	member string
	got    Request
}

func (f *fakeWorker) Do(_ context.Context, id string, q Request) (string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if id != f.member {
		return "", denied
	}
	switch q.Op {
	case "start":
		f.state = "running"
		f.got = q
	case "stop":
		f.state = "stopped"
	}
	return f.state, nil
}
func (f *fakeWorker) Agent(ctx context.Context, id string) (net.Conn, error) {
	if id != f.member {
		return nil, denied
	}
	return new(net.Dialer).DialContext(ctx, "tcp", f.agent)
}
func newTestHub(t *testing.T) (*Hub, string, *tls.Config) {
	t.Helper()
	dir := filepath.Join(t.TempDir(), "registry")
	h, e := NewHub(dir)
	if e != nil {
		t.Fatal(e)
	}
	server := httptest.NewTLSServer(http.NotFoundHandler())
	pool := x509.NewCertPool()
	pool.AddCert(server.Certificate())
	cfg := &tls.Config{Certificates: server.TLS.Certificates, MinVersion: tls.VersionTLS13}
	server.Close()
	l, e := tls.Listen("tcp", "127.0.0.1:0", cfg)
	if e != nil {
		t.Fatal(e)
	}
	t.Cleanup(func() { l.Close() })
	go h.Serve(l)
	return h, l.Addr().String(), &tls.Config{RootCAs: pool, MinVersion: tls.VersionTLS13}
}
func waitFor(t *testing.T, f func() bool) {
	t.Helper()
	for until := time.Now().Add(4 * time.Second); time.Now().Before(until); {
		if f() {
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatal("timed out")
}
func join(t *testing.T, h *Hub, addr, path string, cfg *tls.Config, f *fakeWorker) context.CancelFunc {
	t.Helper()
	ctx, cancel := context.WithCancel(t.Context())
	done := make(chan error, 1)
	go func() { done <- Connect(ctx, addr, path, cfg, f) }()
	t.Cleanup(cancel)
	waitFor(t, func() bool {
		select {
		case err := <-done:
			t.Fatal(err)
		default:
		}
		i, err := loadIdentityReadOnly(path)
		return err == nil && i.Ticket == "" && h.Online(f.member)
	})
	return cancel
}
func loadIdentityReadOnly(p string) (Invitation, error) {
	b, e := os.ReadFile(p)
	var i Invitation
	if e == nil {
		e = json.Unmarshal(b, &i)
	}
	return i, e
}

func TestEnrollment(t *testing.T) {
	h, addr, cfg := newTestHub(t)
	dir := t.TempDir()
	p := filepath.Join(dir, "id")
	if e := Invite(h.dir, member, p); e != nil {
		t.Fatal(e)
	}
	if e := Invite(h.dir, member, p+"-duplicate"); e == nil {
		t.Fatal("duplicate invite")
	}
	orig, _ := loadIdentityReadOnly(p)
	if e := exclusive(p+"-copy", orig); e != nil {
		t.Fatal(e)
	}
	f := &fakeWorker{member: member}
	cancel := join(t, h, addr, p, cfg, f)
	if e := Connect(t.Context(), addr, p+"-copy", cfg, f); !errors.Is(e, denied) {
		t.Fatal("reused ticket", e)
	}
	cancel()
	waitFor(t, func() bool { return !h.Online(member) })
	join(t, h, addr, p, cfg, f)
	if e := Invite(h.dir, other, p+"-expired"); e != nil {
		t.Fatal(e)
	}
	r, _ := read(h.dir, other)
	r.Expires = time.Now().Add(-time.Minute)
	if e := writeFile(file(h.dir, other), r); e != nil {
		t.Fatal(e)
	}
	if e := Connect(t.Context(), addr, p+"-expired", cfg, f); !errors.Is(e, denied) {
		t.Fatal("expired ticket accepted", e)
	}
	if e := Invite(h.dir, "../x", p+"-bad"); e == nil {
		t.Fatal("invalid member")
	}
	if _, e := h.Dial(t.Context(), other); !errors.Is(e, ErrOffline) {
		t.Fatal(e)
	}
}

func TestParallelMembersHTTPAndWebSocket(t *testing.T) {
	h, addr, cfg := newTestHub(t)
	controller := Controller{Hub: h}
	for _, id := range []string{member, other} {
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path == "/ws" {
				ws, err := (&websocket.Upgrader{}).Upgrade(w, r, nil)
				if err != nil {
					return
				}
				defer ws.Close()
				ws.WriteMessage(websocket.TextMessage, []byte(id))
				return
			}
			io.WriteString(w, id)
		}))
		t.Cleanup(server.Close)
		p := filepath.Join(t.TempDir(), "id")
		if e := Invite(h.dir, id, p); e != nil {
			t.Fatal(e)
		}
		f := &fakeWorker{agent: server.Listener.Addr().String(), member: id, state: "stopped"}
		join(t, h, addr, p, cfg, f)
		q := Request{Workspace: id, Token: random(), Key: random(), CPU: 2048, Env: []string{"FOO=test"}}
		if e := controller.Start(t.Context(), id, q); e != nil {
			t.Fatal(e)
		}
		f.mu.Lock()
		if f.got.Token != q.Token || f.got.Key != q.Key || f.got.Env[0] != "FOO=test" {
			t.Error("start fields lost")
		}
		f.mu.Unlock()
	}
	for _, id := range []string{member, other} {
		t.Run(id, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(t.Context(), 4*time.Second)
			defer cancel()
			if s, e := controller.State(ctx, id, id); e != nil || s != "running" {
				t.Fatal(s, e)
			}
			c, e := h.Dial(ctx, id)
			if e != nil {
				t.Fatal(e)
			}
			defer c.Close()
			c.SetDeadline(time.Now().Add(3 * time.Second))
			io.WriteString(c, "GET /healthz HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n")
			resp, e := http.ReadResponse(bufio.NewReader(c), nil)
			if e != nil {
				t.Fatal(e)
			}
			data, _ := io.ReadAll(resp.Body)
			resp.Body.Close()
			if string(data) != id {
				t.Fatal("wrong peer")
			}
			dialer := websocket.Dialer{NetDialContext: func(ctx context.Context, _, _ string) (net.Conn, error) { return h.Dial(ctx, id) }}
			ws, _, e := dialer.DialContext(ctx, "ws://test.invalid/ws", nil)
			if e != nil {
				t.Fatal(e)
			}
			defer ws.Close()
			ws.SetReadDeadline(time.Now().Add(3 * time.Second))
			_, b, e := ws.ReadMessage()
			if e != nil || string(b) != id {
				t.Fatal("websocket", e)
			}
			if e = controller.Stop(ctx, id, id); e != nil {
				t.Fatal(e)
			}
			if s, e := controller.State(ctx, id, id); e != nil || s != "stopped" {
				t.Fatal(s, e)
			}
		})
		if id == member {
			if s, e := controller.State(t.Context(), other, other); e != nil || s != "running" {
				t.Fatal("peer stopped")
			}
		}
	}
}

type slowProvider struct {
	creates, releases int
}

func (f *slowProvider) Ensure(context.Context, string) error { f.creates++; return nil }
func (f *slowProvider) Ready(ctx context.Context, _ string) (bool, error) {
	<-ctx.Done()
	return false, ctx.Err()
}
func (f *slowProvider) Release(context.Context, string, bool) error { f.releases++; return nil }
func TestStopDuringBoot(t *testing.T) {
	h, _, _ := newTestHub(t)
	prov := &slowProvider{}
	c := Controller{Hub: h, Provider: prov}
	q := Request{Workspace: other, Token: strings.Repeat("x", 20)}
	for range 3 {
		if err := c.Start(t.Context(), member, q); err != nil {
			t.Fatal(err)
		}
	}
	if s, e := c.State(t.Context(), member, other); s != "starting" || e != nil {
		t.Fatal(s, e)
	}
	if e := c.Stop(t.Context(), member, other); e != nil {
		t.Fatal(e)
	}
	if prov.creates != 1 || prov.releases != 1 {
		t.Fatal(prov)
	}
}
