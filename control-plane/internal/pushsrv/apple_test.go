package pushsrv

import (
	"bytes"
	"encoding/json"
	"strings"
	"testing"

	"github.com/k-k1/agent-fleet/control-plane/internal/webpush"
)

func TestAppleNavigationURL(t *testing.T) {
	for _, base := range []string{"", "http://console.test", "https://user@console.test", "https://console.test/?query", "https://console.test/#fragment"} {
		if appleNavigationURL(base) != "" {
			t.Errorf("accepted %q", base)
		}
	}
	for _, base := range []string{"https://console.test/fleet", "https://console.test/fleet/"} {
		if got := appleNavigationURL(base); got != "https://console.test/fleet/" {
			t.Errorf("unexpected destination %q", got)
		}
	}
}

func TestAppleFallback(t *testing.T) {
	const apple = "https://web.push.apple.com/example"
	const base = "https://console.test/fleet/"
	pl := pushPayload{V: 1, Kind: "answer-ready", Session: "session", Name: "private title", Text: "private text", Tenant: "team", To: "owner", Origin: "own"}
	body, err := json.Marshal(pl)
	if err != nil {
		t.Fatal(err)
	}
	var msg struct {
		pushPayload
		Web          int `json:"web_push"`
		Notification map[string]string
	}
	if err := json.Unmarshal(appleFallback(apple, base, body), &msg); err != nil {
		t.Fatal(err)
	}
	if msg.Web != 8030 || msg.pushPayload != pl {
		t.Fatal("missing declarative marker or changed worker fields")
	}
	n := msg.Notification
	if len(n) != 2 || n["title"] != "Agent Fleet" || n["navigate"] != base {
		t.Fatalf("unexpected fallback: %v", n)
	}
	large := []byte(`{"kind":"question","text":"` + strings.Repeat("x", webpush.MaxPayload-50) + `"}`)
	for _, tc := range []struct {
		name, endpoint, url string
		payload             []byte
	}{
		{"disabled", apple, "", body},
		{"other service", "https://fcm.googleapis.com/p", base, body},
		{"lookalike", "https://web.push.apple.com.example.org/p", base, body},
		{"invalid payload", apple, base, []byte("bad")},
		{"size limit", apple, base, large},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if !bytes.Equal(appleFallback(tc.endpoint, tc.url, tc.payload), tc.payload) {
				t.Fatal("unexpected payload change")
			}
		})
	}
}
