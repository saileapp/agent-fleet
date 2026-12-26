package runtime

import (
	"os"
	"path/filepath"
	"slices"
	"testing"
)

func TestWorkspaceDockerArgs(t *testing.T) {
	dir := t.TempDir()
	for _, cfg := range [][2]string{{"", "true"}, {"other", "false"}, {"sysbox-runc", "yes"}} {
		if _, err := workspaceDockerArgs(dir, cfg[0], cfg[1]); err == nil {
			t.Fatal("accepted", cfg)
		}
	}
	for _, v := range []string{"", "false"} {
		args, err := workspaceDockerArgs(dir, "", v)
		if err != nil || len(args) != 0 {
			t.Fatal(args, err)
		}
	}
	args, err := workspaceDockerArgs(dir, "sysbox-runc", "false")
	if err != nil || !slices.Equal(args, []string{"--runtime=sysbox-runc", "-e", "AF_SYSBOX_WORKSPACE=1"}) {
		t.Fatal(args, err)
	}
	if files, err := os.ReadDir(dir); err != nil || len(files) != 0 {
		t.Fatal(files, err)
	}
}

func TestInnerDockerLifecycle(t *testing.T) {
	dir, other := t.TempDir(), t.TempDir()
	get := func(path string) []string {
		a, e := workspaceDockerArgs(path, "sysbox-runc", "true")
		if e != nil {
			t.Fatal(e)
		}
		return a
	}
	a := get(dir)
	if !slices.Equal(a, get(dir)) || slices.Equal(a, get(other)) {
		t.Fatal("volume identity")
	}
	name, err := innerDockerVolume(dir, false)
	if err != nil || name == "" || !slices.Contains(a, "type=volume,src="+name+",dst=/var/lib/docker,volume-nocopy") {
		t.Fatal(a, err)
	}
	bin := t.TempDir()
	t.Setenv("PATH", bin)
	t.Setenv("TRACE", filepath.Join(bin, "trace"))
	if err := os.WriteFile(filepath.Join(bin, "docker"), []byte("#!/bin/sh\necho \"$*\" > \"$TRACE\"\nexit \"$RESULT\"\n"), 0700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("RESULT", "1")
	if err := removeInnerDocker(t.Context(), t.TempDir()); err != nil {
		t.Fatal(err)
	}
	if err := removeInnerDocker(t.Context(), dir); err == nil {
		t.Fatal("ignored volume removal error")
	}
	t.Setenv("RESULT", "0")
	if err := removeInnerDocker(t.Context(), dir); err != nil {
		t.Fatal(err)
	}
	b, err := os.ReadFile(os.Getenv("TRACE"))
	if err != nil || string(b) != "volume rm --force "+name+"\n" {
		t.Fatal(string(b), err)
	}
	if err := os.WriteFile(filepath.Join(dir, innerDockerMarker), []byte("unrelated"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := removeInnerDocker(t.Context(), dir); err == nil {
		t.Fatal("accepted corrupt marker")
	}
}
