package machine

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"os"
	"regexp"
	"slices"
	"strings"
	"time"

	"github.com/digitalocean/godo"
)

// DOSettings are operator-owned. Members is the spending allowlist: one
// single-writer registry, at most one Droplet per approved membership.
type DOSettings struct {
	Deployment, Region, Size, VPC, Project, Firewall, Tag, TokenFile string
	Snapshot, SSHKey                                                 int
	HomeGiB                                                          int64
	Members                                                          []string
}
type Ocean struct {
	hub *Hub
	api *godo.Client
	cfg DOSettings
}

var uuid = regexp.MustCompile("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
var slug = regexp.MustCompile("^[a-z0-9][a-z0-9-]{0,60}$")

func NewDigitalOcean(h *Hub, path string) (*Ocean, error) {
	var cfg DOSettings
	b, e := os.ReadFile(path)
	if e != nil {
		return nil, e
	}
	if e = json.Unmarshal(b, &cfg); e != nil {
		return nil, e
	}
	if !slug.MatchString(cfg.Deployment) || !slug.MatchString(cfg.Size) || !slug.MatchString(cfg.Region) || !slug.MatchString(cfg.Tag) ||
		!uuid.MatchString(cfg.VPC) || !uuid.MatchString(cfg.Project) || !uuid.MatchString(cfg.Firewall) ||
		cfg.Snapshot <= 0 || cfg.SSHKey <= 0 || cfg.HomeGiB < 1 || cfg.HomeGiB > 16384 || len(cfg.Members) == 0 {
		return nil, errors.New("incomplete DigitalOcean configuration")
	}
	for _, id := range cfg.Members {
		if !validID.MatchString(id) {
			return nil, denied
		}
	}
	info, e := os.Stat(cfg.TokenFile)
	if e != nil || !info.Mode().IsRegular() || info.Mode().Perm()&0077 != 0 {
		return nil, errors.New("private DigitalOcean token file required")
	}
	secret, e := os.ReadFile(cfg.TokenFile)
	if e != nil {
		return nil, e
	}
	token := strings.TrimSpace(string(secret))
	if token == "" {
		return nil, errors.New("empty DigitalOcean token")
	}
	// No automatic POST retries. A lost create response requires reconciliation.
	api, e := godo.New(&http.Client{Timeout: 15 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}, godo.SetRequestHeaders(map[string]string{"Authorization": "Bearer " + token}))
	if e != nil {
		return nil, e
	}
	h.allowed = func(id string) bool { return slices.Contains(cfg.Members, id) }
	return &Ocean{h, api, cfg}, nil
}

var ambiguous = errors.New("uncertain cloud operation: inspect the recorded resources before retrying")
var mismatch = errors.New("refusing unverified machine or volume")

func (o *Ocean) name(id string) string          { return "af-" + digest(o.cfg.Deployment + "/" + id)[:28] }
func (o *Ocean) save(id string, r record) error { return writeFile(file(o.hub.dir, id), r) }
func (o *Ocean) volume(ctx context.Context, id string, r record) (*godo.Volume, error) {
	if !uuid.MatchString(r.Volume) {
		return nil, mismatch
	}
	v, _, e := o.api.Storage.GetVolume(ctx, r.Volume)
	if e != nil || v == nil || v.ID != r.Volume || v.Region == nil || v.Region.Slug != o.cfg.Region || v.Name != o.name(id) || !slices.Contains(v.Tags, o.name(id)) || v.FilesystemType != "ext4" {
		return nil, mismatch
	}
	return v, nil
}
func (o *Ocean) firewall(ctx context.Context) error {
	fw, _, e := o.api.Firewalls.Get(ctx, o.cfg.Firewall)
	if e != nil || fw == nil || fw.Status != "succeeded" || len(fw.PendingChanges) != 0 || len(fw.InboundRules) != 0 || !slices.Equal(fw.Tags, []string{o.cfg.Tag}) || len(fw.DropletIDs) != 0 {
		return errors.New("dedicated tag firewall with no ingress required")
	}
	return nil
}
func (o *Ocean) Ensure(ctx context.Context, id string) error {
	if !slices.Contains(o.cfg.Members, id) {
		return denied
	}
	l := o.hub.link(id)
	l.mu.Lock()
	defer l.mu.Unlock()
	r, e := read(o.hub.dir, id)
	if e != nil && !os.IsNotExist(e) {
		return e
	}
	if r.Operation == "await" || r.Operation == "boot" {
		return nil
	}
	if r.Operation != "" || r.Droplet != 0 || r.Credential != "" || r.Ticket != "" {
		return ambiguous
	}
	if e = o.firewall(ctx); e != nil {
		return e
	}
	name := o.name(id)
	if r.Volume == "" {
		r.Operation = "creating-volume"
		if e = o.save(id, r); e != nil {
			return e
		}
		v, _, err := o.api.Storage.CreateVolume(ctx, &godo.VolumeCreateRequest{Region: o.cfg.Region, Name: name, SizeGigaBytes: o.cfg.HomeGiB, FilesystemType: "ext4", Tags: []string{name}})
		if err != nil || v == nil || !uuid.MatchString(v.ID) {
			return ambiguous
		}
		r = record{Volume: v.ID}
		if e = o.save(id, r); e != nil {
			return e
		}
	}
	v, e := o.volume(ctx, id, r)
	if e != nil {
		return e
	}
	if len(v.DropletIDs) != 0 {
		return errors.New("workspace disk still attached")
	}
	inv := Invitation{Member: id, Ticket: random()}
	payload, _ := json.Marshal(inv)
	r = record{Volume: v.ID, Operation: "creating", Ticket: digest(inv.Ticket), Expires: time.Now().Add(15 * time.Minute)}
	if e = o.save(id, r); e != nil {
		return e
	}
	// A prepared snapshot owns the CA, runner binary and service definition.
	// Only a short-lived invitation and the nonsecret disk name enter metadata.
	cloud := "#cloud-config\nwrite_files:\n  - path: /etc/af-machine/invitation.json\n    permissions: '0600'\n    encoding: b64\n    content: " + base64.StdEncoding.EncodeToString(payload) + "\n  - path: /etc/af-machine/volume\n    permissions: '0600'\n    content: " + name + "\nruncmd:\n  - [systemctl, enable, --now, --no-block, af-machine.service]\n"
	instance, _, err := o.api.Droplets.Create(ctx, &godo.DropletCreateRequest{
		Name: name, Region: o.cfg.Region, Size: o.cfg.Size, VPCUUID: o.cfg.VPC,
		Image: godo.DropletCreateImage{ID: o.cfg.Snapshot}, SSHKeys: []godo.DropletCreateSSHKey{{ID: o.cfg.SSHKey}},
		UserData: cloud, Tags: []string{o.cfg.Tag, name}, Volumes: []godo.DropletCreateVolume{{ID: v.ID}},
	})
	if err != nil || instance == nil || instance.ID <= 0 {
		return ambiguous
	}
	r.Droplet = instance.ID
	r.Operation = "await"
	return o.save(id, r)
}

func (o *Ocean) instance(ctx context.Context, id string, r record) (*godo.Droplet, error) {
	if r.Droplet <= 0 {
		return nil, mismatch
	}
	d, resp, e := o.api.Droplets.Get(ctx, r.Droplet)
	if e != nil {
		if resp != nil && resp.StatusCode == http.StatusNotFound && r.Operation == "deleting" {
			return nil, nil
		}
		return nil, errors.New("cannot confirm Droplet identity")
	}
	if d == nil || d.ID != r.Droplet || d.Name != o.name(id) || d.VPCUUID != o.cfg.VPC || d.Region == nil || d.Region.Slug != o.cfg.Region || !slices.Contains(d.Tags, o.name(id)) || !slices.Contains(d.Tags, o.cfg.Tag) {
		return nil, mismatch
	}
	return d, nil
}
func (o *Ocean) Ready(ctx context.Context, id string) (bool, error) {
	l := o.hub.link(id)
	l.mu.Lock()
	defer l.mu.Unlock()
	r, e := read(o.hub.dir, id)
	if e != nil {
		return false, e
	}
	if r.Operation == "boot" {
		return true, nil
	}
	if r.Operation != "await" {
		return false, ambiguous
	}
	d, e := o.instance(ctx, id, r)
	if e != nil {
		return false, e
	}
	if d.Status != "active" {
		return false, nil
	}
	ip, e := d.PrivateIPv4()
	if e != nil || !net.ParseIP(ip).IsPrivate() {
		return false, mismatch
	}
	v, e := o.volume(ctx, id, r)
	if e != nil {
		return false, e
	}
	if len(v.DropletIDs) == 0 || len(d.VolumeIDs) == 0 {
		return false, nil
	}
	if !slices.Equal(v.DropletIDs, []int{r.Droplet}) || !slices.Equal(d.VolumeIDs, []string{r.Volume}) {
		return false, mismatch
	}
	if err := o.firewall(ctx); err != nil {
		return false, err
	}
	resources, _, e := o.api.Projects.AssignResources(ctx, o.cfg.Project, d, v)
	confirmed := map[string]bool{}
	for _, res := range resources {
		if res.Status == "assigned" || res.Status == "already_assigned" {
			confirmed[res.URN] = true
		}
	}
	if e != nil || !confirmed[d.URN()] || !confirmed[v.URN()] {
		return false, errors.New("project assignment failed; reconcile the running Droplet")
	}
	r.Source = ip
	r.Operation = "boot"
	return true, o.save(id, r)
}

func (o *Ocean) Release(ctx context.Context, id string, stopped bool) error {
	if !validID.MatchString(id) {
		return denied
	}
	l := o.hub.link(id)
	l.mu.Lock()
	defer l.mu.Unlock()
	r, e := read(o.hub.dir, id)
	if os.IsNotExist(e) {
		return nil
	}
	if e != nil {
		return e
	}
	if r.Operation == "" && r.Droplet == 0 {
		return nil
	}
	switch r.Operation {
	case "await", "boot", "deleting":
	default:
		return ambiguous
	}
	d, e := o.instance(ctx, id, r)
	if e != nil {
		return e
	}
	v, e := o.volume(ctx, id, r)
	if e != nil {
		return e
	}
	if len(v.DropletIDs) > 0 && !slices.Equal(v.DropletIDs, []int{r.Droplet}) {
		return mismatch
	}
	if d != nil {
		if len(d.VolumeIDs) > 0 && !slices.Equal(d.VolumeIDs, []string{r.Volume}) {
			return mismatch
		}
		if r.Credential != "" && r.Operation != "deleting" {
			if !stopped {
				return errors.New("enrolled worker offline; verify shutdown before releasing compute")
			}
		}
		r.Operation = "deleting"
		if e = o.save(id, r); e != nil {
			return e
		}
		if l.session != nil {
			l.session.Close()
			l.session = nil
		}
		if _, e = o.api.Droplets.Delete(ctx, r.Droplet); e != nil {
			return fmt.Errorf("check deletion of Droplet %d", r.Droplet)
		}
	}
	for {
		d, e = o.instance(ctx, id, r)
		if e != nil {
			return e
		}
		if d == nil {
			v, e = o.volume(ctx, id, r)
			if e != nil {
				return e
			}
			if len(v.DropletIDs) == 0 {
				return o.save(id, record{Volume: v.ID})
			}
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(2 * time.Second):
		}
	}
}
