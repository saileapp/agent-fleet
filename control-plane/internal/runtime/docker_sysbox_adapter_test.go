package runtime

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestSysboxAdapter(t *testing.T) {
	bin := t.TempDir()
	t.Setenv("PATH", bin)
	t.Setenv("TRACE", filepath.Join(bin, "trace"))
	t.Setenv("AF_DOCKER_RUNTIME", "sysbox-runc")
	t.Setenv("AF_DOCKER_PERSIST_STORAGE", "true")
	// Stop just before the agent health check. No host daemon is involved.
	err := os.WriteFile(filepath.Join(bin, "docker"), []byte(`#!/bin/sh
echo "$*" >> "$TRACE"
case "$1" in
  run) echo captured; exit 1 ;;
  inspect) exit 1 ;;
esac
`), 0700)
	if err != nil {
		t.Fatal(err)
	}
	d := dockerRuntime{name: "pilot", image: "test-image", dataDir: t.TempDir(), memory: "1g"}
	trace := func() string {
		b, e := os.ReadFile(os.Getenv("TRACE"))
		if e != nil {
			t.Fatal(e)
		}
		return string(b)
	}
	start := func() {
		e := d.Start(t.Context())
		if e == nil || !strings.Contains(e.Error(), "captured") {
			t.Fatalf("expected fake run failure, got %v", e)
		}
	}
	start()
	vol, err := innerDockerVolume(d.dataDir, false)
	if err != nil || vol == "" {
		t.Fatal(vol, err)
	}
	if err := d.Stop(t.Context()); err != nil {
		t.Fatal(err)
	}
	start()
	log := trace()
	if strings.Contains(log, "volume rm") || strings.Contains(log, "docker.sock") || strings.Count(log, "--runtime=sysbox-runc") != 2 || strings.Count(log, "src="+vol+",dst=/var/lib/docker,volume-nocopy test-image") != 2 {
		t.Fatal(log)
	}
	t.Setenv("AF_DOCKER_RUNTIME", "")
	t.Setenv("AF_DOCKER_PERSIST_STORAGE", "")
	if _, err := d.Destroy(t.Context()); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(trace(), "volume rm --force "+vol+"\n") {
		t.Fatal(trace())
	}
	if _, err := os.Stat(d.dataDir); !os.IsNotExist(err) {
		t.Fatal(err)
	}
}
