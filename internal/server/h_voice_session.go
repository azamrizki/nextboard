package server

// Voice assistant: sessions, turns, tools and the voice NextCode chat (docs/API-voice.md §3.2,
// §3.4, §4, §5). The tools themselves are in voicetools.go.

import (
	"encoding/json"
	"errors"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/azamrizki/nextboard/internal/agent"
	"github.com/azamrizki/nextboard/internal/nextcode"
	"github.com/azamrizki/nextboard/internal/project"
	"github.com/azamrizki/nextboard/internal/session"
)

const (
	// voiceChatTurns: a voice chat is reused while its conversation has fewer turns than this.
	voiceChatTurns = 40
	// voiceTurnTimeout: how long a spoken turn may take.
	voiceTurnTimeout = 90 * time.Second
	// voiceChatWait: how long a new voice chat may take to open its driver.
	voiceChatWait = 10 * time.Second
)

// voiceSpec is one tool as a function for a model (OpenAI Realtime's tools).
type voiceToolSpec struct {
	Name        string          `json:"name"`
	Description string          `json:"description"`
	Parameters  json.RawMessage `json:"parameters"` // JSON Schema object
}

// voicePersona is §4's persona, the same for the voice chat and the speech-to-speech models.
const voicePersona = `You are the owner's spoken assistant inside NextBoard. Everything you write is read aloud: answer in one to three short sentences, plain spoken language, no Markdown, no code, no lists, no paths, no ids. Speak the owner's language (Indonesian unless they speak English). Use the tools to look things up and act; never guess what agents are doing. Say what you are about to do in a few words when a tool takes time. For anything that cannot be undone, the tool asks for a confirmation: ask the owner "ya atau batal?" and call ` + "`confirm`" + ` with their answer. When the owner wants to talk to a NextCode chat directly, call ` + "`talk_to_nextcode`" + `.`

// voiceToolsNote tells the model how the tools answer.
const voiceToolsNote = `Your tools: overview, needs_me, agent_reply, search_memory, send_to_agent, tell_lead, answer_agent, stop_agent, open, talk_to_nextcode and confirm. Each answers in JSON: say its "say" in your own words, briefly. When an answer has "needsConfirm", ask the owner its question and call confirm with its confirmId and their answer. When it has "didYouMean", ask which one they mean. Name agents the way the owner does (a handle such as Arkan, or a chat's title); leave projectId out for the project the owner is in.`

func voiceLanguageLine(lang string) string {
	if lang == "en" {
		return "The owner's language is English: speak English unless they speak Indonesian."
	}
	return "The owner's language is Indonesian: speak Indonesian unless they speak English."
}

// voiceChatPrompt is the voice NextCode chat's whole system prompt (§4).
func (s *Server) voiceChatPrompt() string {
	return voicePersona + "\n\n" + voiceLanguageLine(s.voiceLang()) + "\n\n" + voiceToolsNote +
		" They are the tools of the nextboard MCP server (mcp__nextboard__<name>); you have no others." +
		"\n\nEach message of the owner starts with a line in square brackets saying where they are (project, page) and the time. Use it to understand them; never read it out.\n"
}

// voiceInstructions is the persona and context for a speech-to-speech model (realtime, live):
// the §4 persona, the owner's language, where the owner is, the time.
func (s *Server) voiceInstructions(v *voiceSession) string {
	var b strings.Builder
	persona := strings.Replace(voicePersona, "call `talk_to_nextcode`.", "pass their words on with send_to_agent and read its answer with agent_reply.", 1)
	note := strings.Replace(voiceToolsNote, " open, talk_to_nextcode and confirm", " open and confirm", 1)
	b.WriteString(persona + "\n\n" + voiceLanguageLine(s.voiceLang()) + "\n\n" + note + "\n\n")
	if v != nil {
		pid, _, route := v.Context()
		if name := s.projectName(pid); name != "" {
			b.WriteString("The owner is in the project " + name + " (projectId " + pid + ").\n")
		}
		if route != "" {
			b.WriteString("The page they are on: " + route + ".\n")
		}
	}
	b.WriteString("Local time: " + time.Now().Format("Monday 2 January 2006, 15:04") + ".\n")
	return b.String()
}

// voiceChatContext is the launch context of the voice NextCode chat (§4): no Claude Code tool,
// the hub's voice tools over MCP, the voice persona as its whole system prompt.
func (s *Server) voiceChatContext(sp session.Spec) (*agent.LaunchContext, error) {
	if s.hookURL == "" {
		return nil, errors.New("the hook listener is not running yet")
	}
	c := &agent.LaunchContext{NextCode: true, Voice: true, WorkDir: sp.Cwd,
		MCPURL: strings.TrimSuffix(s.hookURL, "/nb/hook") + "/nb/mcp/" + sp.ID}
	c.Prompt = s.voiceChatPrompt()
	c.PromptFile = s.st.Path("agents", "prompts", sp.ID+".md")
	if err := os.MkdirAll(filepath.Dir(c.PromptFile), 0o700); err != nil {
		return nil, err
	}
	if err := os.WriteFile(c.PromptFile, []byte(c.Prompt), 0o600); err != nil {
		return nil, err
	}
	return c, nil
}

// voiceChatMu: one voice chat made at a time, so two sessions opening together share it.
var voiceChatMu sync.Mutex

// voiceTurns counts the owner's turns of a chat.
func voiceTurns(d *nextcode.Driver) int {
	items, _ := d.Items("", 1000)
	n := 0
	for _, it := range items {
		if it.Kind == nextcode.KindUser && it.Parent == "" {
			n++
		}
	}
	return n
}

// voiceChatFor is the voice chat of a project ("" = none): the latest while it has fewer than
// voiceChatTurns turns, else a new one, and the ones before it go unless a session uses them.
func (s *Server) voiceChatFor(pid string) (string, error) {
	voiceChatMu.Lock()
	defer voiceChatMu.Unlock()
	var olds []session.Info
	var cur *session.Info
	for _, in := range s.sessions.List() {
		if !in.Voice || in.VoiceProject != pid {
			continue
		}
		olds = append(olds, in)
		if cur == nil || in.CreatedAt.After(cur.CreatedAt) {
			c := in
			cur = &c
		}
	}
	if cur != nil && cur.Status != session.StatusError && cur.Status != session.StatusExited {
		if sess, ok := s.sessions.Get(cur.ID); ok {
			if d := sess.Chat(); d == nil || voiceTurns(d) < voiceChatTurns {
				return cur.ID, nil
			}
		}
	}
	dir := s.st.Path("voice", "chat")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return "", err
	}
	in, err := s.sessions.Create(session.CreateRequest{Agent: "nextcode", Name: "Voice assistant", Cwd: dir, Panel: true, Voice: true, VoiceProject: pid})
	if err != nil {
		return "", err
	}
	used := map[string]bool{}
	for _, v := range s.voice.all() {
		used[v.ChatID()] = true
	}
	for _, o := range olds {
		if !used[o.ID] {
			_ = s.sessions.Delete(o.ID)
		}
	}
	return in.ID, nil
}

// voiceChatDriver is the driver of a voice chat, once its console has opened it.
func (s *Server) voiceChatDriver(id string, wait time.Duration) (*session.Session, *nextcode.Driver) {
	end := time.Now().Add(wait)
	for {
		sess, ok := s.sessions.Get(id)
		if !ok {
			return nil, nil
		}
		if d := sess.Chat(); d != nil {
			return sess, d
		}
		if time.Now().After(end) {
			return sess, nil
		}
		time.Sleep(100 * time.Millisecond)
	}
}

// voiceWarm starts the chat's CLI ahead of the first turn.
func (s *Server) voiceWarm(id string) {
	go func() {
		if _, d := s.voiceChatDriver(id, voiceChatWait); d != nil {
			if err := d.Warm(); err != nil && !errors.Is(err, nextcode.ErrClosed) {
				log.Printf("voice: warm the chat: %v", err)
			}
		}
	}()
}

type voiceContextReq struct {
	ProjectID   string `json:"projectId"`
	WorkspaceID string `json:"workspaceId"`
	Route       string `json:"route"`
}

// resolve checks the project and board named, and fills the project of a board.
func (s *Server) voiceResolveContext(w http.ResponseWriter, c *voiceContextReq) bool {
	c.ProjectID, c.WorkspaceID, c.Route = strings.TrimSpace(c.ProjectID), strings.TrimSpace(c.WorkspaceID), strings.TrimSpace(c.Route)
	if len(c.Route) > 2048 {
		writeErrCode(w, http.StatusBadRequest, "bad_request", "route is too long")
		return false
	}
	if c.WorkspaceID != "" {
		_, pr, ok := s.projects.Workspace(c.WorkspaceID)
		if !ok || (c.ProjectID != "" && pr.ID != c.ProjectID) {
			writeErrCode(w, http.StatusNotFound, "workspace_not_found", project.ErrWorkspaceNotFound.Error())
			return false
		}
		c.ProjectID = pr.ID
	} else if c.ProjectID != "" {
		if _, ok := s.projects.Get(c.ProjectID); !ok {
			writeErrCode(w, http.StatusNotFound, "project_not_found", project.ErrNotFound.Error())
			return false
		}
	}
	return true
}

func (s *Server) handleVoiceSessionCreate(w http.ResponseWriter, r *http.Request, p *principal) {
	var req voiceContextReq
	if r.ContentLength != 0 && !decode(w, r, &req) {
		return
	}
	vs := s.settings.View().Voice
	if !vs.Assistant {
		writeErrCode(w, http.StatusConflict, "voice_off", "the voice assistant is off (Settings › Voice)")
		return
	}
	if !s.voiceResolveContext(w, &req) {
		return
	}
	if vs.NeedsProvider() {
		if err := s.voiceBudgetCheck(); err != nil {
			writeErrCode(w, http.StatusPaymentRequired, "voice_budget", err.Error())
			return
		}
	}
	chatID, err := s.voiceChatFor(req.ProjectID)
	if err != nil {
		if errors.Is(err, session.ErrNextCodeVoice) {
			writeErrCode(w, http.StatusConflict, "voice_needs_claude", err.Error())
			return
		}
		s.sessionErr(w, err)
		return
	}
	v := s.voice.add(vs.Engine)
	v.SetContext(req.ProjectID, req.WorkspaceID, req.Route)
	v.SetChatID(chatID)
	v.tools.setBy(by(p))
	if vs.Engine != "realtime" { // the realtime engine thinks by itself
		s.voiceWarm(chatID)
	}
	writeJSON(w, http.StatusCreated, map[string]any{"id": v.ID, "chatId": chatID, "engine": vs.Engine,
		"language": vs.Language, "idleCloseSec": vs.IdleCloseSec})
}

func (s *Server) handleVoiceSessionDelete(w http.ResponseWriter, r *http.Request, p *principal) {
	v := s.voice.remove(r.PathValue("id"))
	if v == nil {
		writeErrCode(w, http.StatusNotFound, "voice_session_not_found", "this voice session has ended")
		return
	}
	s.voiceRelayClose(r.Context(), v)
	writeJSON(w, http.StatusOK, okBody)
}

func (s *Server) handleVoiceSessionContext(w http.ResponseWriter, r *http.Request, p *principal) {
	var req voiceContextReq
	if !decode(w, r, &req) {
		return
	}
	v := s.voiceSessionOf(w, r)
	if v == nil || !s.voiceResolveContext(w, &req) {
		return
	}
	v.SetContext(req.ProjectID, req.WorkspaceID, req.Route)
	writeJSON(w, http.StatusOK, okBody)
}

// voiceTurnText is what the voice chat is sent for a spoken turn: where the owner is, then
// what they said.
func (s *Server) voiceTurnText(v *voiceSession, text string) string {
	pid, _, route := v.Context()
	var parts []string
	if name := s.projectName(pid); name != "" {
		parts = append(parts, "project "+name+" (projectId "+pid+")")
	} else {
		parts = append(parts, "no project open")
	}
	if route != "" {
		parts = append(parts, "page "+route)
	}
	parts = append(parts, "time "+time.Now().Format("Mon 15:04"))
	return "[" + strings.Join(parts, ", ") + "]\n" + text
}

// waitIdle waits until the chat's turn is over, at most d.
func waitIdle(dr *nextcode.Driver, d time.Duration) bool {
	end := time.Now().Add(d)
	for dr.Status().Working {
		if time.Now().After(end) {
			return false
		}
		time.Sleep(100 * time.Millisecond)
	}
	return true
}

// turnReply is the chat's last reply text after the owner's last message.
func turnReply(d *nextcode.Driver) string {
	items, _ := d.Items("", 300)
	reply := ""
	for i := len(items) - 1; i >= 0; i-- {
		it := items[i]
		if it.Parent != "" {
			continue
		}
		if it.Kind == nextcode.KindUser {
			break
		}
		if it.Kind == nextcode.KindText && reply == "" && strings.TrimSpace(it.Text) != "" {
			reply = strings.TrimSpace(it.Text)
		}
	}
	return reply
}

func (s *Server) handleVoiceTurn(w http.ResponseWriter, r *http.Request, p *principal) {
	var req struct {
		Text string `json:"text"`
	}
	if !decode(w, r, &req) {
		return
	}
	v := s.voiceSessionOf(w, r)
	if v == nil {
		return
	}
	text := strings.TrimSpace(req.Text)
	if text == "" {
		writeErrCode(w, http.StatusBadRequest, "empty_text", "say something first")
		return
	}
	if v.Target() != "" {
		s.voiceTalkTurn(w, r, v, text)
		return
	}
	sess, d := s.voiceChatDriver(v.ChatID(), voiceChatWait)
	if sess == nil {
		writeErrCode(w, http.StatusConflict, "voice_chat_gone", "the assistant's chat is gone: open the assistant again")
		return
	}
	if d == nil {
		writeErrCode(w, http.StatusConflict, "nextcode_not_running", "the assistant's chat is not open (it is starting or it failed)")
		return
	}
	// the owner spoke again: what the chat was still saying is over
	if d.Status().Working {
		_ = d.Interrupt()
	}
	v.tools.turnMu.Lock()
	defer v.tools.turnMu.Unlock()
	if !waitIdle(d, 10*time.Second) {
		_ = d.Interrupt()
		waitIdle(d, 5*time.Second)
	}

	_, sub := d.Subscribe()
	defer func() { d.Unsubscribe(sub) }()
	v.tools.beginTurn()
	if err := sess.SendChat(s.voiceTurnText(v, text)); err != nil {
		v.tools.endTurn()
		nextcodeErr(w, err)
		return
	}
	timeout := time.NewTimer(voiceTurnTimeout)
	defer timeout.Stop()
	tick := time.NewTicker(500 * time.Millisecond)
	defer tick.Stop()
	frames := sub.C
	seen := false
	for done := false; !done; {
		select {
		case f, ok := <-frames:
			if !ok {
				frames = nil // dropped as too slow: the ticker follows the status
				continue
			}
			if f.T == nextcode.FrameStatus && f.Status != nil {
				if f.Status.Working {
					seen = true
				} else if seen {
					done = true
				}
			}
		case <-tick.C:
			// Send started the turn: once the chat is not working, it is over
			if !d.Status().Working {
				done = true
			}
		case <-timeout.C:
			_ = d.Interrupt()
			v.tools.endTurn()
			writeErrCode(w, http.StatusGatewayTimeout, "voice_timeout", "the assistant took too long to answer")
			return
		case <-r.Context().Done():
			v.tools.endTurn()
			return
		}
	}
	actions := v.tools.endTurn()
	writeJSON(w, http.StatusOK, map[string]any{"reply": turnReply(d), "actions": actions})
}

func (s *Server) handleVoiceTool(w http.ResponseWriter, r *http.Request, p *principal) {
	var req struct {
		Args json.RawMessage `json:"args"`
	}
	if r.ContentLength != 0 && !decode(w, r, &req) {
		return
	}
	v := s.voiceSessionOf(w, r)
	if v == nil {
		return
	}
	res, ok := s.runVoiceTool(r.Context(), v, r.PathValue("name"), req.Args)
	if !ok {
		writeErrCode(w, http.StatusNotFound, "voice_tool_not_found", "there is no such tool")
		return
	}
	writeJSON(w, http.StatusOK, res)
}
