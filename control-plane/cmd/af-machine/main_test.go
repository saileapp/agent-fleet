package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/k-k1/agent-fleet/control-plane/internal/machine"
	"github.com/k-k1/agent-fleet/control-plane/internal/runtime"
)

func TestRemoteMachineDockerBoundary(t *testing.T) {
	root := t.TempDir()
	trace := filepath.Join(root, "trace")
	t.Setenv("TRACE", trace)
	t.Setenv("WS_JVM_DIR", "")
	if err := os.WriteFile(filepath.Join(root, "docker"), []byte(`#!/bin/sh
if [ "$1" = run ]; then
 printf '%s\n' "$@" > "$TRACE"
 exit 1
fi
exit 0
`), 0700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", root+":"+os.Getenv("PATH"))
	f, err := runtime.NewFactory("docker", runtime.Config{Image: "test-image", AgentHost: "127.0.0.1", Memory: "6g"})
	if err != nil {
		t.Fatal(err)
	}
	x := executor{root: root, factory: f}
	id := strings.Repeat("a", 32)
	q := machine.Request{Op: "start", Workspace: strings.Repeat("b", 32), Token: "test-only-secret"}
	if _, err := x.Do(t.Context(), id, q); err == nil {
		t.Fatal("expected simulated launch failure")
	}
	raw, err := os.ReadFile(trace)
	if err != nil {
		t.Fatal(err)
	}
	args := string(raw)
	for _, v := range []string{"127.0.0.1:17700:7700", filepath.Join(root, id, q.Workspace, "home") + ":/home/dev", "--env-file", "test-image"} {
		if !strings.Contains(args, v) {
			t.Fatalf("missing %s", v)
		}
	}
	for _, v := range []string{q.Token, "docker.sock", "--privileged"} {
		if strings.Contains(args, v) {
			t.Fatal("unexpected Docker argument")
		}
	}
	different := q
	different.Workspace = id
	if _, err := x.Do(t.Context(), id, different); err == nil || !strings.Contains(err.Error(), "binding") {
		t.Fatal("other workspace accepted")
	}
	q.Env = []string{"AGENT_TOKEN=override"}
	if _, err := x.Do(t.Context(), id, q); err == nil || !strings.Contains(err.Error(), "reserved") {
		t.Fatal("token override accepted")
	}
	q.Op = "stop"
	q.Env = nil
	if _, err := x.Do(t.Context(), id, q); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(root, id, q.Workspace, "home")); err != nil {
		t.Fatal(err)
	}
}
