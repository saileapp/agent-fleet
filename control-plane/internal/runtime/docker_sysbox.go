package runtime

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
)

// The marker stays outside the mounted home. The engine owns the actual
// storage, whose remapped UIDs the control plane cannot reliably remove.
const innerDockerMarker = "inner-docker-volume"

func innerDockerVolume(dir string, create bool) (string, error) {
	if dir == "" {
		return "", errors.New("missing workspace directory")
	}
	p := filepath.Join(dir, innerDockerMarker)
	token, err := os.ReadFile(p)
	if errors.Is(err, os.ErrNotExist) {
		if !create {
			return "", nil
		}
		if err := os.MkdirAll(dir, 0700); err != nil {
			return "", err
		}
		var b [16]byte
		rand.Read(b[:])
		token = []byte(hex.EncodeToString(b[:]))
		f, err := os.OpenFile(p, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
		if err != nil {
			return "", err
		}
		_, writeErr := f.Write(token)
		if err := errors.Join(writeErr, f.Close()); err != nil {
			return "", err
		}
	} else if err != nil {
		return "", err
	}
	if _, err := hex.DecodeString(string(token)); err != nil || len(token) != 32 {
		return "", errors.New("invalid inner Docker volume marker")
	}
	return "af-inner-" + string(token), nil
}

func workspaceDockerArgs(dir, runtimeName, persist string) ([]string, error) {
	switch persist {
	case "", "false", "true":
	default:
		return nil, errors.New("AF_DOCKER_PERSIST_STORAGE must be true or false")
	}
	switch runtimeName {
	case "":
		if persist == "true" {
			return nil, errors.New("persistent inner Docker requires AF_DOCKER_RUNTIME=sysbox-runc")
		}
		return nil, nil
	case "sysbox-runc":
	default:
		return nil, errors.New("AF_DOCKER_RUNTIME must be empty or sysbox-runc")
	}
	args := []string{"--runtime=sysbox-runc", "-e", "AF_SYSBOX_WORKSPACE=1"}
	if persist == "true" {
		vol, err := innerDockerVolume(dir, true)
		if err != nil {
			return nil, err
		}
		args = append(args, "--mount", "type=volume,src="+vol+",dst=/var/lib/docker,volume-nocopy")
	}
	return args, nil
}

// Check the marker even after an operator has disabled Sysbox. Stop retains
// the volume. Only Destroy, after the workspace is gone, can remove it.
func removeInnerDocker(ctx context.Context, dir string) error {
	vol, err := innerDockerVolume(dir, false)
	if err != nil || vol == "" {
		return err
	}
	if err := exec.CommandContext(ctx, "docker", "volume", "rm", "--force", vol).Run(); err != nil {
		return fmt.Errorf("remove inner Docker volume %s: %w", vol, err)
	}
	return nil
}
