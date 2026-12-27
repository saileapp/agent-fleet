// af-machine is an operator utility and a single-membership Docker executor.
package main

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"flag"
	"fmt"
	"log"
	"net"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/k-k1/agent-fleet/control-plane/internal/machine"
	"github.com/k-k1/agent-fleet/control-plane/internal/runtime"
)

func main() {
	if err := run(); err != nil {
		log.Fatal(err)
	}
}
func run() error {
	if len(os.Args) < 2 {
		return errors.New("use invite or run")
	}
	fs := flag.NewFlagSet(os.Args[1], flag.ContinueOnError)
	path := fs.String("identity", "", "private identity file (outside member storage)")
	switch os.Args[1] {
	case "invite":
		dir := fs.String("registry", "", "control-plane registry directory")
		id := fs.String("member", "", "membership ID")
		if e := fs.Parse(os.Args[2:]); e != nil {
			return e
		}
		return machine.Invite(*dir, *id, *path)
	case "run":
		addr := fs.String("server", "", "control-plane TLS host:port")
		ca := fs.String("ca", "", "PEM trust bundle")
		root := fs.String("data", "", "absolute persistent workspace directory")
		image := fs.String("image", "", "locally available workspace image pinned by digest")
		if e := fs.Parse(os.Args[2:]); e != nil {
			return e
		}
		prefix, hash, ok := strings.Cut(*image, "@sha256:")
		if !ok || prefix == "" || strings.HasPrefix(prefix, "-") || len(hash) != 64 || strings.Trim(hash, "0123456789abcdef") != "" {
			return errors.New("use image@sha256:<digest>")
		}
		if !filepath.IsAbs(*root) || filepath.Clean(*root) == "/" || strings.ContainsAny(*root, ":\r\n") {
			return errors.New("invalid data directory")
		}
		if s, e := os.Stat(*root); e != nil || !s.IsDir() {
			return errors.New("prepare the persistent data directory before starting")
		}
		pem, e := os.ReadFile(*ca)
		if e != nil {
			return e
		}
		roots := x509.NewCertPool()
		if !roots.AppendCertsFromPEM(pem) {
			return errors.New("invalid server CA")
		}
		f, e := runtime.NewFactory("docker", runtime.Config{Image: *image, AgentHost: "127.0.0.1", Memory: "6g"})
		if e != nil {
			return e
		}
		ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, os.Interrupt)
		defer stop()
		runner := &executor{root: *root, factory: f}
		cfg := &tls.Config{RootCAs: roots, MinVersion: tls.VersionTLS13}
		for ctx.Err() == nil {
			err := machine.Connect(ctx, *addr, *path, cfg, runner)
			if ctx.Err() != nil {
				break
			}
			log.Printf("runner disconnected: %v", err)
			select {
			case <-ctx.Done():
			case <-time.After(5 * time.Second):
			}
		}
		return nil
	default:
		return errors.New("use invite or run")
	}
}

type executor struct {
	root    string
	factory runtime.RuntimeFactory
	mu      sync.Mutex
}

const agentPort = "17700"

func (e *executor) Agent(ctx context.Context, _ string) (net.Conn, error) {
	d := net.Dialer{Timeout: 5 * time.Second}
	return d.DialContext(ctx, "tcp", "127.0.0.1:"+agentPort)
}

func (e *executor) Do(ctx context.Context, id string, q machine.Request) (string, error) {
	e.mu.Lock()
	defer e.mu.Unlock()
	// The runner fixes host paths, image and port. No cloud or operator settings
	// are inherited from the controller. Scope homes to the workspace incarnation.
	// A reused disk must never silently serve an earlier workspace container.
	path := filepath.Join(e.root, ".af-binding")
	expected := id + "/" + q.Workspace
	binding, err := os.ReadFile(path)
	if os.IsNotExist(err) && q.Op == "start" && q.Token != "" {
		f, e := os.OpenFile(path, os.O_WRONLY|os.O_EXCL|os.O_CREATE, 0600)
		if e != nil {
			return "", e
		}
		_, e = f.WriteString(expected)
		if e = errors.Join(e, f.Sync(), f.Close()); e != nil {
			return "", e
		}
	} else if os.IsNotExist(err) && q.Op == "state" {
		return "none", nil
	} else if os.IsNotExist(err) && q.Op == "stop" {
		return "stopped", nil
	} else if err != nil || string(binding) != expected {
		return "", errors.New("worker storage binding mismatch")
	}
	dir := filepath.Join(e.root, id, q.Workspace)
	name := "af-remote-" + id
	w := runtime.Workspace{ID: q.Workspace, MembershipID: id, ContainerName: name, Network: name, DataDir: dir, AgentPort: agentPort, AgentToken: q.Token, CPUUnits: q.CPU, MemBytes: q.Memory}
	for _, item := range append([]string{q.Token, q.Key, q.Next}, q.Env...) {
		if strings.ContainsAny(item, "\r\n\x00") {
			return "", errors.New("invalid environment")
		}
	}
	for _, v := range q.Env {
		k, _, ok := strings.Cut(v, "=")
		if !ok || k == "" || k == "AGENT_TOKEN" || k == "AF_SECRET_KEY" || k == "AF_SECRET_KEY_NEXT" {
			return "", errors.New("reserved environment name")
		}
	}
	rt := e.factory.New(w, runtime.SecretKeys{Key: q.Key, Next: q.Next}, q.Env)
	switch q.Op {
	case "start":
		if q.Token == "" {
			return "", errors.New("missing agent identity")
		}
		if err := rt.Start(ctx); err != nil {
			return "", fmt.Errorf("start workspace: %w", err)
		}
	case "stop":
		if err := rt.Stop(ctx); err != nil {
			return "", err
		}
		if err := exec.CommandContext(ctx, "sync", "-f", e.root).Run(); err != nil {
			return "", err
		}
		return "stopped", nil
	case "state":
	default:
		return "", errors.New("unsupported operation")
	}
	return rt.State(ctx), nil
}
