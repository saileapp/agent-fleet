package main

import (
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
)

func TestSandboxRelayMembership(t *testing.T) {
	path := filepath.Join(t.TempDir(), "broker.sock")
	ln, err := net.Listen("unix", path)
	if err != nil {
		t.Fatal(err)
	}
	calls := make(chan http.Header, 1)
	srv := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls <- r.Header.Clone()
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"sessions":[]}`)
	})}
	go srv.Serve(ln)
	defer srv.Close()
	cfg, _ := smokeEnv(t)
	t.Setenv("AF_SANDBOX_SOCKET", path)
	mux := buildMux(cfg)
	request := func() *http.Request {
		req := httptest.NewRequest("POST", "/api/sandbox-sessions", strings.NewReader(`{"action":"list"}`))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("X-Fleet-Tenant", "forged")
		req.Header.Set("X-Fleet-Member", "forged")
		req.Header.Set("Cookie", "private=fixture")
		return req
	}
	w := httptest.NewRecorder()
	mux.ServeHTTP(w, request())
	if w.Code != http.StatusOK || w.Body.String() != `{"sessions":[]}` {
		t.Fatalf("relay: %d %s", w.Code, w.Body.String())
	}
	h := <-calls
	for _, key := range []string{"X-Fleet-Tenant", "X-Fleet-Member"} {
		if v := h.Get(key); v == "" || v == "forged" {
			t.Fatalf("untrusted %s", key)
		}
	}
	if h.Get("X-Fleet-Tenant") != cfg.mgr.defaultTenantID || h.Get("Cookie") != "" || len(cfg.mgr.rts) != 0 {
		t.Fatal("unexpected tenant, cookie or workspace")
	}
	preview := request()
	preview.Header.Set("Sec-Fetch-Site", "same-site")
	w = httptest.NewRecorder()
	mux.ServeHTTP(w, preview)
	if w.Code != http.StatusForbidden || len(calls) != 0 {
		t.Fatal("a sibling preview must not be able to run tasks")
	}
	cfg.mgr.authMode = "proxy"
	w = httptest.NewRecorder()
	mux.ServeHTTP(w, request())
	if w.Code != 401 || len(calls) != 0 {
		t.Fatal("missing identity must not reach the broker")
	}
}
