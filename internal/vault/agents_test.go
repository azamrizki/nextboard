package vault

import (
	"errors"
	"fmt"
	"strings"
	"testing"
)

func entry(id string, projects ...string) AgentEntry {
	return AgentEntry{ID: id, Name: "Stripe test", Type: "login", Projects: projects, Values: []string{"username", "password", "STRIPE_KEY"}}
}

func TestAgentCatalog(t *testing.T) {
	s, st := ready(t)
	if _, err := s.SetAgentEntry(entry("abcdefgh", "p_one")); !errors.Is(err, ErrNotFound) {
		t.Fatalf("an entry needs its item: %v", err)
	}
	if _, err := s.Put("abcdefgh", b64(64), 0); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Put("ijklmnop", b64(64), 0); err != nil {
		t.Fatal(err)
	}
	e, err := s.SetAgentEntry(entry("abcdefgh", "p_two", "p_one", "p_two"))
	if err != nil {
		t.Fatal(err)
	}
	if strings.Join(e.Projects, ",") != "p_one,p_two" || e.UpdatedAt.IsZero() {
		t.Fatalf("entry %+v", e)
	}
	if !s.HasAgentEntries("p_one") || s.HasAgentEntries("p_three") || s.HasAgentEntries("") {
		t.Fatal("HasAgentEntries")
	}
	// The whole vault view never carries it: the catalog has its own route.
	if v, _ := s.Get(); len(v.Items) != 2 {
		t.Fatalf("view %+v", v)
	}

	// It survives a restart, and a damaged entry counts as a damaged file.
	again := New(st)
	if got := again.AgentEntriesFor("p_two"); len(got) != 1 || got[0].Name != "Stripe test" {
		t.Fatalf("after restart %+v", got)
	}

	// Removing it: no projects.
	if _, err := s.SetAgentEntry(AgentEntry{ID: "abcdefgh"}); err != nil {
		t.Fatal(err)
	}
	if s.HasAgentEntries("p_one") {
		t.Fatal("still there")
	}
	if _, err := s.SetAgentEntry(AgentEntry{ID: "abcdefgh"}); err != nil {
		t.Fatalf("removing twice is fine: %v", err)
	}

	// Deleting the item takes its entry along.
	if _, err := s.SetAgentEntry(entry("ijklmnop", "p_one")); err != nil {
		t.Fatal(err)
	}
	v, _ := s.Get()
	var rev int64
	for _, it := range v.Items {
		if it.ID == "ijklmnop" {
			rev = it.Rev
		}
	}
	if err := s.Delete("ijklmnop", rev); err != nil {
		t.Fatal(err)
	}
	if all, _ := s.AgentEntries(); len(all) != 0 {
		t.Fatalf("entry outlived its item: %+v", all)
	}
	if New(st).HasAgentEntries("p_one") {
		t.Fatal("entry outlived its item on disk")
	}

	// A reset forgets the catalog with the vault.
	if _, err := s.SetAgentEntry(entry("abcdefgh", "p_one")); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Reset(); err != nil {
		t.Fatal(err)
	}
	if s.HasAgentEntries("p_one") {
		t.Fatal("reset kept the catalog")
	}
}

func TestAgentEntryIsChecked(t *testing.T) {
	s, _ := ready(t)
	if _, err := s.Put("abcdefgh", b64(64), 0); err != nil {
		t.Fatal(err)
	}
	bad := map[string]func(*AgentEntry){
		"empty name":     func(e *AgentEntry) { e.Name = "" },
		"control char":   func(e *AgentEntry) { e.Name = "Stripe\ntest" },
		"padded":         func(e *AgentEntry) { e.Name = " Stripe" },
		"long name":      func(e *AgentEntry) { e.Name = strings.Repeat("x", 201) },
		"type":           func(e *AgentEntry) { e.Type = "secret" },
		"project id":     func(e *AgentEntry) { e.Projects = []string{"../etc"} },
		"no values":      func(e *AgentEntry) { e.Values = nil },
		"same value":     func(e *AgentEntry) { e.Values = []string{"password", "Password"} },
		"value newline":  func(e *AgentEntry) { e.Values = []string{"pass\nword"} },
		"too many projs": func(e *AgentEntry) { e.Projects = make([]string, 65) },
	}
	for name, change := range bad {
		e := entry("abcdefgh", "p_one")
		change(&e)
		if name == "too many projs" {
			for i := range e.Projects {
				e.Projects[i] = fmt.Sprintf("p%d", i)
			}
		}
		if _, err := s.SetAgentEntry(e); !errors.Is(err, ErrInvalid) {
			t.Errorf("%s: %v", name, err)
		}
	}
	if s.HasAgentEntries("p_one") {
		t.Fatal("a refused entry was kept")
	}
}

func TestAgentCatalogNeedsAVault(t *testing.T) {
	s, _ := open(t)
	if _, err := s.SetAgentEntry(entry("abcdefgh", "p_one")); !errors.Is(err, ErrAbsent) {
		t.Fatalf("no vault: %v", err)
	}
}

func TestAgentSudo(t *testing.T) {
	s, _ := ready(t)
	if _, err := s.Put("abcdefgh", b64(64), 0); err != nil {
		t.Fatal(err)
	}
	e := entry("abcdefgh", "p_one")
	e.Values = []string{"username", "password"}
	e.Sudo = &AgentSudo{Machines: []SudoMachine{{ID: "local", User: "me"}, {ID: "m_prod1"}}, Approval: "session", Patterns: []string{"apt-get install *"}}
	if _, err := s.SetAgentEntry(e); err != nil {
		t.Fatal(err)
	}
	if got := s.SudoEntriesFor("p_one", "m_prod1"); len(got) != 1 || got[0].Sudo.Approval != "session" {
		t.Fatalf("sudo entries %+v", got)
	}
	if len(s.SudoEntriesFor("p_one", "m_other")) != 0 || len(s.SudoEntriesFor("p_two", "local")) != 0 {
		t.Fatal("sudo on a machine or project it is not for")
	}
	if m, ok := got(s, "local"); !ok || m.User != "me" {
		t.Fatalf("SudoOn %+v", m)
	}
	bad := map[string]func(*AgentEntry){
		"not a login":    func(e *AgentEntry) { e.Type = "note" },
		"no password":    func(e *AgentEntry) { e.Values = []string{"username"} },
		"no machine":     func(e *AgentEntry) { e.Sudo.Machines = nil },
		"same machine":   func(e *AgentEntry) { e.Sudo.Machines = []SudoMachine{{ID: "local"}, {ID: "local"}} },
		"bad machine":    func(e *AgentEntry) { e.Sudo.Machines = []SudoMachine{{ID: "a b"}} },
		"bad user":       func(e *AgentEntry) { e.Sudo.Machines = []SudoMachine{{ID: "local", User: "-u root"}} },
		"bad approval":   func(e *AgentEntry) { e.Sudo.Approval = "never" },
		"bad pattern":    func(e *AgentEntry) { e.Sudo.Patterns = []string{"a\nb"} },
		"empty pattern":  func(e *AgentEntry) { e.Sudo.Patterns = []string{""} },
		"too many users": func(e *AgentEntry) { e.Sudo.Machines = make([]SudoMachine, maxSudoMachines+1) },
	}
	for name, change := range bad {
		x := e
		sudo := *e.Sudo
		x.Sudo = &sudo
		change(&x)
		if _, err := s.SetAgentEntry(x); !errors.Is(err, ErrInvalid) {
			t.Errorf("%s: %v", name, err)
		}
	}
}

func got(s *Service, machineID string) (SudoMachine, bool) {
	for _, e := range s.AgentEntriesFor("p_one") {
		if m, ok := e.SudoOn(machineID); ok {
			return m, true
		}
	}
	return SudoMachine{}, false
}

func TestAgentSudoItem(t *testing.T) {
	s, _ := ready(t)
	for _, id := range []string{"sudoitem", "loginone"} {
		if _, err := s.Put(id, b64(64), 0); err != nil {
			t.Fatal(err)
		}
	}
	e := entry("sudoitem", "p_one")
	e.Type, e.Values = "sudo", []string{"password"}
	e.Sudo = &AgentSudo{Machines: []SudoMachine{{ID: "m_prod1", User: "deploy"}}, Approval: "ask"}
	if _, err := s.SetAgentEntry(e); err != nil {
		t.Fatal(err)
	}
	login := entry("loginone", "p_one")
	if _, err := s.SetAgentEntry(login); err != nil {
		t.Fatal(err)
	}
	if got := s.SudoEntriesFor("p_one", "m_prod1"); len(got) != 1 || got[0].ID != "sudoitem" {
		t.Fatalf("sudo entries %+v", got)
	}
	// its password is for sudo_run only: credential_run never sees it
	if got := s.CredentialEntriesFor("p_one"); len(got) != 1 || got[0].ID != "loginone" {
		t.Fatalf("credential entries %+v", got)
	}
	bad := map[string]func(*AgentEntry){
		"no sudo":      func(e *AgentEntry) { e.Sudo = nil },
		"more values":  func(e *AgentEntry) { e.Values = []string{"password", "username"} },
		"no machine":   func(e *AgentEntry) { e.Sudo.Machines = nil },
		"bad approval": func(e *AgentEntry) { e.Sudo.Approval = "never" },
	}
	for name, change := range bad {
		x := e
		sudo := *e.Sudo
		x.Sudo = &sudo
		change(&x)
		if _, err := s.SetAgentEntry(x); !errors.Is(err, ErrInvalid) {
			t.Errorf("%s: %v", name, err)
		}
	}
	// a project with only a sudo password item gets sudo_run, not the credential tools
	s2, _ := ready(t)
	if _, err := s2.Put("sudoitem", b64(64), 0); err != nil {
		t.Fatal(err)
	}
	if _, err := s2.SetAgentEntry(e); err != nil {
		t.Fatal(err)
	}
	if s2.HasAgentEntries("p_one") {
		t.Error("a sudo password item gave the credential tools")
	}
}
