// Package sandboxrelay binds sandbox requests to Fleet's authenticated member.
package sandboxrelay

import (
	"bytes"
	"context"
	"io"
	"mime"
	"net"
	"net/http"
	"time"
)

// New sends only the request body over a private Unix socket. In particular,
// the browser cannot supply identity headers, credentials or a destination.
func New(socket string) func(http.ResponseWriter, *http.Request, string, string) {
	client := &http.Client{
		Transport: &http.Transport{DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			return (&net.Dialer{}).DialContext(ctx, "unix", socket)
		}},
		Timeout:       30 * time.Second,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
	return func(w http.ResponseWriter, r *http.Request, tenant, member string) {
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		if media, _, err := mime.ParseMediaType(r.Header.Get("Content-Type")); err != nil || media != "application/json" {
			http.Error(w, "expected JSON", http.StatusUnsupportedMediaType)
			return
		}
		if tenant == "" || member == "" {
			http.Error(w, "membership required", 403)
			return
		}
		body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, 64<<10))
		if err != nil {
			http.Error(w, "invalid sandbox request", 400)
			return
		}
		req, err := http.NewRequestWithContext(r.Context(), "POST", "http://localhost/dispatch", bytes.NewReader(body))
		if err != nil {
			http.Error(w, "invalid sandbox request", 400)
			return
		}
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("X-Fleet-Tenant", tenant)
		req.Header.Set("X-Fleet-Member", member)
		res, err := client.Do(req)
		if err != nil {
			http.Error(w, "sandbox service unavailable", 503)
			return
		}
		defer res.Body.Close()
		switch res.Header.Get("Content-Type") {
		case "application/json":
			w.Header().Set("Content-Type", "application/json")
		case "application/gzip":
			w.Header().Set("Content-Type", "application/gzip")
			w.Header().Set("Content-Disposition", `attachment; filename="workspace.tar.gz"`)
		default:
			http.Error(w, "invalid sandbox response", 502)
			return
		}
		w.WriteHeader(res.StatusCode)
		_, _ = io.Copy(w, res.Body)
	}
}
