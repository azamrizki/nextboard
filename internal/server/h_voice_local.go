package server

// Voice assistant: Piper and whisper.cpp on the hub (docs/API-voice.md §3.6), run by
// internal/voice/local in <data>/voice.

import (
	"context"
	"errors"
	"fmt"
	"log"
	"net/http"
	"sync"
	"sync/atomic"

	"github.com/azamrizki/nextboard/internal/settings"

	voicelocal "github.com/azamrizki/nextboard/internal/voice/local"
)

// voiceLocalStatus is one local engine's state, as GET /api/voice shows it.
type voiceLocalStatus struct {
	State    string  `json:"state"` // absent | installing | ready | failed
	Progress float64 `json:"progress,omitempty"`
	Error    string  `json:"error,omitempty"`
	SizeMB   float64 `json:"sizeMB,omitempty"`
}

// errVoiceLocalMissing: the engine is not installed.
var errVoiceLocalMissing = errors.New("voice engine not installed")

// newVoiceLocal makes the local engines' manager on <data>/voice, publishing voiceLocal events.
// cfg's other fields are for tests.
func (s *Server) newVoiceLocal(cfg voicelocal.Config) *voicelocal.Manager {
	if cfg.Dir == "" {
		cfg.Dir = s.st.Path("voice")
	}
	cfg.Publish = func(engine string, st voicelocal.Status) {
		ev := map[string]any{"type": "voiceLocal", "engine": engine, "state": st.State}
		if st.State == voicelocal.StateInstalling {
			ev["progress"] = st.Progress
		}
		if st.Error != "" {
			ev["error"] = st.Error
		}
		if st.SizeMB > 0 {
			ev["sizeMB"] = st.SizeMB
		}
		s.events.Publish(ev)
	}
	return voicelocal.New(cfg)
}

// voiceLocalStatuses returns "piper" and "whisper".
func (s *Server) voiceLocalStatuses() map[string]voiceLocalStatus {
	out := map[string]voiceLocalStatus{"piper": {State: "absent"}, "whisper": {State: "absent"}}
	if s.voiceLocal == nil {
		return out
	}
	for engine, st := range s.voiceLocal.Statuses() {
		out[engine] = voiceLocalStatus(st)
	}
	return out
}

// voiceLocalTranscribe turns WAV (16 kHz mono) into text with whisper.cpp; seconds is the audio's length.
func (s *Server) voiceLocalTranscribe(ctx context.Context, wav []byte, lang string) (text string, seconds float64, err error) {
	if s.voiceLocal == nil {
		return "", 0, errVoiceLocalMissing
	}
	text, seconds, err = s.voiceLocal.Transcribe(ctx, wav, lang)
	if errors.Is(err, voicelocal.ErrNotInstalled) {
		return "", 0, errVoiceLocalMissing
	}
	return text, seconds, err
}

// voiceLocalSpeak says text with Piper's voice (a settings.voice.piperVoice name), as WAV.
func (s *Server) voiceLocalSpeak(ctx context.Context, text, voice string) ([]byte, error) {
	if s.voiceLocal == nil {
		return nil, errVoiceLocalMissing
	}
	wav, err := s.voiceLocal.Speak(ctx, text, voice)
	if errors.Is(err, voicelocal.ErrNotInstalled) {
		return nil, errVoiceLocalMissing
	}
	return wav, err
}

// POST /api/voice/local/{engine}/install
func (s *Server) handleVoiceLocalInstall(w http.ResponseWriter, r *http.Request, p *principal) {
	engine := r.PathValue("engine")
	if engine != voicelocal.Piper && engine != voicelocal.Whisper {
		writeErr(w, http.StatusNotFound, "unknown voice engine: piper or whisper")
		return
	}
	if s.voiceLocal == nil {
		writeErr(w, http.StatusServiceUnavailable, "local voice engines are not available")
		return
	}
	state, err := s.voiceLocal.Install(engine)
	switch {
	case errors.Is(err, voicelocal.ErrUnsupported):
		writeErr(w, http.StatusNotImplemented, err.Error())
	case err != nil:
		writeErr(w, http.StatusServiceUnavailable, err.Error())
	case state == voicelocal.StateReady:
		writeJSON(w, http.StatusOK, map[string]string{"state": state})
	default:
		writeJSON(w, http.StatusAccepted, map[string]string{"state": state})
	}
}

// DELETE /api/voice/local/{engine}
func (s *Server) handleVoiceLocalDelete(w http.ResponseWriter, r *http.Request, p *principal) {
	engine := r.PathValue("engine")
	if engine != voicelocal.Piper && engine != voicelocal.Whisper {
		writeErr(w, http.StatusNotFound, "unknown voice engine: piper or whisper")
		return
	}
	if s.voiceLocal == nil {
		writeJSON(w, http.StatusOK, okBody)
		return
	}
	err := s.voiceLocal.Remove(engine)
	switch {
	case errors.Is(err, voicelocal.ErrBusy):
		writeErrCode(w, http.StatusConflict, "voice_installing", "it is being installed: wait for the install to finish")
	case err != nil:
		writeErr(w, http.StatusInternalServerError, err.Error())
	default:
		writeJSON(w, http.StatusOK, okBody)
	}
}

// voiceAutoState: the local engines the assistant's settings need install by themselves, once
// the hub runs (Run turns it on; tests never download).
type voiceAutoState struct {
	on      atomic.Bool
	mu      sync.Mutex
	last    settings.Voice
	checked bool
}

// voiceAutoInstall installs Whisper and Piper when settings.voice uses them (the pipeline engine
// with listen whisper, speak piper) and they are absent, at the hub's start and when the voice
// settings change. One that failed is tried again only when the voice settings change.
func (s *Server) voiceAutoInstall(v settings.Voice) {
	if !s.voiceAuto.on.Load() || s.voiceLocal == nil {
		return
	}
	s.voiceAuto.mu.Lock()
	changed := !s.voiceAuto.checked || v != s.voiceAuto.last
	s.voiceAuto.last, s.voiceAuto.checked = v, true
	s.voiceAuto.mu.Unlock()
	if !changed || !v.Assistant || v.Engine != "pipeline" {
		return
	}
	for _, engine := range []string{"whisper", "piper"} {
		if (engine == "whisper" && v.Listen != "whisper") || (engine == "piper" && v.Speak != "piper") {
			continue
		}
		if s.voiceLocal.Supported(engine) != nil {
			continue
		}
		if st := s.voiceLocal.Status(engine).State; st != voicelocal.StateAbsent && st != voicelocal.StateFailed {
			continue
		}
		if _, err := s.voiceLocal.Install(engine); err != nil {
			log.Printf("voice: install %s: %v", engine, err)
		} else {
			log.Printf("voice: installing %s for the assistant", engine)
		}
	}
}

// voiceLocalMissing says why a local engine cannot run yet: still installing, failed, or absent.
func (s *Server) voiceLocalMissing(engine, name string) string {
	st := s.voiceLocalStatuses()[engine]
	switch st.State {
	case voicelocal.StateInstalling:
		return fmt.Sprintf("%s is still being installed on the hub (%d%%): try again in a minute", name, int(st.Progress*100))
	case voicelocal.StateFailed:
		return name + " could not be installed on the hub: " + st.Error
	}
	return name + " is not installed on the hub: install it in Settings › Voice"
}
