package mcpsrv

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"os"
	"time"
)

func sandboxMCPEnabled() bool { return os.Getenv("AF_SANDBOX_MCP") == "1" }

// The same catalog controls discovery and execution. Never fall through to
// workspace tools, even when the socket is unavailable.
func (a API) sandboxTools(p *mcpPrincipal) []mcpTool {
	if !p.oauth || a.memoryOnly || (p.scope != scopeRead && p.scope != scopeWrite) {
		return nil
	}
	var out []mcpTool
	add := func(name, scope, desc string, required []string, fields map[string]string) {
		if scope == scopeWrite && p.scope != scopeWrite {
			return
		}
		props := map[string]any{}
		for k, v := range fields {
			props[k] = map[string]any{"type": "string", "description": v}
		}
		schema := map[string]any{"type": "object", "properties": props, "additionalProperties": false}
		if len(required) > 0 {
			schema["required"] = required
		}
		out = append(out, mcpTool{name: name, minScope: scope, desc: desc, schema: schema, run: func(ctx context.Context, a API, r *Resolved, args map[string]any) (string, error) {
			return a.sandboxCall(ctx, r, name, args)
		}})
	}
	target := map[string]string{"name": "Session ID from list_my_sessions"}
	id := []string{"name"}
	add("list_my_sessions", scopeRead, "List your active and sleeping sandbox AI sessions and available repositories. Show display titles and use name for calls.", nil, nil)
	add("get_session_status", scopeRead, "Read the sandbox session state without waking it.", id, target)
	add("get_session_output", scopeRead, "Read the latest turn output without waking the sandbox. Pass the cursor to check for changes.", id, map[string]string{"name": target["name"], "since": "Previous output cursor"})
	add("create_session", scopeWrite, "Create a sandbox AI session. Compute starts on the first prompt, which may edit files and execute commands.", nil, map[string]string{
		"kind": "claude (default), codex, gemini or agy", "title": "Display name", "dir": "Granted owner/repo from list_my_sessions. Omit for an empty workspace.", "branch": "Base branch of the granted repository", "model": "Approved model ID", "initial_prompt": "Optional first task",
	})
	add("send_to_session", scopeWrite, "Send a prompt, waking the sandbox when needed. May run commands and edit files.", []string{"name", "prompt"}, map[string]string{"name": target["name"], "prompt": "Task to run"})
	add("resume_session", scopeWrite, "Resume a stopped session for its next prompt. Compute starts when a prompt arrives.", id, target)
	add("stop_session", scopeWrite, "Sleep an idle sandbox, or release it after the current turn is saved.", id, target)
	add("archive_session", scopeWrite, "Archive a sleeping AI session. Only stop it first with explicit user approval.", id, target)
	return out
}

// Only the live membership from ResolveByMembership supplies identity.
// This channel never forwards a bearer token or accepts a client-selected action.
func (a API) sandboxCall(ctx context.Context, r *Resolved, tool string, args map[string]any) (string, error) {
	socket := os.Getenv("AF_SANDBOX_SOCKET")
	unavailable := errors.New("sandbox broker unavailable")
	if socket == "" || r.MV.TenantID == "" || r.MV.MembershipID == "" {
		return "", unavailable
	}
	hidden, err := a.cp.HiddenKinds(ctx, r.MV.TenantID)
	if err != nil {
		return "", errors.New("sandbox policy unavailable")
	}
	routes, err := a.cp.AllowedRoutes(ctx, r.MV.TenantID)
	if err != nil {
		return "", errors.New("sandbox policy unavailable")
	}
	kinds := []string{}
	if !hidden["claude"] && allowedRoutesOf(routes).ok("claude", "anthropic-subscription") {
		kinds = append(kinds, "claude")
	}
	if !hidden["codex"] {
		kinds = append(kinds, "codex")
	}
	if !hidden["agy"] && !hidden["gemini"] {
		kinds = append(kinds, "gemini")
	}
	payload, err := json.Marshal(map[string]any{"tool": tool, "args": args, "kinds": kinds})
	if err != nil || len(payload) > 64<<10 {
		return "", errors.New("invalid sandbox request or prompt too large")
	}
	req, err := http.NewRequestWithContext(ctx, "POST", "http://localhost/mcp", bytes.NewReader(payload))
	if err != nil {
		return "", unavailable
	}
	req.Header.Set("X-Fleet-Tenant", r.MV.TenantID)
	req.Header.Set("X-Fleet-Member", r.MV.MembershipID)
	req.Header.Set("Content-Type", "application/json")
	client := http.Client{Transport: &http.Transport{DisableKeepAlives: true, DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, "unix", socket)
	}}, Timeout: 10 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	res, err := client.Do(req)
	if err != nil {
		return "", unavailable
	}
	defer res.Body.Close()
	const maxReply = 512 << 10
	body, err := io.ReadAll(io.LimitReader(res.Body, maxReply+1))
	if err != nil || len(body) > maxReply || !json.Valid(body) {
		return "", unavailable
	}
	if res.StatusCode != 200 {
		var refusal struct{ Error string }
		if (res.StatusCode == 409 || res.StatusCode == 403) && json.Unmarshal(body, &refusal) == nil && refusal.Error != "" {
			return "", errors.New(refusal.Error)
		}
		return "", unavailable
	}
	return string(body), nil
}
