package mcpsrv

import (
	"encoding/json"
	"net"
	"net/http"
	"path/filepath"
	"testing"
)

func TestSandboxMCP(t *testing.T) {
	t.Setenv("AF_SANDBOX_MCP", "1")
	socket := filepath.Join(t.TempDir(), "broker.sock")
	t.Setenv("AF_SANDBOX_SOCKET", socket)
	cp := newMemCP(t, memStore(t), "stopped")
	cp.prin.oauth = true
	cp.allowed = map[string][]string{"claude": {"anthropic-subscription"}}
	a := New(cp)
	cp.prin.scope = scopeRead
	if len(a.mcpToolList(t.Context(), &cp.prin)) != 3 {
		t.Fatal("unexpected read tools")
	}
	cp.prin.scope = scopeWrite
	if len(a.mcpToolList(t.Context(), &cp.prin)) != 8 {
		t.Fatal("unexpected write tools")
	}
	if len(a.MemoryOnly().mcpToolList(t.Context(), &cp.prin)) != 0 {
		t.Fatal("memory endpoint")
	}
	ln, err := net.Listen("unix", socket)
	if err != nil {
		t.Fatal(err)
	}
	server := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "POST" || r.URL.Path != "/mcp" || r.Header.Get("X-Fleet-Tenant") != cp.tenantID || r.Header.Get("X-Fleet-Member") != cp.prin.membershipID || r.Header.Get("Authorization") != "" {
			t.Error("incorrect identity")
		}
		var body struct {
			Tool  string
			Kinds []string
		}
		if json.NewDecoder(r.Body).Decode(&body) != nil || body.Tool != "list_my_sessions" || len(body.Kinds) != 3 {
			t.Errorf("unexpected call %v", body)
		}
		w.Write([]byte(`{"sessions":[]}`))
	})}
	go server.Serve(ln)
	defer server.Close()
	for _, tc := range []struct {
		scope, tool string
		args        map[string]any
	}{
		{scopeRead, "send_to_session", nil}, {scopeWrite, "delete_session", nil}, {scopeWrite, "stop_workspace", nil},
		{scopeWrite, "create_session", map[string]any{"peers": true}}, {scopeRead, "list_my_sessions", map[string]any{"member": "another"}},
	} {
		if _, failed := memCall(t, cp, tc.scope, tc.tool, tc.args); !failed {
			t.Errorf("allowed %s", tc.tool)
		}
	}
	if got, failed := memCall(t, cp, scopeRead, "list_my_sessions", nil); failed || got != `{"sessions":[]}` {
		t.Fatal(got)
	}
	t.Setenv("AF_SANDBOX_SOCKET", "")
	if _, failed := memCall(t, cp, scopeRead, "list_my_sessions", nil); !failed || cp.calls != 0 {
		t.Fatal("workspace fallback")
	}
}
