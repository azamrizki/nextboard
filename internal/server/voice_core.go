package server

// The voice assistant's sessions (docs/API-voice.md, beta). Its parts live in:
//   h_voice.go         status, OpenAI realtime/live relays, speech to text, text to speech, usage
//   h_voice_local.go   Piper and whisper.cpp on the hub (internal/voice/local)
//   h_voice_session.go sessions, turns, tools (voicetools.go) and the voice NextCode chat

import (
	"crypto/rand"
	"encoding/hex"
	"net/http"
	"sync"
	"time"
)

func (s *Server) routesVoice(authed func(string, handler)) {
	authed("GET /api/voice", s.handleVoiceStatus)
	authed("POST /api/voice/sessions", s.handleVoiceSessionCreate)
	authed("DELETE /api/voice/sessions/{id}", s.handleVoiceSessionDelete)
	authed("POST /api/voice/sessions/{id}/context", s.handleVoiceSessionContext)
	authed("POST /api/voice/sessions/{id}/realtime", s.handleVoiceRealtime)
	authed("POST /api/voice/sessions/{id}/live", s.handleVoiceLive)
	authed("POST /api/voice/sessions/{id}/usage", s.handleVoiceUsage)
	authed("POST /api/voice/sessions/{id}/tools/{name}", s.handleVoiceTool)
	authed("POST /api/voice/sessions/{id}/turn", s.handleVoiceTurn)
	authed("POST /api/voice/sessions/{id}/talk", s.handleVoiceTalk)
	authed("POST /api/voice/stt", s.handleVoiceSTT)
	authed("POST /api/voice/tts", s.handleVoiceTTS)
	authed("POST /api/voice/local/{engine}/install", s.handleVoiceLocalInstall)
	authed("DELETE /api/voice/local/{engine}", s.handleVoiceLocalDelete)
}

// voiceSessionTTL ends a session the browser forgot to close.
const voiceSessionTTL = 2 * time.Hour

// voiceSession is one open conversation with the assistant, in one browser tab.
type voiceSession struct {
	ID      string
	Engine  string // settings.voice.engine when it opened
	Created time.Time

	mu          sync.Mutex
	chatID      string // the voice NextCode chat (§4)
	projectID   string
	workspaceID string
	route       string
	target      string // a NextCode chat the owner talks to directly (talk_to_nextcode), "" = the assistant
	lastUsed    time.Time

	// each part's own state (zero values are ready)
	tools voiceToolState  // h_voice_session.go / voicetools.go
	relay voiceRelayState // h_voice.go

	// sees limits the projects the tools see (an MCP connection's projects, mcpaccess_tools.go);
	// nil sees all
	sees func(projectID string) bool
}

// seen says whether the session's tools may see a project.
func (v *voiceSession) seen(projectID string) bool {
	return v == nil || v.sees == nil || v.sees(projectID)
}

// Context returns where the owner is.
func (v *voiceSession) Context() (projectID, workspaceID, route string) {
	v.mu.Lock()
	defer v.mu.Unlock()
	return v.projectID, v.workspaceID, v.route
}

// SetContext records where the owner is; "" keeps a value only when keep is true.
func (v *voiceSession) SetContext(projectID, workspaceID, route string) {
	v.mu.Lock()
	v.projectID, v.workspaceID, v.route = projectID, workspaceID, route
	v.lastUsed = time.Now()
	v.mu.Unlock()
}

// ChatID is the voice NextCode chat's session id.
func (v *voiceSession) ChatID() string {
	v.mu.Lock()
	defer v.mu.Unlock()
	return v.chatID
}

func (v *voiceSession) SetChatID(id string) {
	v.mu.Lock()
	v.chatID = id
	v.mu.Unlock()
}

// Target is the NextCode chat the owner talks to directly, "" = the assistant.
func (v *voiceSession) Target() string {
	v.mu.Lock()
	defer v.mu.Unlock()
	return v.target
}

func (v *voiceSession) SetTarget(id string) {
	v.mu.Lock()
	v.target = id
	v.mu.Unlock()
}

// Touch marks the session used now.
func (v *voiceSession) Touch() {
	v.mu.Lock()
	v.lastUsed = time.Now()
	v.mu.Unlock()
}

// voiceState is the open sessions.
type voiceState struct {
	mu   sync.Mutex
	open map[string]*voiceSession
}

// add registers a new session.
func (vs *voiceState) add(engine string) *voiceSession {
	b := make([]byte, 8)
	_, _ = rand.Read(b)
	now := time.Now()
	v := &voiceSession{ID: "vs_" + hex.EncodeToString(b), Engine: engine, Created: now, lastUsed: now}
	vs.mu.Lock()
	defer vs.mu.Unlock()
	if vs.open == nil {
		vs.open = map[string]*voiceSession{}
	}
	for id, o := range vs.open {
		o.mu.Lock()
		old := now.Sub(o.lastUsed) > voiceSessionTTL
		o.mu.Unlock()
		if old {
			delete(vs.open, id)
		}
	}
	vs.open[v.ID] = v
	return v
}

func (vs *voiceState) get(id string) *voiceSession {
	vs.mu.Lock()
	defer vs.mu.Unlock()
	return vs.open[id]
}

func (vs *voiceState) remove(id string) *voiceSession {
	vs.mu.Lock()
	defer vs.mu.Unlock()
	v := vs.open[id]
	delete(vs.open, id)
	return v
}

// all returns the open sessions.
func (vs *voiceState) all() []*voiceSession {
	vs.mu.Lock()
	defer vs.mu.Unlock()
	out := make([]*voiceSession, 0, len(vs.open))
	for _, v := range vs.open {
		out = append(out, v)
	}
	return out
}

// voiceSessionOf finds the session of the path's {id}, or answers 404.
func (s *Server) voiceSessionOf(w http.ResponseWriter, r *http.Request) *voiceSession {
	v := s.voice.get(r.PathValue("id"))
	if v == nil {
		writeErrCode(w, http.StatusNotFound, "voice_session_not_found", "this voice session has ended")
		return nil
	}
	v.Touch()
	return v
}
