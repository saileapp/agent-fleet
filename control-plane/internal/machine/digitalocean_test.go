package machine

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"github.com/digitalocean/godo"
)

const volumeID = "00000000-1111-2222-3333-444444444444"

type cloud struct {
	mu                                                sync.Mutex
	name                                              string
	allocated, attached, badFirewall, unrelated, lost bool
	disks, creates, deletes, assigns                  int
}

func (f *cloud) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	f.mu.Lock()
	defer f.mu.Unlock()
	w.Header().Set("Content-Type", "application/json")
	switch r.Method + " " + r.URL.Path {
	case "GET /v2/firewalls/" + volumeID:
		ingress := "[]"
		if f.badFirewall {
			ingress = "[{}]"
		}
		fmt.Fprintf(w, `{"firewall":{"status":"succeeded","tags":["pilot"],"inbound_rules":%s}}`, ingress)
	case "POST /v2/volumes":
		f.disks++
		var body godo.VolumeCreateRequest
		if json.NewDecoder(r.Body).Decode(&body) != nil || body.FilesystemType != "ext4" || body.Name != f.name || body.SizeGigaBytes != 50 {
			http.Error(w, "volume", 400)
			return
		}
		fmt.Fprintf(w, `{"volume":{"id":%q}}`, volumeID)
	case "GET /v2/volumes/" + volumeID:
		ids := "[]"
		if f.attached {
			ids = "[123]"
		}
		fmt.Fprintf(w, `{"volume":{"id":%q,"region":{"slug":"test"},"filesystem_type":"ext4","name":%q,"tags":[%q],"droplet_ids":%s}}`, volumeID, f.name, f.name, ids)
	case "POST /v2/droplets":
		var body struct {
			Volumes []struct{ ID string } `json:"volumes"`
			Data    string                `json:"user_data"`
		}
		f.creates++
		if json.NewDecoder(r.Body).Decode(&body) != nil || len(body.Volumes) != 1 || body.Volumes[0].ID != volumeID || !strings.Contains(body.Data, "af-machine.service") {
			http.Error(w, "droplet", 400)
			return
		}
		f.allocated = true
		f.attached = true
		if f.lost {
			http.Error(w, "timeout", 504)
			return
		}
		fmt.Fprint(w, `{"droplet":{"id":123}}`)
	case "GET /v2/droplets/123":
		if !f.allocated {
			http.Error(w, "absent", 404)
			return
		}
		name := f.name
		if f.unrelated {
			name = "other-machine"
		}
		fmt.Fprintf(w, `{"droplet":{"id":123,"name":%q,"status":"active","vpc_uuid":"test-vpc","region":{"slug":"test"},"volume_ids":[%q],"tags":["pilot",%q],"networks":{"v4":[{"type":"private","ip_address":"10.0.0.4"}]}}}`, name, volumeID, f.name)
	case "POST /v2/projects/" + volumeID + "/resources":
		f.assigns++
		fmt.Fprintf(w, `{"resources":[{"urn":"do:droplet:123","status":"assigned"},{"urn":"do:volume:%s","status":"assigned"}]}`, volumeID)
	case "DELETE /v2/droplets/123":
		f.deletes++
		f.allocated = false
		f.attached = false
		w.WriteHeader(204)
	default:
		http.Error(w, "unexpected request", 400)
	}
}
func oceanFixture(t *testing.T) (*Ocean, *cloud) {
	h, e := NewHub(filepath.Join(t.TempDir(), "reg"))
	if e != nil {
		t.Fatal(e)
	}
	f := &cloud{}
	s := httptest.NewServer(f)
	t.Cleanup(s.Close)
	api, e := godo.New(s.Client(), godo.SetBaseURL(s.URL+"/"))
	if e != nil {
		t.Fatal(e)
	}
	o := &Ocean{h, api, DOSettings{Deployment: "example", Members: []string{member}, Region: "test", VPC: "test-vpc", Tag: "pilot", Project: volumeID, Firewall: volumeID, HomeGiB: 50}}
	f.name = o.name(member)
	return o, f
}
func TestOceanLifecycle(t *testing.T) {
	o, f := oceanFixture(t)
	ctx := t.Context()
	if !errors.Is(o.Ensure(ctx, other), denied) {
		t.Fatal("unassigned member")
	}
	if e := o.Ensure(ctx, member); e != nil {
		t.Fatal(e)
	}
	if e := o.Ensure(ctx, member); e != nil {
		t.Fatal(e)
	}
	if ok, e := o.Ready(ctx, member); !ok || e != nil {
		t.Fatal("placement", e)
	}
	r, e := read(o.hub.dir, member)
	if e != nil || r.Source != "10.0.0.4" || r.Operation != "boot" {
		t.Fatal("wrong source address")
	}
	if e = o.Release(ctx, member, false); e != nil {
		t.Fatal(e)
	}
	if e = o.Release(ctx, member, false); e != nil {
		t.Fatal(e)
	}
	if e = o.Ensure(ctx, member); e != nil {
		t.Fatal(e)
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.disks != 1 || f.creates != 2 || f.deletes != 1 || f.assigns != 1 {
		t.Fatal("unexpected operations", f)
	}
}

func TestOceanGuards(t *testing.T) {
	ctx := t.Context()
	t.Run("firewall", func(t *testing.T) {
		o, f := oceanFixture(t)
		f.badFirewall = true
		if o.Ensure(ctx, member) == nil {
			t.Fatal("accepted ingress")
		}
		if _, e := read(o.hub.dir, member); !os.IsNotExist(e) {
			t.Fatal("allocated resources")
		}
	})
	t.Run("lost create response", func(t *testing.T) {
		o, f := oceanFixture(t)
		f.lost = true
		if !errors.Is(o.Ensure(ctx, member), ambiguous) {
			t.Fatal("expected uncertainty")
		}
		// A fresh hub reads the same registry after a simulated restart.
		h, e := NewHub(o.hub.dir)
		if e != nil {
			t.Fatal(e)
		}
		o.hub = h
		if !errors.Is(o.Ensure(ctx, member), ambiguous) {
			t.Fatal("retried purchase")
		}
		f.mu.Lock()
		defer f.mu.Unlock()
		if f.creates != 1 {
			t.Fatal("duplicate purchase")
		}
	})
	t.Run("wrong host", func(t *testing.T) {
		o, f := oceanFixture(t)
		f.unrelated = true
		if err := o.Ensure(ctx, member); err != nil {
			t.Fatal(err)
		}
		if !errors.Is(o.Release(ctx, member, false), mismatch) {
			t.Fatal("unrelated Droplet")
		}
		f.mu.Lock()
		defer f.mu.Unlock()
		if f.deletes != 0 {
			t.Fatal("unexpected deletion")
		}
	})
}

func TestOceanOfflineStop(t *testing.T) {
	o, f := oceanFixture(t)
	if err := o.Ensure(t.Context(), member); err != nil {
		t.Fatal(err)
	}
	if _, err := o.Ready(t.Context(), member); err != nil {
		t.Fatal(err)
	}
	r, err := read(o.hub.dir, member)
	if err != nil {
		t.Fatal(err)
	}
	r.Credential = digest(random())
	if err := o.save(member, r); err != nil {
		t.Fatal(err)
	}
	c := Controller{Hub: o.hub, Provider: o}
	if s, err := c.State(t.Context(), member, other); s == "stopped" || !errors.Is(err, ErrOffline) {
		t.Fatal("unreachable worker marked stopped")
	}
	if err := c.Stop(t.Context(), member, other); err == nil {
		t.Fatal("missing shutdown acknowledgement")
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.deletes != 0 {
		t.Fatal("deleted live worker")
	}
}
