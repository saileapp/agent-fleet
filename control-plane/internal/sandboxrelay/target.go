package sandboxrelay

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"strings"
	"time"

	"github.com/k-k1/agent-fleet/control-plane/internal/agentsession"
)

// Target is an addressable task service, not a running user machine.
// Its inert URL makes an accidental call through a workspace client fail.
type Target struct {
	socket, tenant, member string
}

func NewTarget(socket, tenant, member string) *Target {
	return &Target{socket, tenant, member}
}
func (*Target) State(context.Context) string { return "running" }
func (*Target) Endpoint() string             { return "task://broker" }
func (*Target) Token() string                { return "" }
func (*Target) Name() string                 { return "sandbox" }
func (*Target) Start(context.Context) error  { return errors.New("no workspace to start") }
func (*Target) Stop(context.Context) error   { return errors.New("no workspace to stop") }

func (t *Target) TaskClient() *http.Client {
	return &http.Client{Transport: t, Timeout: 15 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
}

func (t *Target) RoundTrip(r *http.Request) (*http.Response, error) {
	if t.socket == "" || t.tenant == "" || t.member == "" || r.URL.Scheme != "task" || r.URL.Host != "broker" || r.URL.RawQuery != "" || strings.Contains(r.URL.Path, "..") {
		if r.Body != nil {
			r.Body.Close()
		}
		return nil, errors.New("invalid sandbox target")
	}
	req := r.Clone(r.Context())
	req.URL.Scheme = "http"
	req.URL.Host = "localhost"
	req.Host = "localhost"
	req.URL.Path = "/automation" + r.URL.Path
	req.URL.RawPath = ""
	req.Header = http.Header{}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-Fleet-Tenant", t.tenant)
	req.Header.Set("X-Fleet-Member", t.member)
	transport := &http.Transport{DisableKeepAlives: true, DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, "unix", t.socket)
	}}
	return transport.RoundTrip(req)
}

func (t *Target) Sessions(ctx context.Context) (agentsession.Envelope, error) {
	var rows agentsession.Envelope
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, t.Endpoint()+"/sessions", nil)
	if err != nil {
		return rows, err
	}
	res, err := t.TaskClient().Do(req)
	if err != nil {
		return rows, err
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return rows, errors.New("sandbox session list unavailable")
	}
	err = json.NewDecoder(io.LimitReader(res.Body, 1<<20)).Decode(&rows)
	return rows, err
}

func (t *Target) Allows(ctx context.Context, kind, repo, model string) bool {
	body, _ := json.Marshal(map[string]string{"kind": kind, "dir": repo, "model": model})
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, t.Endpoint()+"/validate", bytes.NewReader(body))
	if err != nil {
		return false
	}
	res, err := t.TaskClient().Do(req)
	if err != nil {
		return false
	}
	defer res.Body.Close()
	return res.StatusCode == http.StatusOK
}

func (t *Target) Targets(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	req, _ := http.NewRequestWithContext(r.Context(), http.MethodGet, t.Endpoint()+"/targets", nil)
	res, err := t.TaskClient().Do(req)
	if err != nil {
		http.Error(w, "task targets unavailable", 503)
		return
	}
	defer res.Body.Close()
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(res.StatusCode)
	_, _ = io.Copy(w, io.LimitReader(res.Body, 64<<10))
}
