package main

import (
	"context"
	"net/http"
	"os"

	"github.com/k-k1/agent-fleet/control-plane/internal/sandboxrelay"
	"github.com/k-k1/agent-fleet/control-plane/internal/schedsrv"
	"github.com/k-k1/agent-fleet/control-plane/internal/store"
)

func taskMode() bool { return os.Getenv("AF_SANDBOX_AUTOMATION") == "1" }

// Resolve each delivery from current membership. Do not create a workspace
// or fall back to one if the broker socket or a grant goes away.
func (m *manager) taskTarget(ctx context.Context, identityID, membershipID string) (*resolved, *apiError) {
	ident, mv, err := m.activeMembership(ctx, identityID, membershipID)
	if err != nil {
		return nil, err
	}
	return &resolved{ident: ident, mv: mv, rt: memberTarget(mv)}, nil
}

func memberTarget(mv store.MembershipView) *sandboxrelay.Target {
	return sandboxrelay.NewTarget(os.Getenv("AF_SANDBOX_SOCKET"), mv.TenantID, mv.MembershipID)
}

func (c scheduleCPAdapter) CheckTask(ctx context.Context, sch store.Schedule) *schedsrv.APIError {
	if !taskMode() {
		return nil
	}
	if sch.SessionMode != "new" || sch.WakePolicy != "wake" || sch.Route != "" || sch.RouteConnection != "" || sch.Report || sch.Silent || sch.NewBranch || sch.Worktree != "" || sch.OverlapPolicy != "skip" {
		return &schedsrv.APIError{Status: 409, Code: "unsupported_target", Message: "Choose a new task with default credentials, wake, skip overlap and no external delivery."}
	}
	target := memberTarget(store.MembershipView{MembershipID: sch.MembershipID, TenantID: sch.TenantID})
	if e := c.AgentPolicyRefusal(ctx, sch.TenantID, sch.AgentKind, target); e != nil {
		return e
	}
	if !target.Allows(ctx, sch.AgentKind, sch.Repo, sch.Model) {
		return &schedsrv.APIError{Status: 409, Code: "target_unavailable", Message: "Select an available agent, model and repository for this member."}
	}
	return nil
}

func registerTaskRoutes(mux *http.ServeMux, auth memberAuth, api schedsrv.API) {
	if !taskMode() {
		return
	}
	mux.HandleFunc("POST /api/schedules", jsonSameOriginOnly(scheduleMember(auth, api.Create)))
	mux.HandleFunc("GET /api/task-targets", auth.withMembership(func(w http.ResponseWriter, r *http.Request, _ store.Identity, mv store.MembershipView) {
		memberTarget(mv).Targets(w, r)
	}))
}
