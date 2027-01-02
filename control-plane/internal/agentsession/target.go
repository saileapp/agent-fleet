package agentsession

import (
	"net/http"

	"github.com/k-k1/agent-fleet/control-plane/internal/runtime"
)

// TaskTarget serves the Agent session protocol without an always-on
// workspace. Only opted-in consumers use its private, member-bound client.
type TaskTarget interface {
	runtime.Runtime
	TaskClient() *http.Client
}

func ClientFor(rt runtime.Runtime, workspace *http.Client) *http.Client {
	if target, ok := rt.(TaskTarget); ok {
		return target.TaskClient()
	}
	return workspace
}
