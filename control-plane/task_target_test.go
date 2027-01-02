package main

import (
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/k-k1/agent-fleet/control-plane/internal/schedsrv"
)

func TestSandboxScheduleWithoutWorker(t *testing.T) {
	path := filepath.Join(t.TempDir(), "task.sock")
	ln, err := net.Listen("unix", path)
	if err != nil {
		t.Fatal(err)
	}
	cfg, _ := smokeEnv(t)
	t.Setenv("AF_SANDBOX_AUTOMATION", "1")
	t.Setenv("AF_SANDBOX_SOCKET", path)
	calls := make(chan map[string]any, 4)
	srv := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("X-Fleet-Member") == "" || r.Header.Get("X-Fleet-Member") == "forged" || r.Header.Get("X-Fleet-Tenant") != cfg.mgr.defaultTenantID || r.Header.Get("Cookie") != "" {
			t.Error("wrong member binding")
			w.WriteHeader(403)
			return
		}
		switch r.URL.Path {
		case "/automation/validate":
			io.WriteString(w, "{}")
		case "/automation/sessions":
			var body map[string]any
			if json.NewDecoder(r.Body).Decode(&body) != nil {
				w.WriteHeader(400)
				return
			}
			calls <- body
			io.WriteString(w, `{"name":"task-1"}`)
		default:
			w.WriteHeader(404)
		}
	})}
	go srv.Serve(ln)
	defer srv.Close()
	mux := buildMux(cfg)
	create := func(site, mode string) *httptest.ResponseRecorder {
		req := httptest.NewRequest("POST", "/api/schedules", strings.NewReader(`{"spec_kind":"cron","spec":"0 9 * * 1-5","session_mode":"`+mode+`","prompt":"Review tests","spec_label":"Daily review","tz":"UTC","repo":"example/project","show_in_sessions":true,"agent_kind":"codex","stop_after_run":true}`))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("X-Fleet-Member", "forged")
		req.Header.Set("Sec-Fetch-Site", site)
		w := httptest.NewRecorder()
		mux.ServeHTTP(w, req)
		return w
	}
	if w := create("same-site", "new"); w.Code != 403 {
		t.Fatalf("sibling origin: %d", w.Code)
	}
	if w := create("same-origin", "assistant"); w.Code < 400 {
		t.Fatal("unsupported schedule accepted")
	}
	w := create("same-origin", "new")
	if w.Code != 201 {
		t.Fatalf("create %d %s", w.Code, w.Body.String())
	}
	var row schedsrv.DTO
	if err := json.Unmarshal(w.Body.Bytes(), &row); err != nil {
		t.Fatal(err)
	}
	sch, ok, err := cfg.mgr.store.GetSchedule(t.Context(), row.ID)
	if !ok || err != nil {
		t.Fatal(err)
	}
	slot := time.Date(2027, 1, 5, 9, 0, 0, 0, time.UTC)
	f := schedsrv.NewWakeFirer(newScheduleCP(cfg.mgr), time.Second, time.Second)
	status, name, err := f.Fire(t.Context(), sch, slot)
	if status != "fired" || name != "task-1" || err != nil {
		t.Fatalf("fire %q %q %v", status, name, err)
	}
	body := <-calls
	if body["kind"] != "codex" || body["dir"] != "example/project" || body["initial_prompt"] != "Review tests" || body["stop_after_turn"] != true || body["idempotency_key"] != "sch_"+row.ID+"@"+slot.Format(time.RFC3339) {
		t.Fatal(body)
	}
	if len(cfg.mgr.rts) != 0 {
		t.Fatal("created a workspace")
	}
	t.Setenv("AF_SANDBOX_SOCKET", "")
	if _, _, err := f.Fire(t.Context(), sch, slot); err == nil || len(cfg.mgr.rts) != 0 {
		t.Fatal("missing broker must fail closed")
	}
}

func TestSandboxQueueWithoutWorker(t *testing.T) {
	cfg, _ := smokeEnv(t)
	path := filepath.Join(t.TempDir(), "task.sock")
	ln, err := net.Listen("unix", path)
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("AF_SANDBOX_AUTOMATION", "1")
	t.Setenv("AF_SANDBOX_SOCKET", path)
	calls := make(chan map[string]any, 4)
	srv := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("X-Fleet-Member") == "" || r.Header.Get("X-Fleet-Tenant") != cfg.mgr.defaultTenantID {
			w.WriteHeader(403)
			return
		}
		if strings.HasSuffix(r.URL.Path, "/reserve") {
			bits := strings.Split(r.URL.Path, "/")
			w.Header().Set("X-AF-Create-Key", bits[len(bits)-2])
			io.WriteString(w, "{}")
			return
		}
		if r.URL.Path != "/automation/sessions" {
			w.WriteHeader(404)
			return
		}
		if r.Method == "GET" {
			io.WriteString(w, `{"queueReport":1,"sessions":[]}`)
			return
		}
		var body map[string]any
		if json.NewDecoder(r.Body).Decode(&body) != nil {
			w.WriteHeader(400)
			return
		}
		calls <- body
		w.Header().Set("X-AF-Create-Key", body["idempotency_key"].(string))
		w.Header().Set("X-AF-Create-Outcome", "created")
		io.WriteString(w, `{"name":"task-1"}`)
	})}
	go srv.Serve(ln)
	defer srv.Close()
	mux := buildMux(cfg)
	ctx := t.Context()
	if err := cfg.mgr.store.SetTenantMemoQueues(ctx, cfg.mgr.defaultTenantID, true); err != nil {
		t.Fatal(err)
	}
	send := func(method, path, payload string) map[string]any {
		req := httptest.NewRequest(method, path, strings.NewReader(payload))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Sec-Fetch-Site", "same-origin")
		w := httptest.NewRecorder()
		mux.ServeHTTP(w, req)
		if w.Code >= 300 {
			t.Fatalf("%s: %d %s", path, w.Code, w.Body.String())
		}
		var out map[string]any
		if err := json.Unmarshal(w.Body.Bytes(), &out); err != nil {
			t.Fatal(err)
		}
		return out
	}
	cat := send("POST", "/api/memo-categories", `{"name":"Queue","repo":"project"}`)
	q := "/api/memo-queues/" + cat["id"].(string)
	send("PUT", q, `{"revision":"","instruction":"Review tests","agentKind":"codex"}`)
	send("POST", "/api/memos", `{"kind":"text","repo":"project","category":"Queue","body":"Review tests"}`)
	send("POST", q+"/fire", "{}")
	f := schedsrv.NewWakeFirer(newScheduleCP(cfg.mgr), time.Second, time.Second)
	runner := memoQueueRunnerFor(cfg.mgr, f)
	for _, d := range runner.Settle(ctx, time.Now()) {
		runner.Send(ctx, d)
	}
	select {
	case body := <-calls:
		if body["kind"] != "codex" || body["source"] != "queue" || body["dir"] != "repos/project" {
			t.Fatal(body)
		}
	default:
		t.Fatal("no delivery")
	}
	if len(cfg.mgr.rts) != 0 {
		t.Fatal("created a workspace")
	}
}
