// Package machine links one outbound runner to one immutable Fleet membership.
package machine

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"time"
)

var validID = regexp.MustCompile("^[a-f0-9]{32}$")
var denied = errors.New("machine enrollment refused")

// Invitation is delivered once, outside the workspace and its home volume.
type Invitation struct {
	Member     string `json:"member"`
	Ticket     string `json:"ticket,omitempty"`
	Credential string `json:"credential,omitempty"`
}

type record struct {
	Ticket     string
	Expires    time.Time
	Credential string
	// Managed registrations are additionally bound to the expected VPC source.
	Source    string
	Volume    string
	Droplet   int
	Operation string
}

func random() string {
	var b [32]byte
	rand.Read(b[:])
	return hex.EncodeToString(b[:])
}
func digest(s string) string { return fmt.Sprintf("%x", sha256.Sum256([]byte(s))) }

func writeFile(path string, v any) error {
	b, e := json.Marshal(v)
	if e != nil {
		return e
	}
	f, e := os.CreateTemp(filepath.Dir(path), ".writing-")
	if e != nil {
		return e
	}
	defer os.Remove(f.Name())
	_, err := f.Write(b)
	if err = errors.Join(err, f.Sync(), f.Close()); err != nil {
		return err
	}
	if err = os.Rename(f.Name(), path); err != nil {
		return err
	}
	dir, err := os.Open(filepath.Dir(path))
	if err != nil {
		return err
	}
	defer dir.Close()
	return dir.Sync()
}

func file(dir, id string) string { return filepath.Join(dir, id+".json") }
func read(dir, id string) (record, error) {
	var r record
	if !validID.MatchString(id) {
		return r, denied
	}
	b, e := os.ReadFile(file(dir, id))
	if e == nil {
		e = json.Unmarshal(b, &r)
	}
	return r, e
}

func Invite(dir, id, out string) error {
	if !validID.MatchString(id) {
		return errors.New("expected a 32-character lowercase hex membership ID")
	}
	if err := os.MkdirAll(dir, 0700); err != nil {
		return err
	}
	key := random()
	inv := Invitation{Member: id, Ticket: key}
	if err := exclusive(out, inv); err != nil {
		return err
	}
	if err := exclusive(file(dir, id), record{Ticket: digest(key), Expires: time.Now().Add(15 * time.Minute)}); err != nil {
		os.Remove(out)
		return err
	}
	return nil
}

func exclusive(path string, obj any) error {
	f, e := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if e != nil {
		return e
	}
	return errors.Join(json.NewEncoder(f).Encode(obj), f.Sync(), f.Close())
}

func loadIdentity(path string) (Invitation, error) {
	var i Invitation
	s, e := os.Stat(path)
	if e != nil {
		return i, e
	}
	if !s.Mode().IsRegular() || s.Mode().Perm()&0077 != 0 {
		return i, errors.New("runner identity file must be private")
	}
	b, e := os.ReadFile(path)
	if e != nil {
		return i, e
	}
	if e = json.Unmarshal(b, &i); e != nil || !validID.MatchString(i.Member) {
		return i, denied
	}
	if i.Credential == "" {
		if len(i.Ticket) != 64 {
			return i, denied
		}
		// Persist first so losing the server's acknowledgement cannot lose the host.
		i.Credential = random()
		if e = writeFile(path, i); e != nil {
			return i, e
		}
	}
	return i, nil
}
