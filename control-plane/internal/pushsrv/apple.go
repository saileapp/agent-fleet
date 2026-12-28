package pushsrv

import (
	"encoding/json"
	"net/url"
	"strings"

	"github.com/k-k1/agent-fleet/control-plane/internal/webpush"
)

func appleNavigationURL(base string) string {
	u, err := url.Parse(base)
	if err != nil || u.Scheme != "https" || u.Hostname() == "" || u.User != nil || u.RawQuery != "" || u.ForceQuery || u.Fragment != "" {
		return ""
	}
	return strings.TrimRight(u.String(), "/") + "/"
}

// WebKit can display the fallback before the worker verifies the signed-in
// account. Keep the visible text and destination independent of session data.
// https://webkit.org/blog/16535/meet-declarative-web-push/
func appleFallback(endpoint, navigate string, body []byte) []byte {
	if navigate == "" || webpush.CheckEndpoint(endpoint, []string{".push.apple.com"}) != nil {
		return body
	}
	var pl pushPayload
	if json.Unmarshal(body, &pl) != nil || pl.Kind == "" {
		return body
	}
	// Keep the worker's fields for localization, account checks and older clients.
	msg, err := json.Marshal(struct {
		pushPayload
		WebPush      int               `json:"web_push"`
		Notification map[string]string `json:"notification"`
	}{pl, 8030, map[string]string{"title": "Agent Fleet", "navigate": navigate}})
	if err != nil || len(msg) > webpush.MaxPayload {
		return body
	}
	return msg
}
