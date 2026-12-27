package runtime

import (
	"context"
	"crypto/tls"
	"errors"
	"log"
	"net"
	"os"
	"time"

	"github.com/k-k1/agent-fleet/control-plane/internal/machine"
)

type machineFactory struct {
	config     Config
	controller *machine.Controller
	listener   net.Listener
}

func newMachineFactory(cfg Config) (RuntimeFactory, error) {
	if cfg.AuthMode != "oauth" && cfg.AuthMode != "proxy" {
		return nil, errors.New("remote requires oauth or proxy authentication")
	}
	address := os.Getenv("AF_MACHINE_LISTEN")
	host, _, err := net.SplitHostPort(address)
	ip := net.ParseIP(host)
	if err != nil || !(ip.IsPrivate() || ip.IsLoopback()) {
		return nil, errors.New("AF_MACHINE_LISTEN requires a private or loopback IP and port")
	}
	pair, err := tls.LoadX509KeyPair(os.Getenv("AF_MACHINE_CERT"), os.Getenv("AF_MACHINE_KEY"))
	if err != nil {
		return nil, err
	}
	hub, err := machine.NewHub(os.Getenv("AF_MACHINE_REGISTRY"))
	if err != nil {
		return nil, err
	}
	controller := &machine.Controller{Hub: hub}
	switch os.Getenv("AF_MACHINE_PROVIDER") {
	case "", "manual":
	case "digitalocean":
		controller.Provider, err = machine.NewDigitalOcean(hub, os.Getenv("AF_MACHINE_DO_CONFIG"))
		if err != nil {
			return nil, err
		}
	default:
		return nil, errors.New("unknown AF_MACHINE_PROVIDER")
	}
	l, err := tls.Listen("tcp", address, &tls.Config{MinVersion: tls.VersionTLS13, Certificates: []tls.Certificate{pair}})
	if err != nil {
		return nil, err
	}
	go func() {
		if e := hub.Serve(l); e != nil && !errors.Is(e, net.ErrClosed) {
			log.Printf("machine listener: %v", e)
		}
	}()
	return &machineFactory{cfg, controller, l}, nil
}
func (f *machineFactory) DialMachine(ctx context.Context, id string) (net.Conn, error) {
	return f.controller.Hub.Dial(ctx, id)
}
func (f *machineFactory) New(w Workspace, k SecretKeys, extra []string) Runtime {
	env := append(append([]string{}, f.config.ExtraEnv...), extra...)
	if f.config.SessionCmd != "" {
		env = append(env, "AGENT_SESSION_CMD="+f.config.SessionCmd)
	}
	return &remoteMachine{f.controller, w, k, env}
}
func (f *machineFactory) SizingProfile() WorkspaceSizing {
	return WorkspaceSizing{Runtime: "remote", CPUEffective: true, MemMeaning: MemMeaningLimit, DiskMeaning: DiskMeaningQuota}
}
func (f *machineFactory) CostProfile() CostProfile { return CostProfile{Runtime: "remote"} }

type remoteMachine struct {
	c    *machine.Controller
	w    Workspace
	keys SecretKeys
	env  []string
}

func (r *remoteMachine) Name() string  { return r.w.ContainerName }
func (r *remoteMachine) Token() string { return r.w.AgentToken }
func (r *remoteMachine) Endpoint() string {
	return "http://" + r.w.MembershipID + machine.Suffix + ":7700"
}
func (r *remoteMachine) StateWithError(ctx context.Context) (string, error) {
	return r.c.State(ctx, r.w.MembershipID, r.w.ID)
}
func (r *remoteMachine) State(ctx context.Context) string { s, _ := r.StateWithError(ctx); return s }
func (r *remoteMachine) Start(ctx context.Context) error {
	return r.c.Start(ctx, r.w.MembershipID, machine.Request{Workspace: r.w.ID, Token: r.w.AgentToken, Key: r.keys.Key, Next: r.keys.Next, Env: r.env, Memory: r.w.MemBytes, CPU: r.w.CPUUnits})
}
func (r *remoteMachine) Stop(ctx context.Context) error {
	return r.c.Stop(ctx, r.w.MembershipID, r.w.ID)
}
func (r *remoteMachine) LaunchBudget() time.Duration { return 12 * time.Minute }
func (r *remoteMachine) Destroy(context.Context) ([]string, error) {
	return nil, errors.New("remote: permanent erasure is disabled; stop and retire the assigned machine and storage explicitly")
}

var _ runtimeDestroyer = (*remoteMachine)(nil)
