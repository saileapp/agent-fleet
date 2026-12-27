package machine

import (
	"context"
	"errors"
	"fmt"
	"log"
	"os"
	"sync"
	"time"
)

// Provider owns cloud resources. Ensure returns after a durable launch decision.
// Ready verifies placement before the runner can enroll. Release must retain data.
type Provider interface {
	Ensure(context.Context, string) error
	Ready(context.Context, string) (bool, error)
	Release(ctx context.Context, member string, stopped bool) error
}
type Controller struct {
	Hub      *Hub
	Provider Provider // nil means permanently assigned operator-owned hosts
	jobs     sync.Map
}
type job struct {
	mu     sync.Mutex
	cancel context.CancelFunc
	done   chan struct{}
	err    error
}

func (c *Controller) job(id string) *job {
	v, _ := c.jobs.LoadOrStore(id, &job{})
	return v.(*job)
}
func (c *Controller) State(ctx context.Context, id, workspace string) (string, error) {
	j := c.job(id)
	if !j.mu.TryLock() {
		return "starting", nil
	}
	active, last := j.cancel != nil, j.err
	j.mu.Unlock()
	if active {
		return "starting", nil
	}
	if !c.Hub.Online(id) {
		r, e := read(c.Hub.dir, id)
		if e != nil && !os.IsNotExist(e) {
			return "starting", e
		}
		// State-only callers must not treat unreachable compute as safe to erase.
		if r.Operation != "" || r.Credential != "" {
			return "starting", errors.Join(ErrOffline, last)
		}
		return "stopped", last
	}
	child, stop := context.WithTimeout(ctx, 5*time.Second)
	defer stop()
	s, e := c.Hub.Call(child, id, Request{Op: "state", Workspace: workspace})
	if e != nil {
		return "starting", e
	}
	if s == "none" {
		s = "stopped"
	}
	if s == "stopped" && last != nil {
		return s, last
	}
	return s, nil
}

func (c *Controller) Start(ctx context.Context, id string, q Request) error {
	if !validID.MatchString(id) || !validID.MatchString(q.Workspace) || q.Token == "" {
		return denied
	}
	j := c.job(id)
	j.mu.Lock()
	defer j.mu.Unlock()
	if j.cancel != nil {
		return nil
	}
	j.err = nil
	q.Op = "start"
	if c.Provider == nil {
		_, err := c.Hub.Call(ctx, id, q)
		return err
	}
	if err := c.Provider.Ensure(ctx, id); err != nil {
		return err
	}
	// Droplet initialization routinely takes longer than the caller's HTTP lease.
	boot, cancel := context.WithTimeout(context.Background(), 10*time.Minute)
	done := make(chan struct{})
	j.cancel, j.done = cancel, done
	go func() {
		defer cancel()
		err := c.launch(boot, id, q)
		j.mu.Lock()
		j.err = err
		j.cancel = nil
		close(done)
		j.mu.Unlock()
		if err != nil {
			log.Printf("remote workspace %s: launch incomplete, compute may still be billed; check provider and request stop: %v", id, err)
		}
	}()
	return nil
}

func (c *Controller) launch(ctx context.Context, id string, q Request) error {
	tick := time.NewTicker(5 * time.Second)
	defer tick.Stop()
	for {
		ready, err := c.Provider.Ready(ctx, id)
		if err != nil {
			return err
		}
		if ready && c.Hub.Online(id) {
			_, err = c.Hub.Call(ctx, id, q)
			return err
		}
		select {
		case <-ctx.Done():
			return fmt.Errorf("waiting for runner: %w", ctx.Err())
		case <-tick.C:
		}
	}
}

func (c *Controller) Stop(ctx context.Context, id, workspace string) error {
	j := c.job(id)
	for {
		j.mu.Lock()
		if j.cancel == nil {
			break
		}
		done := j.done
		j.cancel()
		j.mu.Unlock()
		select {
		case <-done:
		case <-ctx.Done():
			return ctx.Err()
		}
	}
	defer j.mu.Unlock()
	online := c.Hub.Online(id)
	if online {
		if state, e := c.Hub.Call(ctx, id, Request{Op: "stop", Workspace: workspace}); e != nil {
			return e
		} else if state != "stopped" {
			return errors.New("workspace stop unconfirmed")
		}
	} else if c.Provider == nil {
		return ErrOffline
	}
	if c.Provider != nil {
		if err := c.Provider.Release(ctx, id, online); err != nil {
			return err
		}
	}
	j.err = nil
	return nil
}
