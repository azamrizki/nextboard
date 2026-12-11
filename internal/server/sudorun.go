package server

import (
	"context"
	"encoding/json"
	"fmt"
	"maps"
	"net/http"
	"regexp"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/azamrizki/nextboard/internal/auth"
	"github.com/azamrizki/nextboard/internal/machine"
	"github.com/azamrizki/nextboard/internal/session"
	"github.com/azamrizki/nextboard/internal/vault"
)

// sudo_run (docs/API-vault.md, "sudo_run"): an agent runs one command as root with the sudo
// password the owner keeps in the vault, and never sees it. It is a credential request of kind
// sudo: the owner approves it in a browser, which opens the item and hands the password over, or
// a grant the owner gave before lets it run at once. The hub builds the call to sudo itself and
// gives sudo the password on its standard input; the command gets none, and its output comes back
// with the password hidden. Every request is in the credential log.
//
// A grant keeps the password in this process's memory, never on disk: for one console until it
// closes (8 hours at most, or Lock all), or for an agent of a project on a machine until the hub
// restarts. A hub restart forgets every grant.

const (
	sudoSessionMax = 8 * time.Hour
	sudoKind       = "sudo"
	credKind       = "credential"
)

// sudoProgram is the sudo the hub calls (tests give a stand-in).
var sudoProgram = "sudo"

// sudoUserRe is a user name for sudo -u: nothing a shell or sudo would read as more.
var sudoUserRe = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_.-]{0,31}$`)

// sudoGrant lets sudo_run go ahead without asking. It holds the password, which never leaves it
// but for sudo's standard input.
type sudoGrant struct {
	ID         string     `json:"id"`
	Scope      string     `json:"scope"` // session | always
	Item       string     `json:"item"`
	ItemName   string     `json:"itemName"`
	AgentID    string     `json:"agentId"`
	Agent      string     `json:"agent"`
	ProjectID  string     `json:"projectId"`
	MachineID  string     `json:"machineId"`
	Machine    string     `json:"machine"`
	User       string     `json:"user"` // who the commands run as
	SessionID  string     `json:"sessionId,omitempty"`
	Handle     string     `json:"handle,omitempty"`
	Console    string     `json:"console,omitempty"`
	Patterns   []string   `json:"patterns,omitempty"`
	Uses       int        `json:"uses"`
	By         string     `json:"by"`
	Request    string     `json:"request"` // the request whose approval gave it
	CreatedAt  time.Time  `json:"createdAt"`
	ExpiresAt  *time.Time `json:"expiresAt,omitempty"`
	LastUsedAt *time.Time `json:"lastUsedAt,omitempty"`
	password   string
	dropped    bool // revoked or ran out: no request takes it any more
}

func (g *sudoGrant) view() sudoGrant {
	v := *g
	v.Patterns = slices.Clone(g.Patterns)
	v.password = ""
	return v
}

// ---- the tool ----

var sudoToolDef = map[string]any{"name": "sudo_run",
	"description": "Run one shell command as root (or as user) on the machine this console works on, with the sudo password from the owner's vault. You never see the password: the hub gives it to sudo, the command itself gets no input, and its output comes back with the password hidden. The owner approves the command in NextBoard, unless they allowed this console or agent for a while, and every use is logged. sudo, su, doas and pkexec are refused in your own shell: use this tool for anything that needs root. It runs in the project folder. Never try to make the command reveal the password.",
	"inputSchema": toolSchema([]string{"command", "why"}, map[string]any{
		"command":    map[string]any{"type": "string", "description": "The command, without sudo, e.g. apt-get install -y nginx."},
		"why":        map[string]any{"type": "string", "description": "One sentence for the owner: what it is for."},
		"user":       map[string]any{"type": "string", "description": "Who it runs as; root by default."},
		"timeout_ms": map[string]any{"type": "integer", "description": "2 minutes by default, 10 at most."}})}

// sudoMachine is the machine a console's commands run on, and its folder there.
func sudoMachine(in session.Info) (string, string) {
	if in.RemoteMachineID != "" {
		return in.RemoteMachineID, in.RemoteCwd
	}
	return in.MachineID, in.Cwd
}

// sudoPlace is where sudo_run may run a command: the console's own machine and folder (part ""),
// or one of the project's other parts.
type sudoPlace struct {
	part, machineID, cwd string
}

// sudoPlaces are the console's own place and its project's other parts that an item gives the sudo
// password of to agents of the project. A console at a project's root (on This PC) works on parts
// on servers: their machines count, not only its own.
func (s *Server) sudoPlaces(t remoteTarget, machineID, cwd string) []sudoPlace {
	if t.projectID == "" || s.credVault == nil {
		return nil
	}
	has := map[string]bool{}
	ok := func(m string) bool {
		v, seen := has[m]
		if !seen {
			v = len(s.credVault.SudoEntriesFor(t.projectID, m)) > 0
			has[m] = v
		}
		return v
	}
	var out []sudoPlace
	if ok(machineID) {
		out = append(out, sudoPlace{machineID: machineID, cwd: cwd})
	}
	for _, p := range t.parts {
		if ok(p.machineID) {
			out = append(out, sudoPlace{part: p.name, machineID: p.machineID, cwd: p.cwd})
		}
	}
	return out
}

// hasSudo reports whether a console gets sudo_run: an item gives the sudo password of its machine,
// or of the machine of one of its project's parts, to agents of its project.
func (s *Server) hasSudo(t remoteTarget, sp session.Spec) bool {
	m, cwd := sp.MachineID, sp.Cwd
	if sp.RemoteMachineID != "" {
		m, cwd = sp.RemoteMachineID, sp.RemoteCwd
	}
	return len(s.sudoPlaces(t, m, cwd)) > 0
}

// sudoTool is sudo_run, with a part argument where the project has other parts.
func (t remoteTarget) sudoTool() map[string]any {
	if len(t.parts) == 0 {
		return sudoToolDef
	}
	out := maps.Clone(sudoToolDef)
	schema := maps.Clone(sudoToolDef["inputSchema"].(map[string]any))
	props := maps.Clone(schema["properties"].(map[string]any))
	props["part"] = map[string]any{"type": "string", "description": fmt.Sprintf(
		"The part of the project whose machine it runs on, in that part's folder: %s. Leave it out for your own folder, or when only one machine has a sudo password for agents.", t.partNames())}
	schema["properties"] = props
	out["inputSchema"] = schema
	return out
}

// sudoWhere picks the place of one call: the part it names, else the console's own place when
// that has sudo, else the one machine among the parts that has it.
func (s *Server) sudoWhere(t remoteTarget, part, machineID, cwd string) (sudoPlace, string) {
	places := s.sudoPlaces(t, machineID, cwd)
	if len(places) == 0 {
		return sudoPlace{}, "The owner keeps no sudo password for agents of this project on this machine. Tell the owner what you need to run as root and why."
	}
	names := func() string {
		var n []string
		for _, p := range places {
			if p.part != "" {
				n = append(n, p.part)
			}
		}
		return strings.Join(n, ", ")
	}
	if part = strings.TrimSpace(part); part != "" && !(t.homePart != "" && strings.EqualFold(part, t.homePart)) {
		for _, p := range t.parts {
			if strings.EqualFold(p.name, part) || p.id == part {
				for _, x := range places {
					if x.part == p.name {
						return x, ""
					}
				}
				return sudoPlace{}, fmt.Sprintf("The owner keeps no sudo password for agents of this project on the machine of %s. Parts with one: %s.", p.name, names())
			}
		}
		return sudoPlace{}, fmt.Sprintf("The project has no part %q. Parts with a sudo password: %s.", part, names())
	}
	if places[0].part == "" {
		return places[0], ""
	}
	if part != "" {
		return sudoPlace{}, fmt.Sprintf("The owner keeps no sudo password for agents of this project on your own machine. Name one of these parts: %s.", names())
	}
	for _, p := range places[1:] {
		if p.machineID != places[0].machineID {
			return sudoPlace{}, fmt.Sprintf("Several machines have a sudo password for agents of this project: name the part it is for: %s.", names())
		}
	}
	return places[0], ""
}

func (s *Server) sudoRun(ctx context.Context, t remoteTarget, raw json.RawMessage) (string, bool) {
	var a struct {
		Command   string `json:"command"`
		Why       string `json:"why"`
		User      string `json:"user"`
		Part      string `json:"part"`
		TimeoutMs int64  `json:"timeout_ms"`
	}
	if err := json.Unmarshal(raw, &a); err != nil {
		return fmt.Sprintf("invalid arguments: %v", err), true
	}
	if t.sessionID == "" || t.projectID == "" || s.credVault == nil {
		return "sudo_run is only for a console that works on a project.", true
	}
	command, why, user := strings.TrimSpace(a.Command), strings.TrimSpace(a.Why), strings.TrimSpace(a.User)
	if user == "" {
		user = "root"
	}
	switch {
	case command == "":
		return "command is empty", true
	case len(command) > credCommandMax || strings.ContainsRune(command, 0):
		return fmt.Sprintf("the command must be text of at most %d bytes", credCommandMax), true
	case why == "":
		return "say why in one sentence: the owner reads it before approving", true
	case utf8.RuneCountInString(why) > credWhyMax:
		return fmt.Sprintf("why: at most %d characters", credWhyMax), true
	case !sudoUserRe.MatchString(user):
		return fmt.Sprintf("%q is not a user name", a.User), true
	}
	if s.orch != nil {
		if answer := s.orch.BlockedAnswer(t.projectID, command); answer != "" {
			return answer, true
		}
	}
	info, ok := s.sessions.Info(t.sessionID)
	if !ok {
		return "This console is gone.", true
	}
	machineID, cwd := sudoMachine(info)
	place, msg := s.sudoWhere(t, a.Part, machineID, cwd)
	if msg != "" {
		return msg, true
	}
	machineID, cwd = place.machineID, place.cwd
	host, ok := s.machines.Host(machineID)
	if !ok {
		return "The machine of this console is no longer registered in NextBoard.", true
	}
	hi := host.Info()
	entries := s.credVault.SudoEntriesFor(t.projectID, machineID)
	if len(entries) == 0 {
		return "The owner keeps no sudo password for agents of this project on this machine. Tell the owner what you need to run as root and why.", true
	}
	e := entries[0]
	for _, x := range entries {
		if m, _ := x.SudoOn(machineID); hi.User != "" && m.User == hi.User {
			e = x
			break
		}
	}
	timeout := credRunDefault
	if a.TimeoutMs > 0 {
		timeout = min(time.Duration(a.TimeoutMs)*time.Millisecond, credRunMax)
	}
	agentName := info.Agent
	if ag, ok := s.agents.Get(info.Agent); ok && ag.Name != "" {
		agentName = ag.Name
	}
	target := ""
	if hi.User != "" && hi.Host != "" {
		target = hi.User + "@" + hi.Host
	}
	now := time.Now().UTC()
	req := &credRequest{ID: auth.RandomID("cr_"), Kind: sudoKind, State: "waiting", SessionID: info.ID, Handle: info.Handle, AgentID: info.Agent,
		Agent: agentName, Console: info.Name, ProjectID: t.projectID, WorkspaceID: info.WorkspaceID, MachineID: machineID, Machine: hi.Name,
		Target: target, Cwd: cwd, Command: command, Why: why, User: user, Uses: []credUse{{Item: e.ID, Name: e.Name, Value: "password"}},
		TimeoutMs: timeout.Milliseconds(), CreatedAt: now, NoPassword: e.Sudo.NoPassword, done: make(chan struct{})}

	// A grant the owner gave lets it run at once.
	g, password, outside := s.credReqs.takeGrant(req)
	if g != "" {
		req.State, req.Approved, req.Grant, req.By = "running", "grant", g, "grant"
		s.credReqs.mu.Lock()
		req.ExpiresAt = now
		s.credReqs.m[req.ID] = req
		view := req.copy()
		s.credReqs.mu.Unlock()
		s.credPublish(req.ID, "running")
		s.events.Publish(map[string]any{"type": "sudoGrant"})
		go s.sudoExecute(view, password)
		return s.credAwait(ctx, req.ID)
	}
	req.Outside = outside
	if msg := s.credReqs.add(req); msg != "" {
		return msg, true
	}
	time.AfterFunc(s.credReqs.expiry, func() { s.credExpire(req.ID) })
	s.credPublish(req.ID, "waiting")
	s.credAttention(info, req)
	return s.credAwait(ctx, req.ID)
}

// ---- grants ----

// sudoPatternMatch: the whole command is the pattern, where "*" stands for any text. A command
// with anything a shell reads as more than one command, a redirection or an expansion never
// matches, so that "apt-get install *" does not let "apt-get install x; rm -rf /" through.
func sudoPatternMatch(pattern, command string) bool {
	command = strings.Join(strings.Fields(command), " ")
	if strings.ContainsAny(command, ";&|`$<>(){}\\\n\r'\"") {
		return false
	}
	pieces := strings.Split(strings.Join(strings.Fields(pattern), " "), "*")
	if len(pieces) == 1 {
		return command == pieces[0]
	}
	if !strings.HasPrefix(command, pieces[0]) {
		return false
	}
	rest := command[len(pieces[0]):]
	last := pieces[len(pieces)-1]
	for _, p := range pieces[1 : len(pieces)-1] {
		i := strings.Index(rest, p)
		if i < 0 {
			return false
		}
		rest = rest[i+len(p):]
	}
	return strings.HasSuffix(rest, last)
}

func (g *sudoGrant) covers(r *credRequest, now time.Time) (applies, matches bool) {
	if g.dropped || (g.ExpiresAt != nil && now.After(*g.ExpiresAt)) {
		return false, false
	}
	if len(r.Uses) != 1 || g.Item != r.Uses[0].Item || g.MachineID != r.MachineID || g.User != r.User || g.ProjectID != r.ProjectID {
		return false, false
	}
	switch g.Scope {
	case "session":
		if g.SessionID != r.SessionID {
			return false, false
		}
	case "always":
		if g.AgentID != r.AgentID {
			return false, false
		}
	default:
		return false, false
	}
	if len(g.Patterns) == 0 {
		return true, true
	}
	for _, p := range g.Patterns {
		if sudoPatternMatch(p, r.Command) {
			return true, true
		}
	}
	return true, false
}

// takeGrant finds a grant that lets this request run: its id and the password. outside says a
// grant would apply but the command matches none of its patterns, so the owner is asked.
func (c *credRequests) takeGrant(r *credRequest) (id, password string, outside bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	now := time.Now().UTC()
	c.sweepLocked(now)
	for _, g := range c.grants {
		applies, matches := g.covers(r, now)
		if !applies {
			continue
		}
		if !matches {
			outside = true
			continue
		}
		g.Uses++
		g.LastUsedAt = &now
		return g.ID, g.password, false
	}
	return "", "", outside
}

// sweepLocked drops grants that ran out.
func (c *credRequests) sweepLocked(now time.Time) {
	for id, g := range c.grants {
		if g.dropped || (g.ExpiresAt != nil && now.After(*g.ExpiresAt)) {
			g.password = ""
			delete(c.grants, id)
		}
	}
}

// addGrant keeps a grant the owner gave with an approval.
func (c *credRequests) addGrant(g *sudoGrant) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.grants == nil {
		c.grants = map[string]*sudoGrant{}
	}
	c.grants[g.ID] = g
}

// dropGrants removes the grants keep says yes to and tells whether there were any.
func (c *credRequests) dropGrants(keep func(*sudoGrant) bool) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	n := 0
	for id, g := range c.grants {
		if keep(g) {
			g.password, g.dropped = "", true
			delete(c.grants, id)
			n++
		}
	}
	return n > 0
}

func (c *credRequests) grantViews() []sudoGrant {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.sweepLocked(time.Now().UTC())
	out := make([]sudoGrant, 0, len(c.grants))
	for _, g := range c.grants {
		out = append(out, g.view())
	}
	slices.SortFunc(out, func(a, b sudoGrant) int { return a.CreatedAt.Compare(b.CreatedAt) })
	return out
}

func (s *Server) sudoDropGrants(keep func(*sudoGrant) bool) {
	if s.credReqs.dropGrants(keep) {
		s.events.Publish(map[string]any{"type": "sudoGrant"})
	}
}

// sudoGrantFor checks the scope the owner picked against the item's setting in the catalog, which
// the browser that approves wrote from the item's blob, and makes the grant.
func (s *Server) sudoGrantFor(r *credRequest, scope, password, by string) (*sudoGrant, error) {
	var e vault.AgentEntry
	found := false
	for _, x := range s.credVault.AgentEntriesFor(r.ProjectID) {
		if x.ID == r.Uses[0].Item {
			e, found = x, true
		}
	}
	if _, ok := e.SudoOn(r.MachineID); !found || !ok {
		return nil, fmt.Errorf("%w: the item no longer gives the sudo password of this machine to agents of this project", errCredBad)
	}
	switch {
	case scope == "session" && (e.Sudo.Approval == "session" || e.Sudo.Approval == "always"):
	case scope == "always" && e.Sudo.Approval == "always":
	default:
		return nil, fmt.Errorf("%w: the item does not allow a %s grant", errCredBad, scope)
	}
	now := time.Now().UTC()
	g := &sudoGrant{ID: auth.RandomID("sg_"), Scope: scope, Item: e.ID, ItemName: e.Name, AgentID: r.AgentID, Agent: r.Agent,
		ProjectID: r.ProjectID, MachineID: r.MachineID, Machine: r.Machine, User: r.User, Patterns: slices.Clone(e.Sudo.Patterns),
		By: by, Request: r.ID, CreatedAt: now, password: password}
	if scope == "session" {
		end := now.Add(sudoSessionMax)
		g.SessionID, g.Handle, g.Console, g.ExpiresAt = r.SessionID, r.Handle, r.Console, &end
	}
	return g, nil
}

// wireSudoGrants drops a console's grants when it closes.
func (s *Server) wireSudoGrants() {
	onChange := s.sessions.OnChange
	s.sessions.OnChange = func(in session.Info) {
		if onChange != nil {
			onChange(in)
		}
		if in.Status == "exited" {
			s.sudoDropGrants(func(g *sudoGrant) bool { return g.Scope == "session" && g.SessionID == in.ID })
		}
	}
	onRemove := s.sessions.OnRemove
	s.sessions.OnRemove = func(sp session.Spec) {
		if onRemove != nil {
			onRemove(sp)
		}
		s.sudoDropGrants(func(g *sudoGrant) bool { return g.Scope == "session" && g.SessionID == sp.ID })
	}
}

// ---- running it ----

// sudoScript calls sudo. -S reads the password from standard input, -k makes sudo always read
// it (a cached login would leave it there for the command), -p ” prints no prompt. The command
// runs in sh with its standard input on /dev/null, so whatever sudo left of the input is not its
// to read, and it stands in an argument, never in the script's text.
//
// With no password (an item for NOPASSWD sudo), -n makes sudo refuse at once where it would ask
// for one, and -k keeps a cached login from passing for NOPASSWD.
func sudoScript(user, command string, noPassword bool) string {
	flags := " -S -k -p '' -u "
	if noPassword {
		flags = " -n -k -u "
	}
	return "exec " + machine.Quote(sudoProgram) + flags + machine.Quote(user) + " -- /bin/sh -c " +
		machine.Quote(`exec </dev/null; eval "$1"`) + " nb " + machine.Quote(command)
}

// sudoRefusal is what sudo said when it would not take the password, "" when it took it.
func sudoRefusal(res *machine.ExecResult) string {
	if res.ExitCode == 0 {
		return ""
	}
	errOut := string(res.Stderr)
	switch {
	case strings.Contains(errOut, "incorrect password attempt"), strings.HasPrefix(errOut, "Sorry, try again"):
		return "wrong"
	case strings.Contains(errOut, "is not in the sudoers file"), strings.Contains(errOut, "is not allowed to run sudo"):
		return "not allowed"
	case strings.Contains(errOut, "a password is required"):
		return "password required"
	}
	return ""
}

func (s *Server) sudoExecute(r credRequest, password string) {
	censor := vault.NewNamedCensor([]vault.Named{{Value: password, Item: r.Uses[0].Name}})
	host, ok := s.machines.Host(r.MachineID)
	if !ok {
		s.credEnd(r.ID, "running", "failed", "The command could not run: its machine is no longer registered.", true, nil)
		return
	}
	timeout := time.Duration(r.TimeoutMs) * time.Millisecond
	noPassword := password == ""
	var stdin []byte
	if !noPassword {
		stdin = []byte(password + "\n")
	}
	ctx, cancel := context.WithTimeout(context.Background(), timeout+15*time.Second)
	defer cancel()
	start := time.Now()
	res, err := machine.Exec(ctx, host, machine.ExecSpec{Cwd: r.Cwd, Script: sudoScript(r.User, r.Command, noPassword), Stdin: stdin, Timeout: timeout, MaxOutput: credOutputMax})
	clear(stdin)
	took := time.Since(start).Milliseconds()
	if err != nil {
		s.credEnd(r.ID, "running", "failed", "The command could not run: "+censor.Clean(err.Error(), false), true, func(x *credRequest) { x.DurationMs = took })
		return
	}
	code := res.ExitCode
	switch sudoRefusal(res) {
	case "wrong":
		// a wrong password kept in a grant would only count failed attempts against the account
		s.sudoDropGrants(func(g *sudoGrant) bool { return g.Item == r.Uses[0].Item && g.MachineID == r.MachineID })
		s.credEnd(r.ID, "running", "failed", fmt.Sprintf("sudo on %s did not take the password of %q: the command did not run. Tell the owner the vault item may not hold the sudo password of that machine's user.", r.Machine, r.Uses[0].Name), true,
			func(x *credRequest) { x.ExitCode, x.DurationMs, x.Note = &code, took, "wrong sudo password" })
		return
	case "password required":
		s.sudoDropGrants(func(g *sudoGrant) bool { return g.Item == r.Uses[0].Item && g.MachineID == r.MachineID })
		s.credEnd(r.ID, "running", "failed", fmt.Sprintf("sudo on %s asks for a password, but the vault item %q has none (it is for sudo without a password, NOPASSWD): the command did not run. Tell the owner to put the sudo password in that item, or to allow the user sudo without a password on that machine.", r.Machine, r.Uses[0].Name), true,
			func(x *credRequest) { x.ExitCode, x.DurationMs, x.Note = &code, took, "sudo asks for a password" })
		return
	case "not allowed":
		s.credEnd(r.ID, "running", "failed", fmt.Sprintf("The user on %s may not use sudo: the command did not run. Tell the owner.", r.Machine), true,
			func(x *credRequest) { x.ExitCode, x.DurationMs, x.Note = &code, took, "user may not use sudo" })
		return
	}
	text, isError, masked := credOutcomeCount(res, timeout, censor)
	s.credEnd(r.ID, "running", "done", text, isError, func(x *credRequest) { x.ExitCode, x.DurationMs, x.Masked = &code, took, masked })
}

// ---- the owner's side ----

func (s *Server) handleSudoGrants(w http.ResponseWriter, r *http.Request, p *principal) {
	writeJSON(w, http.StatusOK, map[string]any{"items": s.credReqs.grantViews()})
}

func (s *Server) handleSudoGrantDelete(w http.ResponseWriter, r *http.Request, p *principal) {
	id := r.PathValue("id")
	if !s.credReqs.dropGrants(func(g *sudoGrant) bool { return g.ID == id }) {
		writeErrCode(w, http.StatusNotFound, "grant_not_found", "there is no such grant")
		return
	}
	s.events.Publish(map[string]any{"type": "sudoGrant"})
	writeJSON(w, http.StatusOK, okBody)
}

// handleSudoGrantsDelete drops every grant, or those of one scope (?scope=session: Lock all).
func (s *Server) handleSudoGrantsDelete(w http.ResponseWriter, r *http.Request, p *principal) {
	scope := r.URL.Query().Get("scope")
	if scope != "" && scope != "session" && scope != "always" {
		writeErr(w, http.StatusBadRequest, "scope is session or always")
		return
	}
	s.sudoDropGrants(func(g *sudoGrant) bool { return scope == "" || g.Scope == scope })
	writeJSON(w, http.StatusOK, okBody)
}
