package server

// The voice assistant's tools (docs/API-voice.md §5): one implementation, run for the realtime
// engine over REST (POST /api/voice/sessions/{id}/tools/{name}) and for the voice NextCode chat
// over the hub's MCP server (tool names mcp__nextboard__<name>). Results are short and meant to
// be heard: `say` is what the assistant tells the owner, `data` the details behind it.

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"regexp"
	"slices"
	"sort"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/azamrizki/nextboard/internal/agent"
	"github.com/azamrizki/nextboard/internal/agentstate"
	"github.com/azamrizki/nextboard/internal/auth"
	"github.com/azamrizki/nextboard/internal/delivery"
	"github.com/azamrizki/nextboard/internal/nextcode"
	"github.com/azamrizki/nextboard/internal/orch"
	"github.com/azamrizki/nextboard/internal/project"
	"github.com/azamrizki/nextboard/internal/session"
)

const (
	// voiceConfirmTTL: how long an action waits for the owner's "ya".
	voiceConfirmTTL = 2 * time.Minute
	// voiceActivityMax: what an agent is doing, in characters.
	voiceActivityMax = 120
	// voiceSayMax: a reply read to the owner, in characters.
	voiceSayMax = 600
)

// voiceClientAction is what the browser does for a tool (§5 ClientAction).
type voiceClientAction struct {
	Kind      string `json:"kind"` // navigate | nextcode | leaveNextcode | say
	URL       string `json:"url,omitempty"`
	SessionID string `json:"sessionId,omitempty"`
	Title     string `json:"title,omitempty"`
	Text      string `json:"text,omitempty"` // say: what the assistant says unasked
}

type voiceNeedsConfirm struct {
	ConfirmID string `json:"confirmId"`
	Question  string `json:"question"`
}

// voiceToolResult is §5's ToolResult.
type voiceToolResult struct {
	OK           bool               `json:"ok"`
	Say          string             `json:"say,omitempty"`
	Data         any                `json:"data,omitempty"`
	NeedsConfirm *voiceNeedsConfirm `json:"needsConfirm,omitempty"`
	Action       *voiceClientAction `json:"action,omitempty"`
	Error        string             `json:"error,omitempty"`
}

func voiceFail(msg string) voiceToolResult { return voiceToolResult{Error: msg, Say: msg} }

// voicePending is an action held for the owner's confirmation.
type voicePending struct {
	name  string
	args  json.RawMessage
	until time.Time
}

// voiceToolState is a session's tool state: who opened it, the confirmations held, and the
// actions the tools asked for during the running turn.
type voiceToolState struct {
	mu       sync.Mutex
	by       string // "admin" | device id: who gives the lead its orders
	confirms map[string]voicePending
	inTurn   bool
	actions  []voiceClientAction
	// turnMu: one turn of the voice chat at a time (h_voice_session.go)
	turnMu sync.Mutex
}

func (t *voiceToolState) setBy(by string) {
	t.mu.Lock()
	t.by = by
	t.mu.Unlock()
}

func (t *voiceToolState) who() string {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.by == "" {
		return "admin"
	}
	return t.by
}

// hold keeps an action for confirmation and returns its id.
func (t *voiceToolState) hold(name string, args json.RawMessage) string {
	id := auth.RandomID("vc_")
	now := time.Now()
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.confirms == nil {
		t.confirms = map[string]voicePending{}
	}
	for k, p := range t.confirms {
		if now.After(p.until) {
			delete(t.confirms, k)
		}
	}
	t.confirms[id] = voicePending{name: name, args: args, until: now.Add(voiceConfirmTTL)}
	return id
}

// take removes a held action; false when there is none (or it is too old).
func (t *voiceToolState) take(id string) (voicePending, bool) {
	t.mu.Lock()
	defer t.mu.Unlock()
	p, ok := t.confirms[id]
	delete(t.confirms, id)
	return p, ok && time.Now().Before(p.until)
}

func (t *voiceToolState) beginTurn() {
	t.mu.Lock()
	t.inTurn, t.actions = true, nil
	t.mu.Unlock()
}

func (t *voiceToolState) endTurn() []voiceClientAction {
	t.mu.Lock()
	defer t.mu.Unlock()
	out := t.actions
	t.inTurn, t.actions = false, nil
	if out == nil {
		out = []voiceClientAction{}
	}
	return out
}

func (t *voiceToolState) turning() bool {
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.inTurn
}

func (t *voiceToolState) queue(a voiceClientAction) {
	t.mu.Lock()
	if t.inTurn {
		t.actions = append(t.actions, a)
	}
	t.mu.Unlock()
}

// voiceTool is one tool of §5.
type voiceTool struct {
	desc   string
	params string // JSON Schema of its arguments
	perm   string // "" (read), "send", "open", "risky"
	run    func(s *Server, ctx context.Context, v *voiceSession, args voiceArgs) voiceToolResult
	// ask is the question a held action asks ("" = generic)
	ask func(s *Server, lang string, args voiceArgs) string
}

// voiceArgs are a tool call's arguments.
type voiceArgs struct {
	ProjectID string `json:"projectId"`
	Agent     string `json:"agent"`
	Text      string `json:"text"`
	Answer    string `json:"answer"`
	Query     string `json:"query"`
	What      string `json:"what"`
	Target    string `json:"target"`
	Chat      string `json:"chat"`
	ConfirmID string `json:"confirmId"`
	Yes       bool   `json:"yes"`
}

// voiceToolOrder is the order the tools are listed in.
var voiceToolOrder = []string{"overview", "needs_me", "agent_reply", "search_memory", "send_to_agent", "tell_lead",
	"answer_agent", "stop_agent", "open", "talk_to_nextcode", "confirm"}

var voiceTools map[string]voiceTool

func init() {
	const (
		pid   = `"projectId":{"type":"string","description":"A project id; leave it out for the project the owner is in (or all projects)."}`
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
	voiceTools = map[string]voiceTool{
		"overview": {desc: "What is going on: the projects, their agents (handle, kind, state, what they are doing) and the busy NextCode chats.",
			params: obj(pid), run: (*Server).voiceOverview},
		"needs_me": {desc: "The agents waiting for the owner, and what each one asks.",
			params: obj(""), run: (*Server).voiceNeedsMe},
		"agent_reply": {desc: "An agent's last answer, shortened to be read aloud.",
			params: obj(agArg, "agent"), run: (*Server).voiceAgentReply},
		"search_memory": {desc: "Searches the projects' memory (notes, decisions, how things are done) and returns the best passages.",
			params: obj(`"query":{"type":"string","description":"What to look for."},`+pid, "query"), run: (*Server).voiceSearchMemory},
		"send_to_agent": {desc: "Sends a message to an agent's console or a NextCode chat, as the owner would type it.",
			params: obj(agArg+`,"text":{"type":"string","description":"The message, in the owner's words."}`, "agent", "text"), perm: "send",
			run: (*Server).voiceSendToAgent, ask: func(s *Server, lang string, a voiceArgs) string {
				return tr(lang, fmt.Sprintf("Kirim ke %s: %s?", a.Agent, clipRunes(a.Text, 120)), fmt.Sprintf("Send to %s: %s?", a.Agent, clipRunes(a.Text, 120)))
			}},
		"tell_lead": {desc: "Gives an order to the project's lead agent, which plans it and directs the agents.",
			params: obj(`"text":{"type":"string","description":"The order, in the owner's words."},`+pid, "text"), perm: "send",
			run: (*Server).voiceTellLead, ask: func(s *Server, lang string, a voiceArgs) string {
				return tr(lang, "Sampaikan ke lead: "+clipRunes(a.Text, 120)+"?", "Tell the lead: "+clipRunes(a.Text, 120)+"?")
			}},
		"answer_agent": {desc: "Answers an agent that waits for the owner: a permission (yes or no) or a question (the owner's answer).",
			params: obj(agArg+`,"answer":{"type":"string","description":"The owner's answer: yes, no, or the chosen option in words."}`, "agent", "answer"), perm: "risky",
			run: (*Server).voiceAnswerAgent, ask: func(s *Server, lang string, a voiceArgs) string {
				return tr(lang, fmt.Sprintf("Jawab %s dengan: %s?", a.Agent, clipRunes(a.Answer, 80)), fmt.Sprintf("Answer %s with: %s?", a.Agent, clipRunes(a.Answer, 80)))
			}},
		"stop_agent": {desc: "Stops what an agent is doing now (its current turn).",
			params: obj(agArg, "agent"), perm: "risky",
			run: (*Server).voiceStopAgent, ask: func(s *Server, lang string, a voiceArgs) string {
				return tr(lang, "Hentikan "+a.Agent+"?", "Stop "+a.Agent+"?")
			}},
		"open": {desc: "Opens a page in the owner's browser: a board (optionally on an agent), the code view, the memory, NextCode, or settings.",
			params: obj(`"what":{"type":"string","enum":["board","code","memory","nextcode","settings"]},`+pid+
				`,"target":{"type":"string","description":"board: an agent to show; nextcode: a chat; settings: a pane (general, agents, nextcode, lead, profiles, providers, mcp, notifications, shortcuts, usage, studios, voice, connections, appearance, app)."}`, "what"),
			perm: "open", run: (*Server).voiceOpen, ask: func(s *Server, lang string, a voiceArgs) string {
				return tr(lang, "Buka "+a.What+"?", "Open "+a.What+"?")
			}},
		"talk_to_nextcode": {desc: "Hands the conversation to a NextCode chat: from now on the owner talks to that chat directly.",
			params: obj(`"chat":{"type":"string","description":"The chat's title or id; empty for the project's latest chat; \"new\" for a new chat."},` + pid),
			perm:   "open", run: (*Server).voiceTalkToNextCode, ask: func(s *Server, lang string, a voiceArgs) string {
				return tr(lang, "Pindah ke obrolan NextCode?", "Switch to the NextCode chat?")
			}},
		"confirm": {desc: "Runs (yes) or drops (no) an action that waited for the owner's confirmation.",
			params: obj(`"confirmId":{"type":"string"},"yes":{"type":"boolean"}`, "confirmId", "yes"), run: (*Server).voiceConfirm},
	}
}

// voiceToolSpecs are the tools of §5, as functions for a speech-to-speech model (realtime).
func (s *Server) voiceToolSpecs() []voiceToolSpec {
	out := make([]voiceToolSpec, 0, len(voiceToolOrder))
	for _, name := range voiceToolOrder {
		if name == "talk_to_nextcode" {
			continue // a speech-to-speech model has no turns to hand over: it relays with send_to_agent
		}
		t := voiceTools[name]
		out = append(out, voiceToolSpec{Name: name, Description: t.desc, Parameters: json.RawMessage(t.params)})
	}
	return out
}

// voiceMCPToolList is the same tools as MCP tools.
func voiceMCPToolList() []map[string]any {
	out := make([]map[string]any, 0, len(voiceToolOrder))
	for _, name := range voiceToolOrder {
		t := voiceTools[name]
		out = append(out, map[string]any{"name": name, "description": t.desc, "inputSchema": json.RawMessage(t.params)})
	}
	return out
}

// isVoiceTool reports whether name is one of the voice tools.
func isVoiceTool(name string) bool {
	_, ok := voiceTools[name]
	return ok
}

// voicePermitted says whether settings.voice lets a tool act without asking.
func (s *Server) voicePermitted(perm string) bool {
	vs := s.settings.View().Voice
	switch perm {
	case "send":
		return vs.AllowSend
	case "open":
		return vs.AllowOpen
	case "risky":
		return vs.AllowRisky
	}
	return true
}

func (s *Server) voiceLang() string {
	if s.settings.View().Voice.Language == "en" {
		return "en"
	}
	return "id"
}

// tr picks the owner's language.
func tr(lang, id, en string) string {
	if lang == "en" {
		return en
	}
	return id
}

// runVoiceTool runs one tool for a session; false when there is no such tool.
func (s *Server) runVoiceTool(ctx context.Context, v *voiceSession, name string, raw json.RawMessage) (voiceToolResult, bool) {
	t, ok := voiceTools[name]
	if !ok {
		return voiceToolResult{}, false
	}
	var a voiceArgs
	if len(raw) > 0 && string(raw) != "null" {
		if err := json.Unmarshal(raw, &a); err != nil {
			return voiceFail("the arguments are not valid: " + err.Error()), true
		}
	}
	a.trim()
	if !s.voicePermitted(t.perm) {
		lang := s.voiceLang()
		q := tr(lang, "Lanjutkan?", "Go ahead?")
		if t.ask != nil {
			q = t.ask(s, lang, a)
		}
		b, _ := json.Marshal(a)
		id := v.tools.hold(name, b)
		return voiceToolResult{OK: true, NeedsConfirm: &voiceNeedsConfirm{ConfirmID: id, Question: q},
			Say: q + tr(lang, " Ya atau batal?", " Yes or cancel?")}, true
	}
	return t.run(s, ctx, v, a), true
}

func (a *voiceArgs) trim() {
	for _, p := range []*string{&a.ProjectID, &a.Agent, &a.Text, &a.Answer, &a.Query, &a.What, &a.Target, &a.Chat, &a.ConfirmID} {
		*p = strings.TrimSpace(*p)
	}
}

// voiceConfirm runs or drops a held action.
func (s *Server) voiceConfirm(ctx context.Context, v *voiceSession, a voiceArgs) voiceToolResult {
	lang := s.voiceLang()
	p, ok := v.tools.take(a.ConfirmID)
	if !ok {
		return voiceFail(tr(lang, "Tidak ada yang menunggu konfirmasi, atau sudah kedaluwarsa.", "Nothing waits for a confirmation, or it expired."))
	}
	if !a.Yes {
		return voiceToolResult{OK: true, Say: tr(lang, "Baik, dibatalkan.", "Okay, cancelled.")}
	}
	var held voiceArgs
	_ = json.Unmarshal(p.args, &held)
	return voiceTools[p.name].run(s, ctx, v, held)
}

// ---- reading the hub --------------------------------------------------------------------

// voiceAgents are the agents the assistant talks about: agent consoles and NextCode chats that
// run, never its own chat or a profile's sign-in console.
func (s *Server) voiceAgents() []session.Info {
	var out []session.Info
	for _, in := range s.sessions.List() {
		if in.AgentKind != agent.KindAgent || in.Voice || in.SignIn || in.Status == session.StatusExited {
			continue
		}
		out = append(out, in)
	}
	return out
}

// voiceAgentsOf are the agents a session's tools see.
func (s *Server) voiceAgentsOf(v *voiceSession) []session.Info {
	return slices.DeleteFunc(s.voiceAgents(), func(in session.Info) bool { return !v.seen(in.ProjectID) })
}

func voiceLabel(in session.Info) string {
	if in.Handle != "" {
		return in.Handle
	}
	return in.Name
}

func (s *Server) voiceKind(in session.Info) string {
	if a, ok := s.agents.Get(in.Agent); ok {
		return a.Name
	}
	return in.Agent
}

func (s *Server) isNextCodeInfo(in session.Info) bool {
	a, ok := s.agents.Get(in.Agent)
	return ok && a.Engine != ""
}

func stateWords(lang, st string) string {
	switch st {
	case agentstate.Working:
		return tr(lang, "sedang bekerja", "working")
	case agentstate.NeedsYou:
		return tr(lang, "menunggu Anda", "waiting for you")
	case agentstate.Ready:
		return tr(lang, "siap", "ready")
	case agentstate.Starting:
		return tr(lang, "baru mulai", "starting")
	}
	return st
}

// voiceProject is the project a call is about: its argument, else where the owner is.
func voiceProject(v *voiceSession, arg string) string {
	if arg != "" {
		return arg
	}
	pid, _, _ := v.Context()
	return pid
}

func (s *Server) projectName(pid string) string {
	if p, ok := s.projects.Get(pid); ok {
		return p.Name
	}
	return ""
}

// voiceResolve finds the agent the owner named: in the session's project first, then
// everywhere. A name that fits several, or none closely, comes back as a question.
func (s *Server) voiceResolve(v *voiceSession, name string, keep func(session.Info) bool) (session.Info, *voiceToolResult) {
	lang := s.voiceLang()
	if name == "" {
		r := voiceFail(tr(lang, "Agen yang mana?", "Which agent?"))
		return session.Info{}, &r
	}
	all := s.voiceAgentsOf(v)
	if keep != nil {
		all = slices.DeleteFunc(all, func(in session.Info) bool { return !keep(in) })
	}
	pid := voiceProject(v, "")
	needle := orch.Norm(strings.TrimPrefix(name, "@"))
	levels := []func(session.Info) bool{
		func(in session.Info) bool { return in.ID == name },
		func(in session.Info) bool {
			return needle != "" && (orch.Norm(in.Handle) == needle || orch.Norm(in.Name) == needle)
		},
		func(in session.Info) bool {
			return needle != "" && (strings.HasPrefix(orch.Norm(in.Handle), needle) || strings.HasPrefix(orch.Norm(in.Name), needle))
		},
		func(in session.Info) bool {
			return len(needle) >= 3 && (strings.Contains(orch.Norm(in.Handle), needle) || strings.Contains(orch.Norm(in.Name), needle))
		},
	}
	for _, match := range levels {
		var here, anywhere []session.Info
		for _, in := range all {
			if match(in) {
				anywhere = append(anywhere, in)
				if pid != "" && in.ProjectID == pid {
					here = append(here, in)
				}
			}
		}
		found := anywhere
		if len(here) > 0 {
			found = here
		}
		switch {
		case len(found) == 1:
			return found[0], nil
		case len(found) > 1:
			r := voiceFail(tr(lang, "Ada beberapa yang cocok: ", "Several fit: ") + s.voiceNames(found) + tr(lang, ". Yang mana?", ". Which one?"))
			r.Data = map[string]any{"didYouMean": s.voiceChoices(found)}
			return session.Info{}, &r
		}
	}
	// what speech recognition may have heard wrong: names a letter or two away
	var near []session.Info
	for _, in := range all {
		h := orch.Norm(voiceLabel(in))
		if h != "" && orch.Distance(h, needle) <= max(1, len([]rune(needle))/4) {
			near = append(near, in)
		}
	}
	r := voiceFail(tr(lang, "Saya tidak menemukan agen bernama "+name+".", "I found no agent called "+name+"."))
	if len(near) > 0 {
		r.Say += tr(lang, " Maksud Anda ", " Did you mean ") + s.voiceNames(near) + "?"
		r.Data = map[string]any{"didYouMean": s.voiceChoices(near)}
	}
	return session.Info{}, &r
}

func (s *Server) voiceNames(list []session.Info) string {
	names := make([]string, 0, len(list))
	for i, in := range list {
		if i == 5 {
			break
		}
		n := voiceLabel(in)
		if pn := s.projectName(in.ProjectID); pn != "" {
			n += " (" + pn + ")"
		}
		names = append(names, n)
	}
	return strings.Join(names, ", ")
}

func (s *Server) voiceChoices(list []session.Info) []map[string]any {
	out := make([]map[string]any, 0, len(list))
	for _, in := range list {
		out = append(out, map[string]any{"id": in.ID, "name": voiceLabel(in), "project": s.projectName(in.ProjectID)})
	}
	return out
}

// voiceAgentView is an agent as the assistant reports it.
type voiceAgentView struct {
	ID       string `json:"id"`
	Handle   string `json:"handle,omitempty"`
	Title    string `json:"title,omitempty"`
	Kind     string `json:"kind"`
	State    string `json:"state"`
	Activity string `json:"activity,omitempty"`
	NextCode bool   `json:"nextcode,omitempty"`
}

func (s *Server) voiceAgentOf(in session.Info) voiceAgentView {
	return voiceAgentView{ID: in.ID, Handle: in.Handle, Title: in.Name, Kind: s.voiceKind(in), State: in.AgentState,
		Activity: clipRunes(in.Activity, voiceActivityMax), NextCode: s.isNextCodeInfo(in)}
}

func (s *Server) voiceOverview(_ context.Context, v *voiceSession, a voiceArgs) voiceToolResult {
	lang := s.voiceLang()
	pid := voiceProject(v, a.ProjectID)
	projects := slices.DeleteFunc(s.projects.List(), func(p project.Project) bool { return !v.seen(p.ID) })
	if pid != "" {
		p, ok := s.projects.Get(pid)
		if !ok || !v.seen(pid) {
			return voiceFail(tr(lang, "Proyek itu tidak ada.", "There is no such project."))
		}
		projects = []project.Project{p}
	}
	agents := s.voiceAgentsOf(v)
	type projView struct {
		ID     string           `json:"id"`
		Name   string           `json:"name"`
		Agents []voiceAgentView `json:"agents"`
	}
	var views []projView
	var busyChats []voiceAgentView
	working, waiting := 0, 0
	var sayParts []string
	for _, p := range projects {
		pv := projView{ID: p.ID, Name: p.Name, Agents: []voiceAgentView{}}
		for _, in := range agents {
			if in.ProjectID != p.ID {
				continue
			}
			av := s.voiceAgentOf(in)
			pv.Agents = append(pv.Agents, av)
			switch in.AgentState {
			case agentstate.Working:
				working++
				if av.NextCode {
					busyChats = append(busyChats, av)
				}
				if pid != "" && len(sayParts) < 4 {
					part := voiceLabel(in) + " " + stateWords(lang, in.AgentState)
					if av.Activity != "" {
						part += ": " + av.Activity
					}
					sayParts = append(sayParts, part)
				}
			case agentstate.NeedsYou:
				waiting++
				if pid != "" && len(sayParts) < 4 {
					sayParts = append(sayParts, voiceLabel(in)+" "+stateWords(lang, in.AgentState))
				}
			}
		}
		if pid == "" && len(pv.Agents) == 0 {
			continue
		}
		views = append(views, pv)
		if len(views) == 20 {
			break
		}
	}
	var say string
	if pid != "" {
		n := 0
		if len(views) > 0 {
			n = len(views[0].Agents)
		}
		say = tr(lang, fmt.Sprintf("Di %s ada %d agen", projects[0].Name, n), fmt.Sprintf("%s has %d agents", projects[0].Name, n))
		if working+waiting == 0 {
			say += tr(lang, ", tidak ada yang sedang bekerja.", ", none of them busy.")
		} else {
			say += ". " + strings.Join(sayParts, ". ") + "."
		}
	} else {
		say = tr(lang, fmt.Sprintf("%d proyek punya agen: %d sedang bekerja, %d menunggu Anda.", len(views), working, waiting),
			fmt.Sprintf("%d projects have agents: %d working, %d waiting for you.", len(views), working, waiting))
	}
	if views == nil {
		views = []projView{}
	}
	if busyChats == nil {
		busyChats = []voiceAgentView{}
	}
	return voiceToolResult{OK: true, Say: say, Data: map[string]any{"projects": views, "busyNextcode": busyChats}}
}

// voiceAsks is what an agent waiting for the owner asks.
func (s *Server) voiceAsks(in session.Info) string {
	if sess, ok := s.sessions.Get(in.ID); ok {
		if d := sess.Chat(); d != nil {
			if reqs := d.Pending(); len(reqs) > 0 {
				return requestWords(reqs[0])
			}
		}
	}
	return clipRunes(in.Activity, voiceActivityMax)
}

// requestWords says a NextCode request in a few words.
func requestWords(r nextcode.Request) string {
	if r.Kind == nextcode.ReqQuestion {
		var in struct {
			Questions []struct {
				Question string `json:"question"`
				Options  []struct {
					Label string `json:"label"`
				} `json:"options"`
			} `json:"questions"`
		}
		if json.Unmarshal(r.Input, &in) == nil && len(in.Questions) > 0 {
			q := in.Questions[0]
			var opts []string
			for _, o := range q.Options {
				opts = append(opts, o.Label)
			}
			text := q.Question
			if len(opts) > 0 {
				text += " (" + strings.Join(opts, ", ") + ")"
			}
			return clipRunes(text, 240)
		}
	}
	if r.Kind == nextcode.ReqPlan {
		return "approve its plan"
	}
	for _, t := range []string{r.Title, r.Description, r.DisplayName} {
		if t != "" {
			return clipRunes(t, voiceActivityMax)
		}
	}
	what := r.Tool
	var in struct {
		Command  string `json:"command"`
		FilePath string `json:"file_path"`
	}
	if json.Unmarshal(r.Input, &in) == nil {
		if in.Command != "" {
			what += ": " + in.Command
		} else if in.FilePath != "" {
			what += ": " + in.FilePath
		}
	}
	return clipRunes(what, voiceActivityMax)
}

func (s *Server) voiceNeedsMe(_ context.Context, v *voiceSession, _ voiceArgs) voiceToolResult {
	lang := s.voiceLang()
	type wait struct {
		ID      string `json:"id"`
		Name    string `json:"name"`
		Project string `json:"project,omitempty"`
		Asks    string `json:"asks,omitempty"`
		Since   any    `json:"since,omitempty"`
	}
	list := []wait{}
	var parts []string
	waiting := slices.DeleteFunc(s.voiceAgentsOf(v), func(in session.Info) bool { return in.AgentState != agentstate.NeedsYou })
	sort.SliceStable(waiting, func(i, j int) bool {
		a, b := waiting[i].NeedsYouSince, waiting[j].NeedsYouSince
		return a != nil && (b == nil || a.Before(*b))
	})
	for _, in := range waiting {
		w := wait{ID: in.ID, Name: voiceLabel(in), Project: s.projectName(in.ProjectID), Asks: s.voiceAsks(in), Since: in.NeedsYouSince}
		list = append(list, w)
		if len(parts) < 3 {
			p := w.Name
			if w.Project != "" {
				p += tr(lang, " di ", " in ") + w.Project
			}
			if w.Asks != "" {
				p += tr(lang, " bertanya: ", " asks: ") + w.Asks
			}
			parts = append(parts, p)
		}
	}
	say := tr(lang, "Tidak ada yang menunggu Anda.", "Nobody is waiting for you.")
	if len(list) > 0 {
		say = tr(lang, fmt.Sprintf("%d agen menunggu Anda. ", len(list)), fmt.Sprintf("%d agents are waiting for you. ", len(list))) + strings.Join(parts, ". ") + "."
	}
	return voiceToolResult{OK: true, Say: say, Data: map[string]any{"waiting": list}}
}

// lastChatText is the last reply text of a NextCode chat's own conversation.
func lastChatText(d *nextcode.Driver) string {
	items, _ := d.Items("", 300)
	for i := len(items) - 1; i >= 0; i-- {
		if it := items[i]; it.Parent == "" && it.Kind == nextcode.KindText && strings.TrimSpace(it.Text) != "" {
			return it.Text
		}
	}
	return ""
}

func (s *Server) voiceAgentReply(_ context.Context, v *voiceSession, a voiceArgs) voiceToolResult {
	lang := s.voiceLang()
	in, bad := s.voiceResolve(v, a.Agent, nil)
	if bad != nil {
		return *bad
	}
	sess, ok := s.sessions.Get(in.ID)
	if !ok {
		return voiceFail(tr(lang, "Agen itu sudah tidak ada.", "That agent is gone."))
	}
	text := ""
	if d := sess.Chat(); d != nil {
		text = lastChatText(d)
	} else if rep, ok := sess.Reply(); ok {
		text = rep.Text
	}
	if strings.TrimSpace(text) == "" {
		return voiceToolResult{OK: true, Say: tr(lang, voiceLabel(in)+" belum memberi jawaban.", voiceLabel(in)+" has not answered yet.")}
	}
	short := earText(text, voiceSayMax)
	return voiceToolResult{OK: true, Say: short, Data: map[string]any{"agent": voiceLabel(in), "text": clipRunes(text, 4000)}}
}

func (s *Server) voiceSearchMemory(_ context.Context, v *voiceSession, a voiceArgs) voiceToolResult {
	lang := s.voiceLang()
	if a.Query == "" {
		return voiceFail(tr(lang, "Cari apa?", "Look for what?"))
	}
	if s.orch == nil {
		return voiceFail(tr(lang, "Memori tidak tersedia.", "The memory is not available."))
	}
	pid := voiceProject(v, a.ProjectID)
	var hits []orch.MemoryHit
	switch {
	case pid != "":
		if !v.seen(pid) {
			return voiceFail(tr(lang, "Proyek itu tidak ada.", "There is no such project."))
		}
		hits = s.orch.SearchMemory(pid, a.Query, 3, 1200)
	case v != nil && v.sees != nil:
		// a session that sees some projects only searches each of them, never everything
		for _, p := range s.projects.List() {
			if v.seen(p.ID) {
				hits = append(hits, s.orch.SearchMemory(p.ID, a.Query, 3, 1200)...)
			}
		}
		sort.SliceStable(hits, func(i, j int) bool { return hits[i].Score > hits[j].Score })
		hits = hits[:min(len(hits), 3)]
	default:
		hits = s.orch.SearchAllMemory(a.Query, 3, 1200)
	}
	if len(hits) == 0 {
		return voiceToolResult{OK: true, Say: tr(lang, "Tidak ada di memori.", "Nothing in the memory."), Data: map[string]any{"hits": []any{}}}
	}
	type hit struct {
		Title   string `json:"title"`
		Project string `json:"project,omitempty"`
		Text    string `json:"text"`
	}
	out := make([]hit, 0, len(hits))
	for _, h := range hits {
		title := h.Title
		if h.Section != "" {
			title += " › " + h.Section
		}
		out = append(out, hit{Title: title, Project: h.Project, Text: clipRunes(h.Text, 800)})
	}
	say := tr(lang, "Di catatan "+out[0].Title+": ", "In the note "+out[0].Title+": ") + earText(hits[0].Text, 300)
	return voiceToolResult{OK: true, Say: say, Data: map[string]any{"hits": out}}
}

// ---- acting -----------------------------------------------------------------------------

func (s *Server) voiceSendToAgent(_ context.Context, v *voiceSession, a voiceArgs) voiceToolResult {
	lang := s.voiceLang()
	if a.Text == "" {
		return voiceFail(tr(lang, "Pesannya apa?", "What is the message?"))
	}
	in, bad := s.voiceResolve(v, a.Agent, nil)
	if bad != nil {
		return *bad
	}
	sess, ok := s.sessions.Get(in.ID)
	if !ok {
		return voiceFail(tr(lang, "Agen itu sudah tidak ada.", "That agent is gone."))
	}
	if sess.IsNextCode() {
		if err := sess.SendChat(a.Text); err != nil {
			return voiceFail(tr(lang, "Tidak terkirim: ", "Not sent: ") + err.Error())
		}
	} else {
		if s.deliver == nil {
			return voiceFail(tr(lang, "Pengiriman tidak tersedia.", "Delivery is not available."))
		}
		if _, err := s.deliver.Submit(in.ID, delivery.Request{Text: a.Text, Source: "voice"}); err != nil {
			return voiceFail(tr(lang, "Tidak terkirim: ", "Not sent: ") + err.Error())
		}
	}
	return voiceToolResult{OK: true, Say: tr(lang, "Terkirim ke "+voiceLabel(in)+".", "Sent to "+voiceLabel(in)+"."), Data: map[string]any{"sessionId": in.ID}}
}

// voiceWorkspace is the board a project action happens on: where the owner is, else its first.
func voiceWorkspace(v *voiceSession, p project.Project) string {
	_, wid, _ := v.Context()
	for _, w := range p.Workspaces {
		if w.ID == wid {
			return wid
		}
	}
	if len(p.Workspaces) > 0 {
		return p.Workspaces[0].ID
	}
	return ""
}

func (s *Server) voiceTellLead(_ context.Context, v *voiceSession, a voiceArgs) voiceToolResult {
	lang := s.voiceLang()
	if a.Text == "" {
		return voiceFail(tr(lang, "Perintahnya apa?", "What is the order?"))
	}
	pid := voiceProject(v, a.ProjectID)
	if pid == "" {
		return voiceFail(tr(lang, "Untuk proyek yang mana?", "For which project?"))
	}
	p, ok := s.projects.Get(pid)
	if !ok {
		return voiceFail(tr(lang, "Proyek itu tidak ada.", "There is no such project."))
	}
	if p.Archived() {
		return voiceFail(tr(lang, "Proyek itu diarsipkan.", "That project is archived."))
	}
	if s.orch == nil {
		return voiceFail(tr(lang, "Lead tidak tersedia.", "The lead is not available."))
	}
	res, err := s.orch.Command(orch.CommandRequest{Text: a.Text, Source: "voice", WorkspaceID: voiceWorkspace(v, p), ProjectID: p.ID, By: v.tools.who()})
	if err != nil {
		return voiceFail(tr(lang, "Lead tidak menerima perintahnya: ", "The lead did not take the order: ") + err.Error())
	}
	say := tr(lang, "Sudah saya sampaikan ke lead "+p.Name+".", "I told the lead of "+p.Name+".")
	for i := len(res.Messages) - 1; i >= 0; i-- {
		if m := res.Messages[i]; m.Role != "user" && strings.TrimSpace(m.Text) != "" {
			say += " " + earText(m.Text, 240)
			break
		}
	}
	return voiceToolResult{OK: true, Say: say, Data: map[string]any{"commandId": res.CommandID, "threadId": res.ThreadID, "handledBy": res.HandledBy}}
}

var (
	voiceYesRe = regexp.MustCompile(`(?i)^(ya|iya|yes|yep|boleh|lanjut|lanjutkan|setuju|ok|oke|okay|izinkan|allow|approve|go ahead|sure)\b`)
	voiceNoRe  = regexp.MustCompile(`(?i)^(tidak|nggak|enggak|gak|jangan|tolak|batal|no|nope|deny|stop|cancel)\b`)
)

func (s *Server) voiceAnswerAgent(_ context.Context, v *voiceSession, a voiceArgs) voiceToolResult {
	lang := s.voiceLang()
	if a.Answer == "" {
		return voiceFail(tr(lang, "Jawabannya apa?", "What is the answer?"))
	}
	in, bad := s.voiceResolve(v, a.Agent, nil)
	if bad != nil {
		return *bad
	}
	sess, ok := s.sessions.Get(in.ID)
	if !ok {
		return voiceFail(tr(lang, "Agen itu sudah tidak ada.", "That agent is gone."))
	}
	yes, no := voiceYesRe.MatchString(a.Answer), voiceNoRe.MatchString(a.Answer)
	done := voiceToolResult{OK: true, Say: tr(lang, "Sudah saya jawab ke "+voiceLabel(in)+".", "I answered "+voiceLabel(in)+".")}
	if d := sess.Chat(); d != nil {
		reqs := d.Pending()
		if len(reqs) == 0 {
			return voiceFail(tr(lang, voiceLabel(in)+" tidak sedang menunggu jawaban.", voiceLabel(in)+" is not waiting for an answer."))
		}
		r := reqs[0]
		var ans nextcode.Answer
		switch {
		case no:
			ans = nextcode.Answer{Decision: nextcode.Deny, Message: "The owner said no."}
		case r.Kind == nextcode.ReqQuestion:
			ans = nextcode.Answer{Decision: nextcode.Allow, Answers: questionAnswers(r, a.Answer)}
		case yes:
			ans = nextcode.Answer{Decision: nextcode.Allow}
		default:
			return voiceFail(tr(lang, "Ini izin: jawab ya atau tidak.", "This is a permission: answer yes or no."))
		}
		if err := d.Answer(r.ID, ans); err != nil {
			return voiceFail(tr(lang, "Jawabannya tidak sampai: ", "The answer did not get through: ") + err.Error())
		}
		return done
	}
	if in.AgentState != agentstate.NeedsYou {
		return voiceFail(tr(lang, voiceLabel(in)+" tidak sedang menunggu jawaban.", voiceLabel(in)+" is not waiting for an answer."))
	}
	// a terminal agent's prompt: Return takes the option it offers first (yes), Esc says no
	var key []byte
	switch {
	case no:
		key = []byte{0x1b}
	case yes:
		key = []byte("\r")
	default:
		return voiceFail(tr(lang, "Untuk agen ini saya hanya bisa menjawab ya atau tidak. Buka papannya untuk jawaban lain.",
			"For this agent I can only answer yes or no. Open its board for anything else."))
	}
	if err := sess.Input(key); err != nil {
		return voiceFail(tr(lang, "Jawabannya tidak sampai: ", "The answer did not get through: ") + err.Error())
	}
	return done
}

// questionAnswers is the owner's spoken answer to a NextCode question: the option it names,
// else the owner's own words, for each question asked.
func questionAnswers(r nextcode.Request, answer string) map[string][]string {
	var in struct {
		Questions []struct {
			Question string `json:"question"`
			Options  []struct {
				Label string `json:"label"`
			} `json:"options"`
		} `json:"questions"`
	}
	_ = json.Unmarshal(r.Input, &in)
	out := map[string][]string{}
	needle := orch.Norm(answer)
	for _, q := range in.Questions {
		pick := answer
		for _, o := range q.Options {
			if l := orch.Norm(o.Label); l != "" && (l == needle || strings.Contains(needle, l)) {
				pick = o.Label
				break
			}
		}
		out[q.Question] = []string{pick}
	}
	return out
}

func (s *Server) voiceStopAgent(_ context.Context, v *voiceSession, a voiceArgs) voiceToolResult {
	lang := s.voiceLang()
	in, bad := s.voiceResolve(v, a.Agent, nil)
	if bad != nil {
		return *bad
	}
	sess, ok := s.sessions.Get(in.ID)
	if !ok {
		return voiceFail(tr(lang, "Agen itu sudah tidak ada.", "That agent is gone."))
	}
	idle := voiceToolResult{OK: true, Say: tr(lang, voiceLabel(in)+" tidak sedang bekerja.", voiceLabel(in)+" is not working.")}
	if d := sess.Chat(); d != nil {
		if err := d.Interrupt(); err != nil {
			if errors.Is(err, nextcode.ErrNotWorking) {
				return idle
			}
			return voiceFail(err.Error())
		}
	} else {
		if in.AgentState != agentstate.Working && in.AgentState != agentstate.NeedsYou {
			return idle
		}
		if err := sess.Input([]byte{0x1b}); err != nil { // Esc stops a terminal agent's turn
			return voiceFail(err.Error())
		}
	}
	return voiceToolResult{OK: true, Say: tr(lang, voiceLabel(in)+" sudah saya hentikan.", "I stopped "+voiceLabel(in)+".")}
}

// voiceSettingsPanes are the panes of Settings (web/src/pages/Settings.tsx).
var voiceSettingsPanes = []string{"general", "agents", "nextcode", "lead", "profiles", "providers", "mcp", "notifications",
	"shortcuts", "usage", "studios", "voice", "connections", "appearance", "app"}

// The web app's routes (web/src/lib/router.tsx).
func boardURL(pid, wid string) string {
	u := "/p/" + url.PathEscape(pid)
	if wid != "" {
		u += "/w/" + url.PathEscape(wid)
	}
	return u
}

func codeURL(pid string) string { return "/p/" + url.PathEscape(pid) + "/code" }

func memoryURL(pid string) string {
	if pid == "" {
		return "/memory"
	}
	return "/memory/" + url.PathEscape(pid)
}

// focusURL is the board of a console, centred on it (?focus=, web/src/board/focus.ts).
func focusURL(in session.Info) string {
	return boardURL(in.ProjectID, in.WorkspaceID) + "?focus=" + url.QueryEscape(in.ID)
}

func (s *Server) voiceOpen(_ context.Context, v *voiceSession, a voiceArgs) voiceToolResult {
	lang := s.voiceLang()
	pid := voiceProject(v, a.ProjectID)
	var p project.Project
	if pid != "" {
		var ok bool
		if p, ok = s.projects.Get(pid); !ok {
			return voiceFail(tr(lang, "Proyek itu tidak ada.", "There is no such project."))
		}
	}
	needProject := func() *voiceToolResult {
		if pid == "" {
			r := voiceFail(tr(lang, "Proyek yang mana?", "Which project?"))
			return &r
		}
		return nil
	}
	var u, what string
	switch a.What {
	case "board":
		if bad := needProject(); bad != nil {
			return *bad
		}
		u, what = boardURL(p.ID, voiceWorkspace(v, p)), tr(lang, "papan "+p.Name, "the board of "+p.Name)
		if a.Target != "" {
			in, bad := s.voiceResolve(v, a.Target, nil)
			if bad != nil {
				return *bad
			}
			if in.WorkspaceID == "" || in.Panel {
				if in.ProjectID == "" {
					return voiceFail(tr(lang, voiceLabel(in)+" tidak ada di papan mana pun.", voiceLabel(in)+" is on no board."))
				}
				u = codeURL(in.ProjectID)
			} else {
				u = focusURL(in)
			}
			what = voiceLabel(in)
		}
	case "code":
		if bad := needProject(); bad != nil {
			return *bad
		}
		u, what = codeURL(p.ID), tr(lang, "kode "+p.Name, "the code of "+p.Name)
	case "memory":
		u, what = memoryURL(pid), tr(lang, "memori", "the memory")
	case "settings":
		pane := strings.ToLower(a.Target)
		if !slices.Contains(voiceSettingsPanes, pane) {
			pane = ""
		}
		u, what = "/settings", tr(lang, "pengaturan", "settings")
		if pane != "" {
			u += "/" + pane
		}
	case "nextcode":
		// NextCode's chats live in the project's code view (or on a board)
		if a.Target != "" {
			in, bad := s.voiceResolve(v, a.Target, s.isNextCodeInfo)
			if bad != nil {
				return *bad
			}
			what = voiceLabel(in)
			switch {
			case in.WorkspaceID != "" && !in.Panel:
				u = focusURL(in)
			case in.ProjectID != "":
				u = codeURL(in.ProjectID)
			default:
				return voiceFail(tr(lang, "Obrolan itu tidak ada di proyek mana pun.", "That chat is in no project."))
			}
			break
		}
		if bad := needProject(); bad != nil {
			return *bad
		}
		u, what = codeURL(p.ID), "NextCode"
	default:
		return voiceFail(tr(lang, "Buka apa? Papan, kode, memori, NextCode, atau pengaturan.", "Open what? A board, the code, the memory, NextCode or settings."))
	}
	act := &voiceClientAction{Kind: "navigate", URL: u}
	return voiceToolResult{OK: true, Say: tr(lang, "Membuka "+what+".", "Opening "+what+"."), Action: act}
}

func (s *Server) voiceTalkToNextCode(_ context.Context, v *voiceSession, a voiceArgs) voiceToolResult {
	lang := s.voiceLang()
	pid := voiceProject(v, a.ProjectID)
	var in session.Info
	switch strings.ToLower(a.Chat) {
	case "new", "baru":
		p, ok := s.projects.Get(pid)
		if !ok {
			return voiceFail(tr(lang, "Untuk proyek yang mana?", "For which project?"))
		}
		var err error
		if in, err = s.newNextCodeChat(v, p); err != nil {
			return voiceFail(tr(lang, "Obrolan baru tidak bisa dibuat: ", "No new chat: ") + err.Error())
		}
	case "":
		var latest *session.Info
		for _, x := range s.voiceAgents() {
			if !s.isNextCodeInfo(x) || (pid != "" && x.ProjectID != pid) {
				continue
			}
			if latest == nil || x.LastOutputAt.After(latest.LastOutputAt) || (x.LastOutputAt.Equal(latest.LastOutputAt) && x.CreatedAt.After(latest.CreatedAt)) {
				c := x
				latest = &c
			}
		}
		if latest == nil {
			return voiceFail(tr(lang, "Belum ada obrolan NextCode di sini. Mau saya buat yang baru?", "There is no NextCode chat here yet. Shall I start a new one?"))
		}
		in = *latest
	default:
		var bad *voiceToolResult
		if in, bad = s.voiceResolve(v, a.Chat, s.isNextCodeInfo); bad != nil {
			return *bad
		}
	}
	title := in.Name
	if in.Handle != "" && (title == "" || title == "NextCode") {
		title = in.Handle
	}
	if v.ID != "" {
		v.SetTarget(in.ID)
	}
	return voiceToolResult{OK: true, Say: tr(lang, "Sekarang Anda bicara dengan "+title+". Bilang kembali ke asisten untuk selesai.", "You are now talking to "+title+". Say back to the assistant when you are done."),
		Action: &voiceClientAction{Kind: "nextcode", SessionID: in.ID, Title: title}, Data: map[string]any{"sessionId": in.ID, "projectId": in.ProjectID}}
}

// newNextCodeChat starts a NextCode chat in a project, as the code view does (a panel console).
func (s *Server) newNextCodeChat(v *voiceSession, p project.Project) (session.Info, error) {
	wid := voiceWorkspace(v, p)
	if wid == "" {
		return session.Info{}, project.ErrWorkspaceNotFound
	}
	cr := session.CreateRequest{Agent: "nextcode", Panel: true, WorkspaceID: wid}
	if err := s.placeSession(p, &cr); err != nil {
		return session.Info{}, err
	}
	cr.ProjectID, cr.WorkspaceID = p.ID, wid
	in, err := s.sessions.Create(cr)
	if err != nil {
		return session.Info{}, err
	}
	s.emitMachine(in.MachineID)
	return in, nil
}

// ---- for the ear --------------------------------------------------------------------------

var (
	codeFenceRe = regexp.MustCompile("(?s)```.*?(```|$)")
	mdLinkRe    = regexp.MustCompile(`\[([^\]]*)\]\([^)]*\)`)
	mdMarkRe    = regexp.MustCompile("(?m)^\\s*(#{1,6}\\s+|[-*+]\\s+|>\\s*|\\d+\\.\\s+)")
	spaceRe     = regexp.MustCompile(`\s+`)
)

// earText is text made to be read aloud: no code blocks or Markdown, at most max characters,
// cut at the end of a sentence where it can be.
func earText(text string, maxRunes int) string {
	t := codeFenceRe.ReplaceAllString(text, " (code) ")
	t = mdLinkRe.ReplaceAllString(t, "$1")
	t = mdMarkRe.ReplaceAllString(t, "")
	t = strings.NewReplacer("`", "", "**", "", "__", "", "*", "", "|", " ").Replace(t)
	t = strings.TrimSpace(spaceRe.ReplaceAllString(t, " "))
	if utf8.RuneCountInString(t) <= maxRunes {
		return t
	}
	cut := string([]rune(t)[:maxRunes])
	if i := strings.LastIndexAny(cut, ".!?"); i > maxRunes/3 {
		return cut[:i+1]
	}
	return strings.TrimSpace(cut) + "…"
}

// clipRunes keeps the first n characters.
func clipRunes(s string, n int) string {
	s = strings.TrimSpace(s)
	if utf8.RuneCountInString(s) <= n {
		return s
	}
	return strings.TrimSpace(string([]rune(s)[:n])) + "…"
}

// ---- the voice chat's MCP calls -----------------------------------------------------------

// voiceOrphans are the sessions of voice chats used with no voice session open (the owner opened
// the conversation and typed): tools still work there, their confirmations kept per chat.
var voiceOrphans sync.Map // chat id → *voiceSession

// voiceOfChat is the voice session a voice chat's tool call belongs to: the one with a turn
// running, else the one used last.
func (s *Server) voiceOfChat(chatID string) *voiceSession {
	var best *voiceSession
	var bestAt time.Time
	for _, v := range s.voice.all() {
		if v.ChatID() != chatID {
			continue
		}
		if v.tools.turning() {
			return v
		}
		v.mu.Lock()
		at := v.lastUsed
		v.mu.Unlock()
		if best == nil || at.After(bestAt) {
			best, bestAt = v, at
		}
	}
	if best != nil {
		return best
	}
	pid := ""
	if sess, ok := s.sessions.Get(chatID); ok {
		pid = sess.Spec().VoiceProject
	}
	nv := &voiceSession{chatID: chatID, projectID: pid, lastUsed: time.Now()}
	got, _ := voiceOrphans.LoadOrStore(chatID, nv)
	return got.(*voiceSession)
}

// voiceMCPCall runs a voice tool for the voice chat chatID (handleRemoteMCP): the action it asks
// for goes to the browser holding the session, and into the running turn's reply.
func (s *Server) voiceMCPCall(ctx context.Context, chatID, name string, args json.RawMessage) map[string]any {
	v := s.voiceOfChat(chatID)
	res, ok := s.runVoiceTool(ctx, v, name, args)
	if !ok {
		return remoteAnswer("there is no tool "+name, true)
	}
	if res.Action != nil {
		s.voiceSendAction(v, *res.Action)
	}
	b, _ := json.Marshal(res)
	return remoteAnswer(string(b), !res.OK)
}

// voiceSendAction hands a client action to the browser of a session.
func (s *Server) voiceSendAction(v *voiceSession, a voiceClientAction) {
	v.tools.queue(a)
	if v.ID != "" {
		s.events.Publish(map[string]any{"type": "voiceAction", "voiceSessionId": v.ID, "action": a})
	}
}
