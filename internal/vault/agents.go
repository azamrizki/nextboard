package vault

import (
	"fmt"
	"maps"
	"regexp"
	"slices"
	"sort"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"
)

// The agent catalog (docs/API-vault.md, "Agents using a credential"): what agents may know about
// the items the owner marked for them. Names only, in plain text, written by the browser that
// marked them. The values stay in the item's blob, and the browser reads the blob again before it
// gives a value out, so an entry the browser did not write opens nothing.

const (
	// MaxAgentEntries is more items than anyone marks for agents by hand.
	MaxAgentEntries = 500
	maxAgentName    = 200
	maxAgentValues  = 32
	maxAgentValue   = 100
	maxAgentProjs   = 64
	maxSudoMachines = 32
	maxSudoPatterns = 32
	maxSudoPattern  = 200
)

var (
	projectIDRe = regexp.MustCompile(`^[A-Za-z0-9_-]{1,64}$`)
	agentTypes  = map[string]bool{"login": true, "card": true, "identity": true, "note": true, "ssh": true, "sudo": true}
	machineIDRe = regexp.MustCompile(`^[A-Za-z0-9_.-]{1,64}$`)
	// sudoUserRe is a user name sudo -u takes: no option, no space, nothing a shell reads.
	sudoUserRe   = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_.-]{0,31}$`)
	sudoApproval = map[string]bool{"ask": true, "session": true, "always": true}
)

// AgentEntry is one item the owner lets agents of some projects ask for.
type AgentEntry struct {
	ID       string   `json:"id"`
	Name     string   `json:"name"`
	Type     string   `json:"type"`
	Projects []string `json:"projects"`
	// Values are the names of what a command can be given, like "password" or a custom field's name.
	Values []string `json:"values"`
	// Sudo: the item's password is the sudo password on these machines (sudo_run). Only what the
	// hub needs to offer the tool and to keep a grant within the owner's limits: never a value.
	Sudo      *AgentSudo `json:"sudo,omitempty"`
	UpdatedAt time.Time  `json:"updatedAt"`
}

// AgentSudo is the public part of an item's sudo setting (docs/API-vault.md, "sudo_run").
type AgentSudo struct {
	Machines []SudoMachine `json:"machines"`
	// Approval: ask (every command), session (the owner may allow a console's commands until it
	// closes) or always (the owner may allow an agent of a project on a machine until the hub
	// restarts).
	Approval string `json:"approval"`
	// Patterns limit what a session or always grant lets run without asking: a command that
	// matches none of them asks again. None = any command.
	Patterns []string `json:"patterns,omitempty"`
	// NoPassword: a sudo password item left empty, for sudo that asks for none (NOPASSWD). The
	// hub then runs sudo -n and gives it nothing; a server that does ask refuses the command.
	NoPassword bool `json:"noPassword,omitempty"`
}

// SudoMachine is one machine the password works for: its id, and who the commands run as
// ("" = root).
type SudoMachine struct {
	ID   string `json:"id"`
	User string `json:"user,omitempty"`
}

// SudoOn is the item's sudo setting for one machine, if it has one.
func (e AgentEntry) SudoOn(machineID string) (SudoMachine, bool) {
	if e.Sudo == nil || (e.Type != "login" && e.Type != "sudo") {
		return SudoMachine{}, false
	}
	for _, m := range e.Sudo.Machines {
		if m.ID == machineID {
			return m, true
		}
	}
	return SudoMachine{}, false
}

func (x *AgentSudo) validate() error {
	if len(x.Machines) == 0 || len(x.Machines) > maxSudoMachines {
		return fmt.Errorf("%w: sudo machines", ErrInvalid)
	}
	seen := map[string]bool{}
	for _, m := range x.Machines {
		if !machineIDRe.MatchString(m.ID) || seen[m.ID] {
			return fmt.Errorf("%w: sudo machine %q", ErrInvalid, m.ID)
		}
		seen[m.ID] = true
		if m.User != "" && !sudoUserRe.MatchString(m.User) {
			return fmt.Errorf("%w: sudo user %q", ErrInvalid, m.User)
		}
	}
	if !sudoApproval[x.Approval] {
		return fmt.Errorf("%w: sudo approval %q", ErrInvalid, x.Approval)
	}
	if len(x.Patterns) > maxSudoPatterns {
		return fmt.Errorf("%w: sudo patterns", ErrInvalid)
	}
	for _, p := range x.Patterns {
		if !plainText(p, maxSudoPattern) {
			return fmt.Errorf("%w: sudo pattern %q", ErrInvalid, p)
		}
	}
	return nil
}

// For reports whether agents of the project may ask for this item.
func (e AgentEntry) For(projectID string) bool { return slices.Contains(e.Projects, projectID) }

func plainText(s string, max int) bool {
	if s == "" || !utf8.ValidString(s) || utf8.RuneCountInString(s) > max || strings.TrimSpace(s) != s {
		return false
	}
	return !strings.ContainsFunc(s, unicode.IsControl)
}

func (e AgentEntry) validate() error {
	if !idRe.MatchString(e.ID) {
		return fmt.Errorf("%w: id", ErrInvalid)
	}
	if !plainText(e.Name, maxAgentName) {
		return fmt.Errorf("%w: name", ErrInvalid)
	}
	if !agentTypes[e.Type] {
		return fmt.Errorf("%w: type %q", ErrInvalid, e.Type)
	}
	if len(e.Projects) == 0 || len(e.Projects) > maxAgentProjs {
		return fmt.Errorf("%w: project", ErrInvalid)
	}
	for _, p := range e.Projects {
		if !projectIDRe.MatchString(p) {
			return fmt.Errorf("%w: project %q", ErrInvalid, p)
		}
	}
	if len(e.Values) == 0 || len(e.Values) > maxAgentValues {
		return fmt.Errorf("%w: values", ErrInvalid)
	}
	seen := map[string]bool{}
	for _, v := range e.Values {
		k := strings.ToLower(v)
		if !plainText(v, maxAgentValue) || seen[k] {
			return fmt.Errorf("%w: value name %q", ErrInvalid, v)
		}
		seen[k] = true
	}
	if e.Type == "sudo" && (e.Sudo == nil || len(e.Values) != 1) {
		return fmt.Errorf("%w: a sudo password item gives its password to sudo and nothing else", ErrInvalid)
	}
	if e.Sudo != nil {
		if e.Type != "login" && e.Type != "sudo" {
			return fmt.Errorf("%w: only a login or a sudo password gives a sudo password", ErrInvalid)
		}
		if !slices.ContainsFunc(e.Values, func(v string) bool { return v == "password" }) {
			return fmt.Errorf("%w: a sudo password needs the item's password", ErrInvalid)
		}
		if e.Sudo.NoPassword && e.Type != "sudo" {
			return fmt.Errorf("%w: only a sudo password item may have no password", ErrInvalid)
		}
		if err := e.Sudo.validate(); err != nil {
			return err
		}
	}
	return nil
}

func sortedEntries(m map[string]AgentEntry, keep func(AgentEntry) bool) []AgentEntry {
	out := []AgentEntry{}
	for _, e := range m {
		if keep == nil || keep(e) {
			out = append(out, e)
		}
	}
	sort.Slice(out, func(i, j int) bool {
		a, b := strings.ToLower(out[i].Name), strings.ToLower(out[j].Name)
		if a != b {
			return a < b
		}
		return out[i].ID < out[j].ID
	})
	return out
}

// AgentEntries returns the whole catalog, by name.
func (s *Service) AgentEntries() ([]AgentEntry, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.unreadable(); err != nil {
		return nil, err
	}
	return sortedEntries(s.d.Agents, nil), nil
}

// AgentEntriesFor returns what agents of one project may ask for, by name.
func (s *Service) AgentEntriesFor(projectID string) []AgentEntry {
	if projectID == "" {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.unreadable() != nil {
		return nil
	}
	return sortedEntries(s.d.Agents, func(e AgentEntry) bool { return e.For(projectID) })
}

// SudoEntriesFor returns the items agents of the project may use as the sudo password on a
// machine, by name.
func (s *Service) SudoEntriesFor(projectID, machineID string) []AgentEntry {
	var out []AgentEntry
	for _, e := range s.AgentEntriesFor(projectID) {
		if _, ok := e.SudoOn(machineID); ok {
			out = append(out, e)
		}
	}
	return out
}

// CredentialEntriesFor is what credential_run may give agents of one project: everything but sudo
// password items, whose password goes to sudo_run alone.
func (s *Service) CredentialEntriesFor(projectID string) []AgentEntry {
	return slices.DeleteFunc(s.AgentEntriesFor(projectID), func(e AgentEntry) bool { return e.Type == "sudo" })
}

// HasAgentEntries reports whether agents of the project may ask for anything with credential_run:
// only then do their consoles get the credential tools, which cost tokens in every turn.
func (s *Service) HasAgentEntries(projectID string) bool {
	return len(s.CredentialEntriesFor(projectID)) > 0
}

// SetAgentEntry adds, changes or, with no projects, removes one item's entry. The item must exist.
func (s *Service) SetAgentEntry(e AgentEntry) (*AgentEntry, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.unreadable(); err != nil {
		return nil, err
	}
	if s.d.Header == nil {
		return nil, ErrAbsent
	}
	if !idRe.MatchString(e.ID) {
		return nil, fmt.Errorf("%w: id", ErrInvalid)
	}
	next := s.d
	next.Agents = maps.Clone(s.d.Agents)
	if next.Agents == nil {
		next.Agents = map[string]AgentEntry{}
	}
	if len(e.Projects) == 0 {
		if _, ok := next.Agents[e.ID]; !ok {
			return nil, nil
		}
		delete(next.Agents, e.ID)
		return nil, s.save(next)
	}
	if _, ok := s.d.Items[e.ID]; !ok {
		return nil, ErrNotFound
	}
	e.Projects = slices.Compact(slices.Sorted(slices.Values(e.Projects)))
	if err := e.validate(); err != nil {
		return nil, err
	}
	if _, ok := next.Agents[e.ID]; !ok && len(next.Agents) >= MaxAgentEntries {
		return nil, ErrFull
	}
	e.UpdatedAt = now()
	next.Agents[e.ID] = e
	if err := s.save(next); err != nil {
		return nil, err
	}
	return &e, nil
}
