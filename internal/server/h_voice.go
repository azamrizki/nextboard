package server

// Voice assistant: status, OpenAI relays, speech through the hub, usage (docs/API-voice.md §3).
// The provider's key never leaves the hub: the browser's audio goes to OpenAI over WebRTC, the
// hub only opens the connection with the key and records what it cost on the provider's ledger.

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"regexp"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/azamrizki/nextboard/internal/providers"
	"github.com/azamrizki/nextboard/internal/settings"
	"github.com/azamrizki/nextboard/internal/usage"
	"github.com/azamrizki/nextboard/internal/voice"
)

// voiceRelayState is a session's OpenAI connection state (zero value ready).
type voiceRelayState struct {
	mu     sync.Mutex
	callID string // the Realtime call (rtc_…), from OpenAI's Location
	liveID string // the GPT-Live session
}

func (r *voiceRelayState) set(callID, liveID string) {
	r.mu.Lock()
	if callID != "" {
		r.callID = callID
	}
	if liveID != "" {
		r.liveID = liveID
	}
	r.mu.Unlock()
}

// voiceRelayClose ends what the session holds open at OpenAI, if anything (called when it ends).
// The browser's peer connection is the call: closing it ends it at OpenAI, so the hub only forgets.
func (s *Server) voiceRelayClose(_ context.Context, v *voiceSession) {
	if v == nil {
		return
	}
	v.relay.mu.Lock()
	v.relay.callID, v.relay.liveID = "", ""
	v.relay.mu.Unlock()
}

// Limits of the speech endpoints (§3.3, §3.5).
const (
	voiceSDPMax      = 64 << 10
	voiceAudioMax    = 4 << 20
	voiceAudioSecMax = 60
	voiceTTSMax      = 600 // characters
	voiceRelayWait   = 20 * time.Second
	voiceSpeechWait  = 30 * time.Second
	voiceTTSInstruct = "Speak naturally, warm and brief"
)

// voiceHTTP calls OpenAI; a variable for tests.
var voiceHTTP = &http.Client{}

// errVoiceBudget marks the provider's monthly budget spent (402 voice_budget).
var errVoiceBudget = errors.New("voice budget spent")

// voiceErr is why a voice engine cannot run, with its HTTP answer.
type voiceErr struct {
	status int
	code   string
	msg    string
	wrap   error
}

func (e *voiceErr) Error() string { return e.msg }
func (e *voiceErr) Unwrap() error { return e.wrap }

func voiceMissing(msg string) error {
	return &voiceErr{status: http.StatusConflict, code: "voice_engine_missing", msg: msg}
}

// writeVoiceErr answers err: a voiceErr with its status, OpenAI's own error as 502.
func writeVoiceErr(w http.ResponseWriter, err error) {
	var ve *voiceErr
	var ae *voice.APIError
	switch {
	case errors.As(err, &ve):
		writeErrCode(w, ve.status, ve.code, ve.msg)
	case errors.As(err, &ae):
		writeErrCode(w, http.StatusBadGateway, "voice_upstream", ae.Message)
	case errors.Is(err, context.DeadlineExceeded):
		writeErrCode(w, http.StatusGatewayTimeout, "voice_timeout", "OpenAI took too long to answer")
	default:
		writeErrCode(w, http.StatusBadGateway, "voice_upstream", err.Error())
	}
}

// voiceProvider checks the OpenAI provider the settings name: the provider (when it exists), its
// spend this month, and nil or why it cannot be used, in words for the owner. missing is the same
// in the few words of GET /api/voice's missing.
func (s *Server) voiceProvider(set settings.Voice) (p providers.Provider, monthCost float64, missing string, err error) {
	if set.Provider == "" {
		return p, 0, "an OpenAI provider", voiceMissing("the voice assistant needs an OpenAI provider: choose one in Settings › Voice")
	}
	p, ok := s.providers.Get(set.Provider)
	if !ok {
		return p, 0, "an OpenAI provider", voiceMissing("the voice assistant's OpenAI provider was removed: choose another in Settings › Voice")
	}
	sp := s.providerSpend(p, monthOf(time.Now()))
	switch {
	case p.Kind != providers.KindOpenAI:
		return p, sp.Cost, "an OpenAI provider", voiceMissing(p.Name + " is not an OpenAI provider: choose one in Settings › Voice")
	case !p.HasKey:
		return p, sp.Cost, "an API key on " + p.Name, voiceMissing(p.Name + " has no API key: add the key of the OpenAI account")
	case p.Budget > 0 && sp.Cost >= p.Budget:
		return p, sp.Cost, "a higher budget on " + p.Name, &voiceErr{status: http.StatusPaymentRequired, code: "voice_budget", wrap: errVoiceBudget,
			msg: fmt.Sprintf("%s has spent $%.2f of its $%.2f for %s: raise its budget or wait for next month", p.Name, sp.Cost, p.Budget, sp.Month)}
	}
	return p, sp.Cost, "", nil
}

// voiceClient is an OpenAI client on the settings' provider, when it may be used now.
func (s *Server) voiceClient(set settings.Voice) (*voice.Client, providers.Provider, error) {
	p, _, _, err := s.voiceProvider(set)
	if err != nil {
		return nil, p, err
	}
	key, err := s.providers.Key(p.ID)
	if err != nil || key == "" {
		return nil, p, voiceMissing(p.Name + "'s API key could not be opened: enter it again")
	}
	return &voice.Client{BaseURL: p.BaseURL, Key: key, HTTP: voiceHTTP}, p, nil
}

// voiceBudgetCheck says whether the engines in settings may start: nil, or an error whose
// message the owner can read (the provider's monthly budget is spent, no provider).
// errors.Is(err, errVoiceBudget) for a spent budget; writeVoiceErr answers it.
func (s *Server) voiceBudgetCheck() error {
	set := s.settings.View().Voice
	if !set.NeedsProvider() {
		return nil
	}
	_, _, _, err := s.voiceProvider(set)
	return err
}

// noteVoiceCost records a voice use on the provider's ledger and gives the provider's month cost.
func (s *Server) noteVoiceCost(p providers.Provider, model string, t usage.Tokens, cost float64) float64 {
	s.noteProviderCost(p.ID, model, "voice", t, cost)
	return voiceRound(s.providerSpend(p, monthOf(time.Now())).Cost)
}

func voiceRound(f float64) float64 { return math.Round(f*1e6) / 1e6 }

// ---- GET /api/voice

type voiceReady struct {
	Pipeline bool `json:"pipeline"`
	Realtime bool `json:"realtime"`
	Live     bool `json:"live"`
}

type voiceStatus struct {
	Settings  settings.Voice              `json:"settings"`
	Ready     voiceReady                  `json:"ready"`
	Missing   []string                    `json:"missing"`
	Local     map[string]voiceLocalStatus `json:"local"`
	MonthCost float64                     `json:"monthCost"`
	Budget    float64                     `json:"budget"`
}

func (s *Server) handleVoiceStatus(w http.ResponseWriter, r *http.Request, p *principal) {
	set := s.settings.View().Voice
	out := voiceStatus{Settings: set, Missing: []string{}, Local: s.voiceLocalStatuses()}
	pv, cost, provMissing, provErr := s.voiceProvider(set)
	if pv.ID != "" {
		out.MonthCost, out.Budget = voiceRound(cost), pv.Budget
	}
	provOK := provErr == nil
	var need []string
	needProv := func() bool {
		if !provOK {
			need = append(need, provMissing)
		}
		return provOK
	}
	local := func(engine, name string) bool {
		st := out.Local[engine]
		if st.State == "ready" {
			return true
		}
		switch st.State {
		case "installing":
			need = append(need, name+" (installing)")
		case "failed":
			need = append(need, name+" (its install failed)")
		default:
			need = append(need, name)
		}
		return false
	}
	listenOK, speakOK := true, true
	switch set.Listen {
	case "openai":
		listenOK = needProv()
	case "whisper":
		listenOK = local("whisper", "Whisper")
	}
	switch set.Speak {
	case "openai":
		speakOK = needProv()
	case "piper":
		speakOK = local("piper", "Piper")
	}
	out.Ready = voiceReady{Pipeline: listenOK && speakOK, Realtime: provOK, Live: provOK}
	if set.Engine == "realtime" || set.Engine == "live" {
		need = nil
		needProv()
	}
	for _, m := range need {
		if !voiceHas(out.Missing, m) {
			out.Missing = append(out.Missing, m)
		}
	}
	writeJSON(w, http.StatusOK, out)
}

func voiceHas(l []string, s string) bool {
	for _, x := range l {
		if x == s {
			return true
		}
	}
	return false
}

// ---- POST /api/voice/sessions/{id}/realtime and /live

// voiceReadSDP reads an SDP offer of at most voiceSDPMax bytes.
func voiceReadSDP(w http.ResponseWriter, raw string) (string, bool) {
	sdp := strings.TrimLeft(raw, " \t\r\n")
	if !strings.HasPrefix(sdp, "v=0") {
		writeErr(w, http.StatusBadRequest, "the body must be an SDP offer")
		return "", false
	}
	return sdp, true
}

func (s *Server) handleVoiceRealtime(w http.ResponseWriter, r *http.Request, p *principal) {
	v := s.voiceSessionOf(w, r)
	if v == nil {
		return
	}
	b, err := io.ReadAll(http.MaxBytesReader(w, r.Body, voiceSDPMax))
	if err != nil {
		writeErrCode(w, http.StatusRequestEntityTooLarge, "body_too_large", "the SDP offer is too large")
		return
	}
	sdp, ok := voiceReadSDP(w, string(b))
	if !ok {
		return
	}
	set := s.settings.View().Voice
	c, _, err := s.voiceClient(set)
	if err != nil {
		writeVoiceErr(w, err)
		return
	}
	tools := []map[string]any{}
	for _, t := range s.voiceToolSpecs() {
		params := t.Parameters
		if len(params) == 0 {
			params = json.RawMessage(`{"type":"object","properties":{}}`)
		}
		tools = append(tools, map[string]any{"type": "function", "name": t.Name, "description": t.Description, "parameters": params})
	}
	session := map[string]any{
		"type":         "realtime",
		"model":        set.RealtimeModel,
		"instructions": s.voiceInstructions(v),
		"audio": map[string]any{
			"input": map[string]any{
				"transcription":  map[string]any{"model": voice.TranscribeModel, "language": set.Language},
				"turn_detection": map[string]any{"type": "semantic_vad"},
			},
			"output": map[string]any{"voice": set.OpenAIVoice},
		},
		"tools":       tools,
		"tool_choice": "auto",
	}
	ctx, cancel := context.WithTimeout(r.Context(), voiceRelayWait)
	defer cancel()
	answer, callID, err := c.RealtimeCall(ctx, sdp, session)
	if err != nil {
		writeVoiceErr(w, err)
		return
	}
	v.relay.set(callID, "")
	w.Header().Set("Content-Type", "application/sdp")
	w.WriteHeader(http.StatusOK)
	_, _ = io.WriteString(w, answer)
}

func (s *Server) handleVoiceLive(w http.ResponseWriter, r *http.Request, p *principal) {
	v := s.voiceSessionOf(w, r)
	if v == nil {
		return
	}
	var body struct {
		SDP string `json:"sdp"`
	}
	if !decode(w, r, &body) {
		return
	}
	sdp, ok := voiceReadSDP(w, body.SDP)
	if !ok {
		return
	}
	set := s.settings.View().Voice
	c, _, err := s.voiceClient(set)
	if err != nil {
		writeVoiceErr(w, err)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), voiceRelayWait)
	defer cancel()
	answer, id, err := c.LiveSession(ctx, set.LiveModel, s.voiceInstructions(v), sdp)
	if err != nil {
		writeVoiceErr(w, err)
		return
	}
	v.relay.set("", id)
	writeJSON(w, http.StatusOK, map[string]string{"sdp": answer, "liveSessionId": id})
}

// ---- POST /api/voice/sessions/{id}/usage

var voiceModelRe = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._:/-]{0,99}$`)

func (s *Server) handleVoiceUsage(w http.ResponseWriter, r *http.Request, p *principal) {
	v := s.voiceSessionOf(w, r)
	if v == nil {
		return
	}
	var u voice.Usage
	if !decode(w, r, &u) {
		return
	}
	if err := checkVoiceUsage(u); err != "" {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	set := s.settings.View().Voice
	pv, ok := s.providers.Get(set.Provider)
	if set.Provider == "" || !ok {
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "monthCost": 0})
		return
	}
	// speech through the hub (POST /api/voice/stt, /tts) is recorded by the hub as it happens
	if u.Engine == "pipeline" {
		u.STTSeconds, u.TTSChars = 0, 0
	}
	var own *voice.ProviderPrice
	if pr, ok := priceOf(pv, u.Model); ok && u.Tokens != nil {
		own = &voice.ProviderPrice{Input: pr.Input, Output: pr.Output, CacheRead: pr.CacheRead}
	}
	var t usage.Tokens
	if u.Tokens != nil {
		fresh, cached, out := u.Tokens.Split()
		t = usage.Tokens{Input: fresh, Output: out, CacheRead: cached}
	}
	// a model §6 does not know, without a price on the provider, is listed as unpriced
	cost := voice.Price(u.Model, u, own)
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "monthCost": s.noteVoiceCost(pv, u.Model, t, cost)})
}

func checkVoiceUsage(u voice.Usage) string {
	ok := func(f, maxV float64) bool { return f >= 0 && f <= maxV && !math.IsNaN(f) }
	switch {
	case !settings.VoiceEngines[u.Engine]:
		return "engine: pipeline, realtime or live"
	case !voiceModelRe.MatchString(u.Model):
		return "model: the name of a model"
	case !ok(u.Seconds, 86400), !ok(u.StandbySeconds, 86400), !ok(u.STTSeconds, 86400):
		return "seconds: 0 to 86400"
	case u.TTSChars < 0 || u.TTSChars > 10_000_000:
		return "ttsChars: 0 to 10 000 000"
	}
	if t := u.Tokens; t != nil {
		for _, n := range []int64{t.AudioIn, t.AudioInCached, t.AudioOut, t.TextIn, t.TextInCached, t.TextOut} {
			if n < 0 || n > 1e10 {
				return "tokens: counts from 0"
			}
		}
	}
	return ""
}

// ---- POST /api/voice/stt

var voiceLangRe = regexp.MustCompile(`^[a-z]{2}$`)

func (s *Server) handleVoiceSTT(w http.ResponseWriter, r *http.Request, p *principal) {
	set := s.settings.View().Voice
	if set.Listen == "browser" {
		writeErrCode(w, http.StatusConflict, "voice_engine_missing", "listening is set to the browser: the hub does not transcribe")
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, voiceAudioMax+64<<10)
	if err := r.ParseMultipartForm(voiceAudioMax + 64<<10); err != nil {
		var mbe *http.MaxBytesError
		if errors.As(err, &mbe) {
			writeErrCode(w, http.StatusRequestEntityTooLarge, "body_too_large", "audio: at most 4 MB")
			return
		}
		writeErr(w, http.StatusBadRequest, "a multipart form with audio")
		return
	}
	defer func() { _ = r.MultipartForm.RemoveAll() }()
	f, _, err := r.FormFile("audio")
	if err != nil {
		writeErr(w, http.StatusBadRequest, "audio: a WAV recording")
		return
	}
	audio, err := io.ReadAll(io.LimitReader(f, voiceAudioMax+1))
	_ = f.Close()
	if err != nil || len(audio) > voiceAudioMax {
		writeErrCode(w, http.StatusRequestEntityTooLarge, "body_too_large", "audio: at most 4 MB")
		return
	}
	info, err := voice.WAVDuration(audio)
	if err != nil {
		writeErr(w, http.StatusBadRequest, "audio: a WAV recording (16 kHz mono)")
		return
	}
	if info.Seconds > voiceAudioSecMax+0.5 {
		writeErr(w, http.StatusBadRequest, fmt.Sprintf("audio: at most %d seconds", voiceAudioSecMax))
		return
	}
	lang := r.FormValue("language")
	if !voiceLangRe.MatchString(lang) {
		lang = set.Language
	}
	ctx, cancel := context.WithTimeout(r.Context(), voiceSpeechWait)
	defer cancel()
	switch set.Listen {
	case "whisper":
		text, secs, err := s.voiceLocalTranscribe(ctx, audio, lang)
		if errors.Is(err, errVoiceLocalMissing) {
			writeErrCode(w, http.StatusConflict, "voice_engine_missing", "Whisper is not installed on the hub: install it in Settings › Voice")
			return
		}
		if err != nil {
			writeErrCode(w, http.StatusBadGateway, "voice_engine_failed", "Whisper: "+err.Error())
			return
		}
		if secs <= 0 {
			secs = info.Seconds
		}
		writeJSON(w, http.StatusOK, map[string]any{"text": text, "seconds": voiceRound(secs)})
	case "openai":
		c, pv, err := s.voiceClient(set)
		if err != nil {
			writeVoiceErr(w, err)
			return
		}
		text, err := c.Transcribe(ctx, audio, "audio.wav", voice.TranscribeModel, lang)
		if err != nil {
			writeVoiceErr(w, err)
			return
		}
		s.noteVoiceCost(pv, voice.TranscribeModel, usage.Tokens{}, voice.TranscribeCost(info.Seconds))
		writeJSON(w, http.StatusOK, map[string]any{"text": text, "seconds": voiceRound(info.Seconds)})
	default:
		writeErrCode(w, http.StatusConflict, "voice_engine_missing", "no listening engine on the hub")
	}
}

// ---- POST /api/voice/tts

var voicePiperRe = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$`)

func (s *Server) handleVoiceTTS(w http.ResponseWriter, r *http.Request, p *principal) {
	var body struct {
		Text  string `json:"text"`
		Voice string `json:"voice"`
	}
	if !decode(w, r, &body) {
		return
	}
	text := strings.TrimSpace(body.Text)
	if text == "" {
		writeErr(w, http.StatusBadRequest, "text: what to say")
		return
	}
	if utf8.RuneCountInString(text) > voiceTTSMax {
		writeErr(w, http.StatusBadRequest, fmt.Sprintf("text: one sentence at a time, at most %d characters", voiceTTSMax))
		return
	}
	set := s.settings.View().Voice
	ctx, cancel := context.WithTimeout(r.Context(), voiceSpeechWait)
	defer cancel()
	switch set.Speak {
	case "piper":
		vc := cmpOrStr(body.Voice, set.PiperVoice)
		if !voicePiperRe.MatchString(vc) {
			writeErr(w, http.StatusBadRequest, "voice: a Piper voice name")
			return
		}
		wav, err := s.voiceLocalSpeak(ctx, text, vc)
		if errors.Is(err, errVoiceLocalMissing) {
			writeErrCode(w, http.StatusConflict, "voice_engine_missing", "Piper is not installed on the hub: install it in Settings › Voice")
			return
		}
		if err != nil {
			writeErrCode(w, http.StatusBadGateway, "voice_engine_failed", "Piper: "+err.Error())
			return
		}
		voiceWriteAudio(w, "audio/wav", wav)
	case "openai":
		vc := cmpOrStr(body.Voice, set.OpenAIVoice)
		if !settings.VoiceOpenAIVoices[vc] {
			writeErr(w, http.StatusBadRequest, "voice: alloy, ash, ballad, coral, echo, sage, shimmer, verse, marin or cedar")
			return
		}
		c, pv, err := s.voiceClient(set)
		if err != nil {
			writeVoiceErr(w, err)
			return
		}
		mp3, err := c.Speech(ctx, voice.SpeechRequest{Model: voice.SpeechModel, Voice: vc, Input: text,
			Instructions: voiceTTSInstruct, ResponseFormat: "mp3"})
		if err != nil {
			writeVoiceErr(w, err)
			return
		}
		s.noteVoiceCost(pv, voice.SpeechModel, usage.Tokens{}, voice.SpeechCost(utf8.RuneCountInString(text)))
		voiceWriteAudio(w, "audio/mpeg", mp3)
	default:
		writeErrCode(w, http.StatusConflict, "voice_engine_missing", "speaking is set to the browser: the hub does not speak")
	}
}

func voiceWriteAudio(w http.ResponseWriter, ct string, b []byte) {
	w.Header().Set("Content-Type", ct)
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(b)
}
