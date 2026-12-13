package server

// The tools of /mcp (docs/API-mcp-access.md §5). They reuse the voice assistant's tools
// (voicetools.go) where those fit, with one voice session per connection that holds its
// confirmations and the project it uses, and sees only the connection's projects. Every call is
// recorded in the last calls of Settings › MCP access.

import (
	"context"
	"encoding/json"
	"fmt"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/azamrizki/nextboard/internal/agent"
	"github.com/azamrizki/nextboard/internal/delivery"
	"github.com/azamrizki/nextboard/internal/gitsvc"
	"github.com/azamrizki/nextboard/internal/jobs"
	"github.com/azamrizki/nextboard/internal/mcpaccess"
	"github.com/azamrizki/nextboard/internal/orch"
	"github.com/azamrizki/nextboard/internal/project"
	"github.com/azamrizki/nextboard/internal/session"
)

const (
	accessLogMax  = 200
	accessGitWait = 3 * time.Minute
	accessChatUp  = 30 * time.Second
	accessCmdMax  = 10 * time.Minute
	accessCmdDef  = 2 * time.Minute
	accessOutMax  = 8000
)

// Levels of a tool: whether a connection's confirm setting holds it for a spoken yes.
const (
	levelNever   = ""        // confirm, use_project
	levelRead    = "read"    // held only with confirm "all"
	levelChanges = "changes" // held with "changes" and "all"
	levelRisky   = "risky"   // always held
	levelAlways  = "always"  // always held, whatever the setting
)

// accessArgs are a tool call's arguments.
type accessArgs struct {
	Project   string   `json:"project"`
	Part      string   `json:"part"`
	Agent     string   `json:"agent"`
	Text      string   `json:"text"`
	Answer    string   `json:"answer"`
	Query     string   `json:"query"`
	Prompt    string   `json:"prompt"`
	Handle    string   `json:"handle"`
	Message   string   `json:"message"`
	Paths     []string `json:"paths"`
	Mode      string   `json:"mode"`
	Branch    string   `json:"branch"`
	Mission   string   `json:"mission"`
	Action    string   `json:"action"`
	Command   string   `json:"command"`
	TimeoutMs int64    `json:"timeout_ms"`
	Limit     int      `json:"limit"`
	ConfirmID string   `json:"confirmId"`
	Yes       bool     `json:"yes"`
}

func (a *accessArgs) trim() {
	for _, p := range []*string{&a.Project, &a.Part, &a.Agent, &a.Text, &a.Answer, &a.Query, &a.Prompt, &a.Handle,
		&a.Message, &a.Mode, &a.Branch, &a.Mission, &a.Action, &a.Command, &a.ConfirmID} {
		*p = strings.TrimSpace(*p)
	}
}

// accessCall is one call: who makes it, its state, its arguments.
type accessCall struct {
	c mcpaccess.Connection
	v *voiceSession
	a accessArgs
}

type accessTool struct {
	group  string // "" = reading
	level  string
	desc   string
	params string
	run    func(s *Server, ctx context.Context, x *accessCall) voiceToolResult
	// levelOf, when set, picks the level from the arguments (mission_action: stop is risky)
	levelOf func(a accessArgs) string
	// ask is the question a held call asks
	ask func(s *Server, lang string, a accessArgs) string
	// what sums a call up for the log
	what func(a accessArgs) string
}

var (
	accessToolOrder = []string{"list_projects", "use_project", "overview", "needs_me", "agent_reply", "search_memory",
		"git_status", "git_log", "missions", "send_to_agent", "answer_agent", "start_agent", "new_chat", "stop_agent",
		"close_agent", "tell_lead", "mission_action", "git_commit", "git_pull", "git_push", "git_switch", "run_command", "confirm"}
	accessTools map[string]accessTool
)

func init() {
	const (
		proj  = `"project":{"type":"string","description":"The project by name or id; leave it out for the one set with use_project."}`
		part  = `"part":{"type":"string","description":"A part of the project by name or id (projects with several folders or machines); leave it out for its main part."}`
		agArg = `"agent":{"type":"string","description":"The agent as the owner says it: a handle (\"Arkan\"), a NextCode chat title, or an id."}`
	)
	obj := func(props string, required ...string) string {
		req := "[]"
		if len(required) > 0 {
			b, _ := json.Marshal(required)
			req = string(b)
		}
		return `{"type":"object","properties":{` + props + `},"required":` + req + `,"additionalProperties":false}`
	}
	agentWhat := func(a accessArgs) string { return a.Agent + textWhat(a.Text) }
	projWhat := func(a accessArgs) string { return a.Project }
	accessTools = map[string]accessTool{
		"list_projects": {level: levelRead, desc: "The projects: name, id, parts and the machines they are on, agents running.",
			params: obj(""), run: (*Server).accessListProjects},
		"use_project": {level: levelNever, desc: "Sets the project later calls use when they name none (\"\" for none).",
			params: obj(`"project":{"type":"string","description":"The project by name or id; \"\" for none."}`, "project"), run: (*Server).accessUseProject, what: projWhat},
		"overview": {level: levelRead, desc: voiceTools["overview"].desc, params: obj(proj), run: voiceRun("overview"), what: projWhat},
		"needs_me": {level: levelRead, desc: voiceTools["needs_me"].desc, params: obj(""), run: voiceRun("needs_me")},
		"agent_reply": {level: levelRead, desc: voiceTools["agent_reply"].desc, params: obj(agArg, "agent"),
			run: voiceRun("agent_reply"), what: agentWhat},
		"search_memory": {level: levelRead, desc: voiceTools["search_memory"].desc,
			params: obj(`"query":{"type":"string","description":"What to look for."},`+proj, "query"), run: (*Server).accessSearchMemory,
			what: func(a accessArgs) string { return a.Query }},
		"git_status": {level: levelRead, desc: "Git status of a project: branch, upstream, commits ahead and behind, changed files.",
			params: obj(proj + "," + part), run: (*Server).accessGitStatus, what: projWhat},
		"git_log": {level: levelRead, desc: "The last commits of a project.",
			params: obj(proj + "," + part + `,"limit":{"type":"integer","description":"How many, 20 at most (10 by default)."}`), run: (*Server).accessGitLog, what: projWhat},
		"missions": {level: levelRead, desc: "Missions that run (the lead running work with a team of agents): goal, state, tasks done.",
			params: obj(proj), run: (*Server).accessMissions, what: projWhat},

		"send_to_agent": {group: mcpaccess.GroupAgents, level: levelChanges, desc: voiceTools["send_to_agent"].desc,
			params: obj(agArg+`,"text":{"type":"string","description":"The message, in the owner's words."}`, "agent", "text"),
			run:    voiceRun("send_to_agent"), ask: voiceAsk("send_to_agent"), what: agentWhat},
		"answer_agent": {group: mcpaccess.GroupAgents, level: levelChanges, desc: voiceTools["answer_agent"].desc,
			params: obj(agArg+`,"answer":{"type":"string","description":"The owner's answer: yes, no, or the chosen option in words."}`, "agent", "answer"),
			run:    voiceRun("answer_agent"), ask: voiceAsk("answer_agent"), what: func(a accessArgs) string { return a.Agent + textWhat(a.Answer) }},
		"start_agent": {group: mcpaccess.GroupAgents, level: levelChanges, desc: "Starts a new agent console on the project's board; prompt, if given, is delivered once it is ready.",
			params: obj(`"agent":{"type":"string","description":"Which agent: claude, codex, opencode, gemini, … (claude by default)."},` + proj + "," + part +
				`,"handle":{"type":"string","description":"A name for it (optional)."},"prompt":{"type":"string","description":"Its first task (optional)."}`),
			run: (*Server).accessStartAgent, ask: func(s *Server, lang string, a accessArgs) string {
				return tr(lang, "Mulai agen "+cmpStr(a.Agent, "claude")+" baru?", "Start a new "+cmpStr(a.Agent, "claude")+" agent?")
			}, what: func(a accessArgs) string { return cmpStr(a.Agent, "claude") + " · " + a.Project + textWhat(a.Prompt) }},
		"new_chat": {group: mcpaccess.GroupAgents, level: levelChanges, desc: "Opens a new NextCode chat in the project; prompt, if given, is its first message.",
			params: obj(proj + `,"prompt":{"type":"string","description":"Its first message (optional)."}`), run: (*Server).accessNewChat,
			ask: func(s *Server, lang string, a accessArgs) string {
				return tr(lang, "Buka obrolan NextCode baru?", "Open a new NextCode chat?")
			}, what: func(a accessArgs) string { return a.Project + textWhat(a.Prompt) }},
		"stop_agent": {group: mcpaccess.GroupAgents, level: levelRisky, desc: voiceTools["stop_agent"].desc, params: obj(agArg, "agent"),
			run: voiceRun("stop_agent"), ask: voiceAsk("stop_agent"), what: agentWhat},
		"close_agent": {group: mcpaccess.GroupAgents, level: levelRisky, desc: "Ends an agent's console (it leaves the board).", params: obj(agArg, "agent"),
			run: (*Server).accessCloseAgent, ask: func(s *Server, lang string, a accessArgs) string {
				return tr(lang, "Tutup "+a.Agent+"?", "Close "+a.Agent+"?")
			}, what: agentWhat},

		"tell_lead": {group: mcpaccess.GroupLead, level: levelChanges, desc: voiceTools["tell_lead"].desc,
			params: obj(`"text":{"type":"string","description":"The order, in the owner's words."},`+proj, "text"), run: voiceRun("tell_lead"),
			ask: func(s *Server, lang string, a accessArgs) string {
				return tr(lang, "Sampaikan ke lead: "+clipRunes(a.Text, 120)+"?", "Tell the lead: "+clipRunes(a.Text, 120)+"?")
			}, what: func(a accessArgs) string { return a.Project + textWhat(a.Text) }},
		"mission_action": {group: mcpaccess.GroupLead, level: levelChanges, desc: "Pauses, resumes or stops a mission.",
			params: obj(`"mission":{"type":"string","description":"The mission's id, or words of its goal."},"action":{"type":"string","enum":["pause","resume","stop"]}`, "mission", "action"),
			run:    (*Server).accessMissionAction, levelOf: func(a accessArgs) string {
				if a.Action == "stop" {
					return levelRisky
				}
				return levelChanges
			}, ask: func(s *Server, lang string, a accessArgs) string {
				words := map[string][2]string{"pause": {"Jeda", "Pause"}, "resume": {"Lanjutkan", "Resume"}, "stop": {"Hentikan", "Stop"}}[a.Action]
				return tr(lang, words[0]+" misi "+clipRunes(a.Mission, 60)+"?", words[1]+" the mission "+clipRunes(a.Mission, 60)+"?")
			}, what: func(a accessArgs) string { return a.Action + " · " + a.Mission }},

		"git_commit": {group: mcpaccess.GroupGit, level: levelChanges, desc: "Commits the listed files, or every change, with a message.",
			params: obj(`"message":{"type":"string","description":"The commit message."},"paths":{"type":"array","items":{"type":"string"},"description":"Files to commit; leave out for every change."},`+proj+","+part, "message"),
			run:    (*Server).accessGitCommit, ask: func(s *Server, lang string, a accessArgs) string {
				return tr(lang, "Commit dengan pesan: "+clipRunes(a.Message, 100)+"?", "Commit with the message: "+clipRunes(a.Message, 100)+"?")
			}, what: func(a accessArgs) string { return a.Project + textWhat(a.Message) }},
		"git_pull": {group: mcpaccess.GroupGit, level: levelChanges, desc: "Pulls the branch from its upstream and waits for the end.",
			params: obj(`"mode":{"type":"string","enum":["ff-only","merge","rebase"],"description":"ff-only by default."},` + proj + "," + part),
			run:    (*Server).accessGitPull, ask: func(s *Server, lang string, a accessArgs) string {
				return tr(lang, "Pull sekarang?", "Pull now?")
			}, what: projWhat},
		"git_push": {group: mcpaccess.GroupGit, level: levelRisky, desc: "Pushes the branch to its remote and waits for the end.",
			params: obj(proj + "," + part), run: (*Server).accessGitPush, ask: (*Server).accessPushQuestion, what: projWhat},
		"git_switch": {group: mcpaccess.GroupGit, level: levelRisky, desc: "Switches to another branch.",
			params: obj(`"branch":{"type":"string"},`+proj+","+part, "branch"), run: (*Server).accessGitSwitch,
			ask: func(s *Server, lang string, a accessArgs) string {
				return tr(lang, "Pindah ke branch "+a.Branch+"?", "Switch to the branch "+a.Branch+"?")
			}, what: func(a accessArgs) string { return a.Project + " → " + a.Branch }},

		"run_command": {group: mcpaccess.GroupCommands, level: levelAlways, desc: "Runs a shell command in the project's folder on its machine, as the machine's user (never as root), and returns its output.",
			params: obj(`"command":{"type":"string"},`+proj+","+part+`,"timeout_ms":{"type":"integer","description":"2 minutes by default, 10 at most."}`, "command"),
			run:    (*Server).accessRunCommand, ask: func(s *Server, lang string, a accessArgs) string {
				return tr(lang, "Jalankan perintah: "+clipRunes(a.Command, 120)+"?", "Run the command: "+clipRunes(a.Command, 120)+"?")
			}, what: func(a accessArgs) string { return a.Project + " · " + clipRunes(a.Command, 80) }},

		"confirm": {level: levelNever, desc: "Runs (yes) or drops (no) a call that waited for the owner's confirmation. Say yes only when the owner clearly said so.",
			params: obj(`"confirmId":{"type":"string"},"yes":{"type":"boolean"}`, "confirmId", "yes")},
	}
}

func cmpStr(s, def string) string {
	if s == "" {
		return def
	}
	return s
}

func textWhat(t string) string {
	if t == "" {
		return ""
	}
	return ` · "` + clipRunes(t, 60) + `"`
}

// accessToolList is what tools/list gives a connection: the tools of its groups.
func accessToolList(c mcpaccess.Connection) []map[string]any {
	out := []map[string]any{}
	for _, name := range accessToolOrder {
		t := accessTools[name]
		if !c.Has(t.group) {
			continue
		}
		out = append(out, map[string]any{"name": name, "description": t.desc, "inputSchema": json.RawMessage(t.params)})
	}
	return out
}

// accessSession is a connection's voice session: its confirmations and the project it uses.
func (s *Server) accessSession(c mcpaccess.Connection) *voiceSession {
	id := c.ID
	nv := &voiceSession{lastUsed: time.Now(), sees: func(pid string) bool {
		now, ok := s.mcpAccess.Get(id)
		return ok && now.Sees(pid)
	}}
	v, _ := s.accessSessions.LoadOrStore(id, nv)
	return v.(*voiceSession)
}

// held says whether a call at this level waits for a spoken yes.
func held(level, confirm string) bool {
	switch level {
	case levelAlways, levelRisky:
		return true
	case levelChanges:
		return confirm == mcpaccess.ConfirmChanges || confirm == mcpaccess.ConfirmAll
	case levelRead:
		return confirm == mcpaccess.ConfirmAll
	}
	return false
}

var accessGroupNames = map[string]string{mcpaccess.GroupAgents: "Agents", mcpaccess.GroupLead: "Board & lead",
	mcpaccess.GroupGit: "Git", mcpaccess.GroupCommands: "Commands"}

// runAccessTool runs one tool for a connection.
func (s *Server) runAccessTool(ctx context.Context, c mcpaccess.Connection, name string, raw json.RawMessage) voiceToolResult {
	lang := s.voiceLang()
	t, ok := accessTools[name]
	if !ok {
		return voiceFail("there is no tool " + name)
	}
	var a accessArgs
	if len(raw) > 0 && string(raw) != "null" {
		if err := json.Unmarshal(raw, &a); err != nil {
			return voiceFail("the arguments are not valid: " + err.Error())
		}
	}
	a.trim()
	v := s.accessSession(c)
	if name == "confirm" {
		return s.accessConfirm(ctx, c, v, a)
	}
	what := ""
	if t.what != nil {
		what = t.what(a)
	}
	if !c.Has(t.group) {
		s.accessLog.add(c, name, what, "refused")
		return voiceFail(tr(lang, "Koneksi ini tidak punya izin "+accessGroupNames[t.group]+": nyalakan di Settings › MCP access.",
			"This connection does not have "+accessGroupNames[t.group]+": turn it on in Settings › MCP access."))
	}
	level := t.level
	if t.levelOf != nil {
		level = t.levelOf(a)
	}
	if held(level, c.Confirm) {
		q := tr(lang, "Lanjutkan "+name+"?", "Go ahead with "+name+"?")
		if t.ask != nil {
			q = t.ask(s, lang, a)
		}
		b, _ := json.Marshal(a)
		id := v.tools.hold(name, b)
		s.accessLog.add(c, name, what, "asked")
		return voiceToolResult{OK: true, NeedsConfirm: &voiceNeedsConfirm{ConfirmID: id, Question: q},
			Say: q + tr(lang, " Ya atau batal?", " Yes or cancel?")}
	}
	return s.accessRun(ctx, c, v, name, a, level == levelRead || level == levelNever)
}

// accessRun runs a tool now and records the call.
func (s *Server) accessRun(ctx context.Context, c mcpaccess.Connection, v *voiceSession, name string, a accessArgs, read bool) voiceToolResult {
	t := accessTools[name]
	res := t.run(s, ctx, &accessCall{c: c, v: v, a: a})
	outcome := "done"
	switch {
	case !res.OK:
		outcome = "failed"
	case res.NeedsConfirm != nil:
		outcome = "asked"
	case read:
		outcome = "read"
	}
	what := ""
	if t.what != nil {
		what = t.what(a)
	}
	s.accessLog.add(c, name, what, outcome)
	return res
}

func (s *Server) accessConfirm(ctx context.Context, c mcpaccess.Connection, v *voiceSession, a accessArgs) voiceToolResult {
	lang := s.voiceLang()
	p, ok := v.tools.take(a.ConfirmID)
	if !ok {
		return voiceFail(tr(lang, "Tidak ada yang menunggu konfirmasi, atau sudah kedaluwarsa.", "Nothing waits for a confirmation, or it expired."))
	}
	t, known := accessTools[p.name]
	var held accessArgs
	_ = json.Unmarshal(p.args, &held)
	what := ""
	if known && t.what != nil {
		what = t.what(held)
	}
	if !a.Yes {
		s.accessLog.add(c, p.name, what, "cancelled")
		return voiceToolResult{OK: true, Say: tr(lang, "Baik, dibatalkan.", "Okay, cancelled.")}
	}
	// the connection may have lost the group while the call waited
	if now, ok := s.mcpAccess.Get(c.ID); !known || !ok || now.RevokedAt != nil || !now.Has(t.group) {
		s.accessLog.add(c, p.name, what, "refused")
		return voiceFail(tr(lang, "Koneksi ini tidak lagi punya izin untuk itu.", "This connection may no longer do that."))
	} else {
		c = now
	}
	return s.accessRun(ctx, c, v, p.name, held, false)
}

// ---- resolving --------------------------------------------------------------------------------

// accessProject finds the project a call names (or the one in use); ok with an empty project
// when none is named or in use.
func (s *Server) accessProject(x *accessCall) (project.Project, *voiceToolResult) {
	lang := s.voiceLang()
	name := x.a.Project
	if name == "" {
		pid, _, _ := x.v.Context()
		if pid == "" {
			return project.Project{}, nil
		}
		if p, ok := s.projects.Get(pid); ok && x.v.seen(pid) {
			return p, nil
		}
		return project.Project{}, nil
	}
	var all []project.Project
	for _, p := range s.projects.List() {
		if x.v.seen(p.ID) && (!p.Archived() || p.ID == name) {
			all = append(all, p)
		}
	}
	needle := orch.Norm(name)
	levels := []func(p project.Project) bool{
		func(p project.Project) bool { return p.ID == name },
		func(p project.Project) bool { return needle != "" && orch.Norm(p.Name) == needle },
		func(p project.Project) bool { return needle != "" && strings.HasPrefix(orch.Norm(p.Name), needle) },
		func(p project.Project) bool { return len(needle) >= 3 && strings.Contains(orch.Norm(p.Name), needle) },
	}
	for _, match := range levels {
		var found []project.Project
		for _, p := range all {
			if match(p) {
				found = append(found, p)
			}
		}
		if len(found) == 1 {
			return found[0], nil
		}
		if len(found) > 1 {
			names := make([]string, 0, len(found))
			for _, p := range found {
				names = append(names, p.Name)
			}
			r := voiceFail(tr(lang, "Ada beberapa proyek yang cocok: ", "Several projects fit: ") + strings.Join(names, ", ") + tr(lang, ". Yang mana?", ". Which one?"))
			return project.Project{}, &r
		}
	}
	r := voiceFail(tr(lang, "Saya tidak menemukan proyek "+name+".", "I found no project called "+name+"."))
	return project.Project{}, &r
}

// accessNeedProject is accessProject when the call needs a project.
func (s *Server) accessNeedProject(x *accessCall) (project.Project, *voiceToolResult) {
	p, bad := s.accessProject(x)
	if bad != nil {
		return p, bad
	}
	if p.ID == "" {
		r := voiceFail(tr(s.voiceLang(), "Untuk proyek yang mana?", "For which project?"))
		return p, &r
	}
	return p, nil
}

// accessPart finds the part a call names in a project; its main part when none.
func (s *Server) accessPart(p project.Project, name string) (project.Part, *voiceToolResult) {
	if name == "" {
		return p.DefaultPart(), nil
	}
	needle := orch.Norm(name)
	for _, pt := range p.Parts {
		if pt.ID == name || orch.Norm(pt.Name) == needle {
			return pt, nil
		}
	}
	names := make([]string, 0, len(p.Parts))
	for _, pt := range p.Parts {
		names = append(names, pt.Name)
	}
	lang := s.voiceLang()
	r := voiceFail(tr(lang, p.Name+" tidak punya bagian "+name+". Bagiannya: ", p.Name+" has no part "+name+". Its parts: ") + strings.Join(names, ", ") + ".")
	return project.Part{}, &r
}

// accessRepo is the git repository a call is about.
func (s *Server) accessRepo(x *accessCall) (gitsvc.Repo, project.Project, *voiceToolResult) {
	p, bad := s.accessNeedProject(x)
	if bad != nil {
		return gitsvc.Repo{}, p, bad
	}
	pt, bad := s.accessPart(p, x.a.Part)
	if bad != nil {
		return gitsvc.Repo{}, p, bad
	}
	rp, ok := s.gitRepoIn(p.ID, pt.ID)
	if !ok {
		r := voiceFail(tr(s.voiceLang(), "Bagian itu tidak punya folder git.", "That part has no git folder."))
		return gitsvc.Repo{}, p, &r
	}
	return rp, p, nil
}

// voiceRun runs a voice tool with the call's arguments, the project resolved first.
func voiceRun(name string) func(s *Server, ctx context.Context, x *accessCall) voiceToolResult {
	return func(s *Server, ctx context.Context, x *accessCall) voiceToolResult {
		p, bad := s.accessProject(x)
		if bad != nil {
			return *bad
		}
		va := voiceArgs{ProjectID: p.ID, Agent: x.a.Agent, Text: x.a.Text, Answer: x.a.Answer, Query: x.a.Query}
		return voiceTools[name].run(s, ctx, x.v, va)
	}
}

// voiceAsk is a voice tool's question for a held call.
func voiceAsk(name string) func(s *Server, lang string, a accessArgs) string {
	return func(s *Server, lang string, a accessArgs) string {
		return voiceTools[name].ask(s, lang, voiceArgs{Agent: a.Agent, Text: a.Text, Answer: a.Answer})
	}
}

// ---- reading ----------------------------------------------------------------------------------

func (s *Server) accessListProjects(_ context.Context, x *accessCall) voiceToolResult {
	lang := s.voiceLang()
	type partView struct {
		ID      string `json:"id"`
		Name    string `json:"name"`
		Machine string `json:"machine"`
		Path    string `json:"path"`
	}
	type projView struct {
		ID     string     `json:"id"`
		Name   string     `json:"name"`
		Parts  []partView `json:"parts"`
		Agents int        `json:"agents"`
	}
	running := map[string]int{}
	for _, in := range s.voiceAgentsOf(x.v) {
		running[in.ProjectID]++
	}
	pid, _, _ := x.v.Context()
	out := []projView{}
	var names []string
	for _, p := range s.projects.List() {
		if p.Archived() || !x.v.seen(p.ID) {
			continue
		}
		pv := projView{ID: p.ID, Name: p.Name, Parts: []partView{}, Agents: running[p.ID]}
		for _, pt := range p.Parts {
			m := pt.MachineID
			if info, ok := s.machines.Info(pt.MachineID); ok {
				m = info.Name
			}
			pv.Parts = append(pv.Parts, partView{ID: pt.ID, Name: pt.Name, Machine: m, Path: pt.Path})
		}
		out = append(out, pv)
		names = append(names, p.Name)
	}
	say := tr(lang, "Tidak ada proyek.", "There are no projects.")
	if len(out) > 0 {
		shown := names
		if len(shown) > 8 {
			shown = shown[:8]
		}
		say = tr(lang, fmt.Sprintf("Ada %d proyek: ", len(out)), fmt.Sprintf("%d projects: ", len(out))) + strings.Join(shown, ", ") + "."
	}
	return voiceToolResult{OK: true, Say: say, Data: map[string]any{"projects": out, "using": pid}}
}

func (s *Server) accessUseProject(_ context.Context, x *accessCall) voiceToolResult {
	lang := s.voiceLang()
	if x.a.Project == "" {
		x.v.SetContext("", "", "")
		return voiceToolResult{OK: true, Say: tr(lang, "Tidak memakai proyek tertentu lagi.", "No project in use now.")}
	}
	p, bad := s.accessProject(x)
	if bad != nil {
		return *bad
	}
	x.v.SetContext(p.ID, "", "")
	return voiceToolResult{OK: true, Say: tr(lang, "Sekarang memakai proyek "+p.Name+".", "Now using the project "+p.Name+"."),
		Data: map[string]any{"projectId": p.ID, "name": p.Name}}
}

func (s *Server) accessSearchMemory(ctx context.Context, x *accessCall) voiceToolResult {
	p, bad := s.accessProject(x)
	if bad != nil {
		return *bad
	}
	return s.voiceSearchMemory(ctx, x.v, voiceArgs{ProjectID: p.ID, Query: x.a.Query})
}

func (s *Server) accessGitStatus(ctx context.Context, x *accessCall) voiceToolResult {
	lang := s.voiceLang()
	rp, p, bad := s.accessRepo(x)
	if bad != nil {
		return *bad
	}
	st, err := s.gitPrev.git.Status(ctx, rp)
	if err != nil {
		return voiceFail(err.Error())
	}
	if !st.IsRepo {
		return voiceToolResult{OK: true, Say: tr(lang, p.Name+" bukan repositori git.", p.Name+" is not a git repository."), Data: map[string]any{"isRepo": false}}
	}
	type fileView struct {
		Path   string `json:"path"`
		Status string `json:"status"`
	}
	files := []fileView{}
	for i, f := range st.Files {
		if i == 50 {
			break
		}
		files = append(files, fileView{Path: f.Path, Status: f.Status})
	}
	say := tr(lang, "Branch "+st.Branch+": ", "Branch "+st.Branch+": ")
	if st.Changed == 0 {
		say += tr(lang, "tidak ada perubahan", "no changes")
	} else {
		say += tr(lang, fmt.Sprintf("%d file berubah", st.Changed), fmt.Sprintf("%d files changed", st.Changed))
	}
	if st.Ahead > 0 {
		say += tr(lang, fmt.Sprintf(", %d commit belum di-push", st.Ahead), fmt.Sprintf(", %d commits not pushed", st.Ahead))
	}
	if st.Behind > 0 {
		say += tr(lang, fmt.Sprintf(", %d commit di belakang", st.Behind), fmt.Sprintf(", %d commits behind", st.Behind))
	}
	if st.Operation != "" {
		say += tr(lang, ", sedang "+st.Operation, ", a "+st.Operation+" is under way")
	}
	if st.Conflicts > 0 {
		say += tr(lang, fmt.Sprintf(", %d konflik", st.Conflicts), fmt.Sprintf(", %d conflicts", st.Conflicts))
	}
	return voiceToolResult{OK: true, Say: say + ".", Data: map[string]any{"branch": st.Branch, "upstream": st.Upstream, "ahead": st.Ahead,
		"behind": st.Behind, "changed": st.Changed, "operation": st.Operation, "conflicts": st.Conflicts, "files": files}}
}

func (s *Server) accessGitLog(ctx context.Context, x *accessCall) voiceToolResult {
	lang := s.voiceLang()
	rp, _, bad := s.accessRepo(x)
	if bad != nil {
		return *bad
	}
	limit := x.a.Limit
	if limit <= 0 {
		limit = 10
	}
	limit = min(limit, 20)
	items, err := s.gitPrev.git.Log(ctx, rp, limit)
	if err != nil {
		return voiceFail(err.Error())
	}
	type commitView struct {
		Short   string    `json:"short"`
		Subject string    `json:"subject"`
		Author  string    `json:"author"`
		At      time.Time `json:"at"`
		Pushed  bool      `json:"pushed"`
	}
	out := []commitView{}
	var subjects []string
	for _, c := range items {
		out = append(out, commitView{Short: c.Short, Subject: c.Subject, Author: c.Author, At: c.At, Pushed: c.Pushed})
		if len(subjects) < 3 {
			subjects = append(subjects, c.Subject)
		}
	}
	say := tr(lang, "Belum ada commit.", "No commits yet.")
	if len(out) > 0 {
		say = tr(lang, "Commit terakhir: ", "Last commits: ") + strings.Join(subjects, "; ") + "."
	}
	return voiceToolResult{OK: true, Say: say, Data: map[string]any{"commits": out}}
}

// accessMissionsOf are the missions a connection sees, those that run first.
func (s *Server) accessMissionsOf(x *accessCall, pid string) []orch.MissionRun {
	if s.orch == nil {
		return nil
	}
	return s.orch.Missions.List(func(m orch.MissionRun) bool {
		return x.v.seen(m.ProjectID) && (pid == "" || m.ProjectID == pid)
	})
}

func (s *Server) accessMissions(_ context.Context, x *accessCall) voiceToolResult {
	lang := s.voiceLang()
	p, bad := s.accessProject(x)
	if bad != nil {
		return *bad
	}
	type missionView struct {
		ID      string `json:"id"`
		Project string `json:"project"`
		Goal    string `json:"goal"`
		State   string `json:"state"`
		Waiting string `json:"waiting,omitempty"`
		Tasks   int    `json:"tasks"`
		Done    int    `json:"done"`
	}
	out := []missionView{}
	var parts []string
	for _, m := range s.accessMissionsOf(x, p.ID) {
		if m.Ended() {
			continue
		}
		mv := missionView{ID: m.ID, Project: s.projectName(m.ProjectID), Goal: m.Goal, State: m.State, Waiting: m.Waiting, Tasks: len(m.Tasks)}
		for _, t := range m.Tasks {
			if t.State == "done" {
				mv.Done++
			}
		}
		out = append(out, mv)
		if len(parts) < 3 {
			parts = append(parts, fmt.Sprintf("%s (%s, %d/%d)", clipRunes(m.Goal, 80), m.State, mv.Done, mv.Tasks))
		}
	}
	say := tr(lang, "Tidak ada misi yang berjalan.", "No mission is running.")
	if len(out) > 0 {
		say = tr(lang, fmt.Sprintf("%d misi berjalan: ", len(out)), fmt.Sprintf("%d missions running: ", len(out))) + strings.Join(parts, "; ") + "."
	}
	return voiceToolResult{OK: true, Say: say, Data: map[string]any{"missions": out}}
}

// ---- agents -----------------------------------------------------------------------------------

func (s *Server) accessStartAgent(_ context.Context, x *accessCall) voiceToolResult {
	lang := s.voiceLang()
	p, bad := s.accessNeedProject(x)
	if bad != nil {
		return *bad
	}
	if p.Archived() {
		return voiceFail(tr(lang, "Proyek itu diarsipkan.", "That project is archived."))
	}
	kind := cmpStr(strings.ToLower(x.a.Agent), "claude")
	a, ok := s.agents.Get(kind)
	if !ok || a.Kind != agent.KindAgent || a.Engine != "" {
		var ids []string
		for _, ag := range s.agents.All() {
			if ag.Kind == agent.KindAgent && ag.Engine == "" {
				ids = append(ids, ag.ID)
			}
		}
		return voiceFail(tr(lang, "Tidak ada agen "+kind+". Pilihannya: ", "There is no agent "+kind+". The choices: ") + strings.Join(ids, ", ") + ".")
	}
	pt, bad := s.accessPart(p, x.a.Part)
	if bad != nil {
		return *bad
	}
	wid := voiceWorkspace(x.v, p)
	if wid == "" {
		return voiceFail(tr(lang, "Proyek itu tidak punya papan.", "That project has no board."))
	}
	cr := session.CreateRequest{Agent: kind, WorkspaceID: wid, Handle: x.a.Handle, PartID: pt.ID}
	if err := s.placeSession(p, &cr); err != nil {
		return voiceFail(err.Error())
	}
	cr.ProjectID, cr.WorkspaceID = p.ID, wid
	in, err := s.sessions.Create(cr)
	if err != nil {
		return voiceFail(tr(lang, "Agen tidak bisa dimulai: ", "The agent did not start: ") + err.Error())
	}
	if _, err := s.boards.AddTerminal(wid, in.ID, nil); err != nil {
		_ = s.sessions.Delete(in.ID)
		return voiceFail(err.Error())
	}
	s.emitMachine(in.MachineID)
	say := tr(lang, voiceLabel(in)+" ("+a.Name+") sudah dimulai di "+p.Name+".", voiceLabel(in)+" ("+a.Name+") started in "+p.Name+".")
	if x.a.Prompt != "" && s.deliver != nil {
		if _, err := s.deliver.Submit(in.ID, delivery.Request{Text: x.a.Prompt, Source: "voice", DeadlineSec: 300}); err != nil {
			say += tr(lang, " Tugasnya tidak terkirim: ", " Its task was not sent: ") + err.Error()
		} else {
			say += tr(lang, " Tugasnya dikirim begitu ia siap.", " Its task goes to it once it is ready.")
		}
	}
	return voiceToolResult{OK: true, Say: say, Data: map[string]any{"sessionId": in.ID, "handle": in.Handle}}
}

func (s *Server) accessNewChat(_ context.Context, x *accessCall) voiceToolResult {
	lang := s.voiceLang()
	p, bad := s.accessNeedProject(x)
	if bad != nil {
		return *bad
	}
	if p.Archived() {
		return voiceFail(tr(lang, "Proyek itu diarsipkan.", "That project is archived."))
	}
	in, err := s.newNextCodeChat(x.v, p)
	if err != nil {
		return voiceFail(tr(lang, "Obrolan tidak bisa dibuka: ", "The chat did not open: ") + err.Error())
	}
	say := tr(lang, "Obrolan NextCode baru dibuka di "+p.Name+".", "A new NextCode chat is open in "+p.Name+".")
	if x.a.Prompt != "" {
		if err := s.sendWhenUp(in.ID, x.a.Prompt); err != nil {
			say += tr(lang, " Pesannya tidak terkirim: ", " The message was not sent: ") + err.Error()
		} else {
			say += tr(lang, " Pesannya sudah dikirim.", " The message is sent.")
		}
	}
	return voiceToolResult{OK: true, Say: say, Data: map[string]any{"sessionId": in.ID}}
}

// sendWhenUp sends a NextCode chat its first message once its CLI is up.
func (s *Server) sendWhenUp(id, text string) error {
	deadline := time.Now().Add(accessChatUp)
	for {
		sess, ok := s.sessions.Get(id)
		if !ok {
			return session.ErrNotFound
		}
		if sess.Chat() != nil {
			return sess.SendChat(text)
		}
		if time.Now().After(deadline) {
			return fmt.Errorf("the chat did not start within %s", accessChatUp)
		}
		time.Sleep(200 * time.Millisecond)
	}
}

func (s *Server) accessCloseAgent(_ context.Context, x *accessCall) voiceToolResult {
	lang := s.voiceLang()
	in, bad := s.voiceResolve(x.v, x.a.Agent, nil)
	if bad != nil {
		return *bad
	}
	if _, err := s.sessions.Kill(in.ID); err != nil {
		return voiceFail(err.Error())
	}
	return voiceToolResult{OK: true, Say: tr(lang, voiceLabel(in)+" sudah ditutup.", voiceLabel(in)+" is closed."), Data: map[string]any{"sessionId": in.ID}}
}

func (s *Server) accessMissionAction(_ context.Context, x *accessCall) voiceToolResult {
	lang := s.voiceLang()
	if s.orch == nil {
		return voiceFail(tr(lang, "Misi tidak tersedia.", "Missions are not available."))
	}
	var found []orch.MissionRun
	needle := orch.Norm(x.a.Mission)
	for _, m := range s.accessMissionsOf(x, "") {
		if m.Ended() {
			continue
		}
		if m.ID == x.a.Mission {
			found = []orch.MissionRun{m}
			break
		}
		if len(needle) >= 3 && strings.Contains(orch.Norm(m.Goal), needle) {
			found = append(found, m)
		}
	}
	switch {
	case len(found) == 0:
		return voiceFail(tr(lang, "Tidak ada misi berjalan yang cocok.", "No running mission fits."))
	case len(found) > 1:
		var goals []string
		for _, m := range found {
			goals = append(goals, clipRunes(m.Goal, 60))
		}
		return voiceFail(tr(lang, "Ada beberapa misi yang cocok: ", "Several missions fit: ") + strings.Join(goals, "; ") + tr(lang, ". Yang mana?", ". Which one?"))
	}
	var err error
	switch x.a.Action {
	case "pause":
		_, err = s.orch.PauseMission(found[0].ID)
	case "resume":
		_, err = s.orch.ResumeMission(found[0].ID)
	case "stop":
		_, err = s.orch.StopMission(found[0].ID)
	default:
		return voiceFail("action must be pause, resume or stop")
	}
	if err != nil {
		return voiceFail(err.Error())
	}
	done := map[string][2]string{"pause": {"dijeda", "paused"}, "resume": {"dilanjutkan", "resumed"}, "stop": {"dihentikan", "stopped"}}[x.a.Action]
	return voiceToolResult{OK: true, Say: tr(lang, "Misi "+clipRunes(found[0].Goal, 60)+" "+done[0]+".", "The mission "+clipRunes(found[0].Goal, 60)+" is "+done[1]+"."),
		Data: map[string]any{"missionId": found[0].ID}}
}

// ---- git --------------------------------------------------------------------------------------

func (s *Server) accessGitCommit(ctx context.Context, x *accessCall) voiceToolResult {
	lang := s.voiceLang()
	if x.a.Message == "" {
		return voiceFail(tr(lang, "Pesan commit-nya apa?", "What is the commit message?"))
	}
	rp, _, bad := s.accessRepo(x)
	if bad != nil {
		return *bad
	}
	res, err := s.gitPrev.git.Commit(ctx, rp, gitsvc.CommitRequest{Message: x.a.Message, Paths: x.a.Paths, All: len(x.a.Paths) == 0})
	if err != nil {
		return voiceFail(tr(lang, "Commit gagal: ", "The commit failed: ") + err.Error())
	}
	if rp.Part != "" {
		go s.review.Committed(rp.ProjectID+"~"+rp.Part, rp.Sub, res.Commit.Hash)
	}
	return voiceToolResult{OK: true, Say: tr(lang, "Sudah di-commit: "+res.Commit.Subject+".", "Committed: "+res.Commit.Subject+"."),
		Data: map[string]any{"commit": res.Commit.Short, "subject": res.Commit.Subject}}
}

// accessWaitJob waits for a git job to end.
func accessWaitJob(ctx context.Context, start func(onFinish func(jobs.Job)) (jobs.Job, error)) (jobs.Job, bool, error) {
	done := make(chan jobs.Job, 1)
	j, err := start(func(j jobs.Job) {
		select {
		case done <- j:
		default:
		}
	})
	if err != nil {
		return j, false, err
	}
	select {
	case j = <-done:
		return j, true, nil
	case <-time.After(accessGitWait):
	case <-ctx.Done():
	}
	return j, false, nil
}

func (s *Server) accessGitJob(ctx context.Context, x *accessCall, what string, start func(rp gitsvc.Repo, onFinish func(jobs.Job)) (jobs.Job, error)) voiceToolResult {
	lang := s.voiceLang()
	rp, _, bad := s.accessRepo(x)
	if bad != nil {
		return *bad
	}
	j, ended, err := accessWaitJob(ctx, func(f func(jobs.Job)) (jobs.Job, error) { return start(rp, f) })
	if err != nil {
		return voiceFail(tr(lang, what+" gagal: ", what+" failed: ") + err.Error())
	}
	if !ended {
		return voiceToolResult{OK: true, Say: tr(lang, what+" masih berjalan.", what+" is still running."), Data: map[string]any{"jobId": j.ID, "state": j.State}}
	}
	if j.State != jobs.StateDone {
		msg := cmpStr(j.Error, j.State)
		return voiceToolResult{OK: false, Error: msg, Say: tr(lang, what+" gagal: ", what+" failed: ") + clipRunes(msg, 300), Data: map[string]any{"jobId": j.ID, "code": j.Code}}
	}
	return voiceToolResult{OK: true, Say: tr(lang, what+" selesai.", what+" is done."), Data: map[string]any{"jobId": j.ID, "result": j.Result}}
}

func (s *Server) accessGitPull(ctx context.Context, x *accessCall) voiceToolResult {
	return s.accessGitJob(ctx, x, "Pull", func(rp gitsvc.Repo, f func(jobs.Job)) (jobs.Job, error) {
		return s.gitPrev.git.PullWith(rp, x.a.Mode, f)
	})
}

func (s *Server) accessGitPush(ctx context.Context, x *accessCall) voiceToolResult {
	return s.accessGitJob(ctx, x, "Push", func(rp gitsvc.Repo, f func(jobs.Job)) (jobs.Job, error) {
		return s.gitPrev.git.Push(rp, false, f)
	})
}

// accessPushQuestion names the project.
func (s *Server) accessPushQuestion(lang string, a accessArgs) string {
	if a.Project != "" {
		return tr(lang, "Push "+a.Project+" ke remote?", "Push "+a.Project+" to its remote?")
	}
	return tr(lang, "Push ke remote?", "Push to the remote?")
}

func (s *Server) accessGitSwitch(ctx context.Context, x *accessCall) voiceToolResult {
	lang := s.voiceLang()
	if x.a.Branch == "" {
		return voiceFail(tr(lang, "Ke branch mana?", "Which branch?"))
	}
	rp, _, bad := s.accessRepo(x)
	if bad != nil {
		return *bad
	}
	st, err := s.gitPrev.git.Switch(ctx, rp, x.a.Branch)
	if err != nil {
		return voiceFail(tr(lang, "Tidak bisa pindah branch: ", "Cannot switch: ") + err.Error())
	}
	return voiceToolResult{OK: true, Say: tr(lang, "Sekarang di branch "+st.Branch+".", "Now on the branch "+st.Branch+"."), Data: map[string]any{"branch": st.Branch}}
}

// ---- commands ---------------------------------------------------------------------------------

func (s *Server) accessRunCommand(ctx context.Context, x *accessCall) voiceToolResult {
	lang := s.voiceLang()
	if x.a.Command == "" {
		return voiceFail(tr(lang, "Perintahnya apa?", "What is the command?"))
	}
	if agent.SudoInvoked(x.a.Command) {
		return voiceFail(tr(lang, "Perintah sebagai root tidak bisa lewat MCP.", "Commands as root cannot run over MCP."))
	}
	p, bad := s.accessNeedProject(x)
	if bad != nil {
		return *bad
	}
	pt, bad := s.accessPart(p, x.a.Part)
	if bad != nil {
		return *bad
	}
	if s.orch != nil {
		if b := agent.CommandBlocked(s.blockedIn(p.ID, pt.ID), x.a.Command); b != "" {
			return voiceFail(tr(lang, "Perintah itu diblokir di proyek ini ("+b+"). Jalankan sendiri di NextBoard.",
				"That command is blocked in this project ("+b+"). Run it yourself in NextBoard."))
		}
	}
	host, ok := s.machines.Host(pt.MachineID)
	if !ok {
		return voiceFail(tr(lang, "Mesin bagian itu tidak terdaftar lagi.", "That part's machine is no longer registered."))
	}
	timeout := accessCmdDef
	if x.a.TimeoutMs > 0 {
		timeout = min(time.Duration(x.a.TimeoutMs)*time.Millisecond, accessCmdMax)
	}
	start := time.Now()
	out, err := runRemoteBash(ctx, host, pt.Path, x.a.Command, timeout.Milliseconds())
	s.noteTool(host, "bash", time.Since(start), err)
	if err != nil {
		text := err.Error()
		return voiceToolResult{OK: false, Error: clipRunes(text, accessOutMax), Say: tr(lang, "Perintahnya gagal: ", "The command failed: ") + earText(lastLines(text, 3), 240),
			Data: map[string]any{"output": clipRunes(text, accessOutMax)}}
	}
	say := tr(lang, "Selesai.", "Done.")
	if t := strings.TrimSpace(out); t != "" {
		say += " " + earText(lastLines(t, 3), 240)
	}
	return voiceToolResult{OK: true, Say: say, Data: map[string]any{"output": clipOutputRunes(out)}}
}

func lastLines(s string, n int) string {
	lines := strings.Split(strings.TrimRight(s, "\n"), "\n")
	if len(lines) > n {
		lines = lines[len(lines)-n:]
	}
	return strings.Join(lines, "\n")
}

// clipOutputRunes keeps the end of a long output, where errors are.
func clipOutputRunes(s string) string {
	r := []rune(s)
	if len(r) <= accessOutMax {
		return s
	}
	return "[…]\n" + string(r[len(r)-accessOutMax:])
}

// ---- the last calls ---------------------------------------------------------------------------

// accessCallView is one call in Settings › MCP access.
type accessCallView struct {
	At           time.Time `json:"at"`
	ConnectionID string    `json:"connectionId"`
	Connection   string    `json:"connection"`
	Tool         string    `json:"tool"`
	Summary      string    `json:"summary"`
	Outcome      string    `json:"outcome"`
}

type accessCallLog struct {
	mu    sync.Mutex
	calls []accessCallView
	// publish tells the web a call came (set with the routes)
	publish func()
}

func (l *accessCallLog) add(c mcpaccess.Connection, tool, summary, outcome string) {
	l.mu.Lock()
	l.calls = append(l.calls, accessCallView{At: time.Now().UTC(), ConnectionID: c.ID, Connection: c.Name, Tool: tool,
		Summary: clipRunes(summary, 120), Outcome: outcome})
	if len(l.calls) > accessLogMax {
		l.calls = slices.Delete(l.calls, 0, len(l.calls)-accessLogMax)
	}
	pub := l.publish
	l.mu.Unlock()
	if pub != nil {
		pub()
	}
}

// list gives the calls, the newest first.
func (l *accessCallLog) list() []accessCallView {
	l.mu.Lock()
	defer l.mu.Unlock()
	out := make([]accessCallView, len(l.calls))
	for i, c := range l.calls {
		out[len(l.calls)-1-i] = c
	}
	return out
}
