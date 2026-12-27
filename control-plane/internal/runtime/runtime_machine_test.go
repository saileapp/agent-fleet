package runtime

import (
	"crypto/x509"
	"encoding/pem"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/k-k1/agent-fleet/control-plane/internal/machine"
)

func TestRemoteMachineFactory(t *testing.T) {
	dir := t.TempDir()
	srv := httptest.NewTLSServer(http.NotFoundHandler())
	cert := srv.TLS.Certificates[0]
	srv.Close()
	key, err := x509.MarshalPKCS8PrivateKey(cert.PrivateKey)
	if err != nil {
		t.Fatal(err)
	}
	for name, b := range map[string]*pem.Block{
		"AF_MACHINE_CERT": {Type: "CERTIFICATE", Bytes: cert.Certificate[0]},
		"AF_MACHINE_KEY":  {Type: "PRIVATE KEY", Bytes: key},
	} {
		p := filepath.Join(dir, name)
		if err := os.WriteFile(p, pem.EncodeToMemory(b), 0600); err != nil {
			t.Fatal(err)
		}
		t.Setenv(name, p)
	}
	t.Setenv("AF_MACHINE_PROVIDER", "manual")
	t.Setenv("AF_MACHINE_REGISTRY", filepath.Join(dir, "registry"))
	t.Setenv("AF_MACHINE_LISTEN", "127.0.0.1:0")
	if _, err := NewFactory("remote", Config{AuthMode: "dev"}); err == nil {
		t.Fatal("open auth")
	}
	cfg := Config{AuthMode: "oauth"}
	t.Setenv("AF_MACHINE_LISTEN", "0.0.0.0:0")
	if _, err := NewFactory("remote", cfg); err == nil {
		t.Fatal("open listener")
	}
	t.Setenv("AF_MACHINE_LISTEN", "127.0.0.1:0")
	f, err := NewFactory("remote", cfg)
	if err != nil {
		t.Fatal(err)
	}
	defer f.(*machineFactory).listener.Close()
	id := strings.Repeat("c", 32)
	w := Workspace{MembershipID: id, ID: strings.Repeat("d", 32), AgentToken: "example"}
	r := f.New(w, SecretKeys{}, nil)
	if r.Endpoint() != "http://"+id+machine.Suffix+":7700" {
		t.Fatal("wrong route")
	}
	if err := r.Start(t.Context()); !errors.Is(err, machine.ErrOffline) {
		t.Fatal("unexpected fallback", err)
	}
	if err := r.(*remoteMachine).Stop(t.Context()); !errors.Is(err, machine.ErrOffline) {
		t.Fatal("unconfirmed stop", err)
	}
	if _, err := r.(*remoteMachine).Destroy(t.Context()); err == nil {
		t.Fatal("permanent deletion allowed")
	}
}
