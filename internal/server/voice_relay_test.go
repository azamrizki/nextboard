package server

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"io"
	"math"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"

	"github.com/azamrizki/nextboard/internal/usage"
)

// fakeOpenAI answers OpenAI's speech endpoints, with providerKey only, and keeps what it got.
type fakeOpenAI struct {
	*httptest.Server
	mu      sync.Mutex
	got     map[string]map[string]string // path → form fields (multipart) or "json" → body
	headers map[string]string            // path → part Content-Types, "sdp|session"
}

func newFakeOpenAI(t *testing.T) *fakeOpenAI {
	f := &fakeOpenAI{got: map[string]map[string]string{}, headers: map[string]string{}}
	f.Server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer "+providerKey {
			w.WriteHeader(http.StatusUnauthorized)
			fmt.Fprint(w, `{"error":{"message":"Incorrect API key provided: `+providerKey+`"}}`)
			return
		}
		fields := map[string]string{}
		var types []string
		if mr, err := r.MultipartReader(); err == nil {
			for {
				p, err := mr.NextPart()
				if err != nil {
					break
				}
				b, _ := io.ReadAll(p)
				fields[p.FormName()] = string(b)
				types = append(types, p.Header.Get("Content-Type"))
			}
		} else {
			b, _ := io.ReadAll(r.Body)
			fields["json"] = string(b)
		}
		f.mu.Lock()
		f.got[r.URL.Path] = fields
		f.headers[r.URL.Path] = strings.Join(types, "|")
		f.mu.Unlock()
		switch r.URL.Path {
		case "/v1/realtime/calls":
			if strings.Contains(fields["sdp"], "refuse") {
				w.WriteHeader(http.StatusBadRequest)
				fmt.Fprint(w, `{"error":{"message":"Invalid SDP offer","type":"invalid_request_error"}}`)
				return
			}
			w.Header().Set("Content-Type", "application/sdp")
			w.Header().Set("Location", "/v1/realtime/calls/rtc_abc")
			w.WriteHeader(http.StatusCreated)
			fmt.Fprint(w, "v=0\r\no=answer\r\n")
		case "/v1/live/sessions":
			w.Header().Set("Content-Type", "application/json")
			fmt.Fprint(w, `{"session":{"id":"live_123"},"transport":{"type":"webrtc","sdp":"v=0\r\no=live-answer\r\n"}}`)
		case "/v1/audio/transcriptions":
			w.Header().Set("Content-Type", "application/json")
			fmt.Fprint(w, `{"text":"halo dunia"}`)
		case "/v1/audio/speech":
			w.Header().Set("Content-Type", "audio/mpeg")
			fmt.Fprint(w, "ID3-fake-mp3")
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	t.Cleanup(f.Close)
	return f
}

func (f *fakeOpenAI) fields(path string) map[string]string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.got[path]
}

// testWAV is seconds of 16 kHz mono 16-bit silence.
func testWAV(seconds float64) []byte {
	n := int(seconds * 16000)
	b := make([]byte, 44+2*n)
	le := binary.LittleEndian
	copy(b, "RIFF")
	le.PutUint32(b[4:], uint32(36+2*n))
	copy(b[8:], "WAVEfmt ")
	le.PutUint32(b[16:], 16)
	le.PutUint16(b[20:], 1)
	le.PutUint16(b[22:], 1)
	le.PutUint32(b[24:], 16000)
	le.PutUint32(b[28:], 32000)
	le.PutUint16(b[32:], 2)
	le.PutUint16(b[34:], 16)
	copy(b[36:], "data")
	le.PutUint32(b[40:], uint32(2*n))
	return b
}

// voiceHub is a hub with an OpenAI provider on a fake OpenAI and the voice settings on it.
func voiceHub(t *testing.T, budget float64, voicePatch string) (*testHub, *fakeOpenAI, string) {
	h := newTestHub(t)
	h.setup()
	api := newFakeOpenAI(t)
	st, pv := h.do("POST", "/api/providers", map[string]any{"name": "OpenAI", "kind": "openai", "api": "responses",
		"baseUrl": api.URL + "/v1", "model": "gpt-5", "apiKey": providerKey, "budget": budget}, nil)
	if st != 201 {
		t.Fatalf("provider %d %v", st, pv)
	}
	id := pv["id"].(string)
	if _, err := h.srv.settings.Patch([]byte(`{"voice":{"assistant":true,"provider":"` + id + `",` + voicePatch + `}}`)); err != nil {
		t.Fatal(err)
	}
	return h, api, id
}

func noKey(t *testing.T, what string, b []byte) {
	t.Helper()
	if bytes.Contains(b, []byte(providerKey)) || bytes.Contains(b, []byte("SECRET")) {
		t.Fatalf("%s carries the key: %s", what, b)
	}
}

func TestVoiceRealtimeRelay(t *testing.T) {
	h, api, _ := voiceHub(t, 0, `"engine":"realtime","realtimeModel":"gpt-realtime-2.1-mini","openaiVoice":"cedar","language":"en"`)
	v := h.srv.voice.add("realtime")
	offer := "v=0\r\no=offer\r\n"
	st, body, hdr := h.doRaw("POST", "/api/voice/sessions/"+v.ID+"/realtime", "application/sdp", []byte(offer))
	if st != 200 || hdr.Get("Content-Type") != "application/sdp" || string(body) != "v=0\r\no=answer\r\n" {
		t.Fatalf("realtime %d %q %v", st, body, hdr)
	}
	got := api.fields("/v1/realtime/calls")
	if got["sdp"] != offer || api.headers["/v1/realtime/calls"] != "application/sdp|application/json" {
		t.Fatalf("multipart %v %q", got, api.headers["/v1/realtime/calls"])
	}
	var sess struct {
		Type         string  `json:"type"`
		Model        string  `json:"model"`
		Instructions *string `json:"instructions"`
		Audio        struct {
			Input struct {
				Transcription struct{ Model, Language string } `json:"transcription"`
				TurnDetection struct{ Type string }            `json:"turn_detection"`
			} `json:"input"`
			Output struct{ Voice string } `json:"output"`
		} `json:"audio"`
		Tools []struct {
			Type, Name, Description string
			Parameters              json.RawMessage
		} `json:"tools"`
		ToolChoice string `json:"tool_choice"`
	}
	if err := json.Unmarshal([]byte(got["session"]), &sess); err != nil {
		t.Fatalf("session %v %s", err, got["session"])
	}
	if sess.Type != "realtime" || sess.Model != "gpt-realtime-2.1-mini" || sess.ToolChoice != "auto" ||
		sess.Audio.Input.Transcription.Model != "gpt-4o-mini-transcribe" || sess.Audio.Input.Transcription.Language != "en" ||
		sess.Audio.Input.TurnDetection.Type != "semantic_vad" || sess.Audio.Output.Voice != "cedar" {
		t.Fatalf("session %s", got["session"])
	}
	if sess.Instructions == nil || *sess.Instructions != h.srv.voiceInstructions(v) || sess.Tools == nil {
		t.Fatalf("instructions/tools %s", got["session"])
	}
	specs := h.srv.voiceToolSpecs()
	if len(sess.Tools) != len(specs) {
		t.Fatalf("tools %d, want %d", len(sess.Tools), len(specs))
	}
	for i, sp := range specs {
		if tl := sess.Tools[i]; tl.Type != "function" || tl.Name != sp.Name || tl.Description != sp.Description || len(tl.Parameters) == 0 {
			t.Fatalf("tool %d %+v", i, tl)
		}
	}
	if v.relay.callID != "rtc_abc" {
		t.Fatalf("call id %q", v.relay.callID)
	}

	// OpenAI's refusal comes back as 502 with its message; not an SDP: 400; no session: 404
	st, body, _ = h.doRaw("POST", "/api/voice/sessions/"+v.ID+"/realtime", "application/sdp", []byte("v=0\r\nrefuse\r\n"))
	if st != 502 || !strings.Contains(string(body), "Invalid SDP offer") || !strings.Contains(string(body), "voice_upstream") {
		t.Fatalf("refused %d %s", st, body)
	}
	if st, body, _ = h.doRaw("POST", "/api/voice/sessions/"+v.ID+"/realtime", "application/sdp", []byte("hello")); st != 400 {
		t.Fatalf("not sdp %d %s", st, body)
	}
	if st, _, _ = h.doRaw("POST", "/api/voice/sessions/vs_gone/realtime", "application/sdp", []byte(offer)); st != 404 {
		t.Fatalf("no session %d", st)
	}

	// a wrong key: OpenAI's message without the key
	if st, res := h.do("PATCH", "/api/providers/"+h.srv.settings.View().Voice.Provider, map[string]any{"apiKey": "sk-wrong-key-123456"}, nil); st != 200 {
		t.Fatalf("patch key %d %v", st, res)
	}
	st, body, _ = h.doRaw("POST", "/api/voice/sessions/"+v.ID+"/realtime", "application/sdp", []byte(offer))
	if st != 502 || !strings.Contains(string(body), "Incorrect API key") {
		t.Fatalf("wrong key %d %s", st, body)
	}
	noKey(t, "error", body)
}

func TestVoiceLiveRelay(t *testing.T) {
	h, api, _ := voiceHub(t, 0, `"engine":"live","liveModel":"gpt-live-1.1"`)
	v := h.srv.voice.add("live")
	st, res := h.do("POST", "/api/voice/sessions/"+v.ID+"/live", map[string]any{"sdp": "v=0\r\no=offer\r\n"}, nil)
	if st != 200 || res["sdp"] != "v=0\r\no=live-answer\r\n" || res["liveSessionId"] != "live_123" {
		t.Fatalf("live %d %v", st, res)
	}
	var req struct {
		Session struct {
			Model        string  `json:"model"`
			Instructions *string `json:"instructions"`
			Delegation   struct{ Type string }
		}
		Transport struct{ Type, SDP string }
	}
	if err := json.Unmarshal([]byte(api.fields("/v1/live/sessions")["json"]), &req); err != nil ||
		req.Session.Model != "gpt-live-1.1" || req.Session.Instructions == nil || req.Session.Delegation.Type != "client" ||
		req.Transport.Type != "webrtc" || req.Transport.SDP != "v=0\r\no=offer\r\n" {
		t.Fatalf("live request %v %+v", err, req)
	}
}

func multipartAudio(t *testing.T, audio []byte, lang string) ([]byte, string) {
	var buf bytes.Buffer
	mw := multipart.NewWriter(&buf)
	fw, _ := mw.CreateFormFile("audio", "a.wav")
	_, _ = fw.Write(audio)
	if lang != "" {
		_ = mw.WriteField("language", lang)
	}
	_ = mw.Close()
	return buf.Bytes(), mw.FormDataContentType()
}

func TestVoiceSpeechThroughHub(t *testing.T) {
	h, api, id := voiceHub(t, 0, `"engine":"pipeline","listen":"openai","speak":"openai","openaiVoice":"marin"`)

	body, ct := multipartAudio(t, testWAV(1.5), "id")
	st, raw, _ := h.doRaw("POST", "/api/voice/stt", ct, body)
	var stt struct {
		Text    string
		Seconds float64
	}
	if err := json.Unmarshal(raw, &stt); st != 200 || err != nil || stt.Text != "halo dunia" || stt.Seconds != 1.5 {
		t.Fatalf("stt %d %s", st, raw)
	}
	f := api.fields("/v1/audio/transcriptions")
	if f["model"] != "gpt-4o-mini-transcribe" || f["language"] != "id" || len(f["file"]) != len(testWAV(1.5)) {
		t.Fatalf("transcription form %v", f["model"])
	}
	body, ct = multipartAudio(t, []byte("not a wav"), "id")
	if st, raw, _ = h.doRaw("POST", "/api/voice/stt", ct, body); st != 400 {
		t.Fatalf("not a wav %d %s", st, raw)
	}

	st, raw, hdr := h.doRaw("POST", "/api/voice/tts", "application/json", []byte(`{"text":"Halo, apa kabar?"}`))
	if st != 200 || hdr.Get("Content-Type") != "audio/mpeg" || string(raw) != "ID3-fake-mp3" {
		t.Fatalf("tts %d %s %v", st, raw, hdr)
	}
	var sp struct {
		Model, Voice, Input, Instructions string
		Format                            string `json:"response_format"`
	}
	if err := json.Unmarshal([]byte(api.fields("/v1/audio/speech")["json"]), &sp); err != nil || sp.Model != "gpt-4o-mini-tts" ||
		sp.Voice != "marin" || sp.Input != "Halo, apa kabar?" || sp.Instructions != "Speak naturally, warm and brief" || sp.Format != "mp3" {
		t.Fatalf("speech request %v %+v", err, sp)
	}
	if st, _, _ = h.doRaw("POST", "/api/voice/tts", "application/json", []byte(`{"text":"`+strings.Repeat("a", 601)+`"}`)); st != 400 {
		t.Fatalf("long text %d", st)
	}
	if st, _, _ = h.doRaw("POST", "/api/voice/tts", "application/json", []byte(`{"text":"hi","voice":"nobody"}`)); st != 400 {
		t.Fatalf("bad voice %d", st)
	}

	// both were recorded on the provider, priced by the hub
	var spend ProviderSpend
	h.getJSON("/api/providers/"+id+"/spend", &spend)
	want := 1.5/60*0.003 + 16.0/900*0.015
	if math.Abs(spend.Cost-want) > 1e-9 {
		t.Fatalf("spend %v, want %v (%+v)", spend.Cost, want, spend.ByModel)
	}

	// the engines the settings do not name refuse
	if _, err := h.srv.settings.Patch([]byte(`{"voice":{"listen":"browser","speak":"piper"}}`)); err != nil {
		t.Fatal(err)
	}
	body, ct = multipartAudio(t, testWAV(0.5), "")
	if st, raw, _ = h.doRaw("POST", "/api/voice/stt", ct, body); st != 409 || !strings.Contains(string(raw), "voice_engine_missing") {
		t.Fatalf("browser stt %d %s", st, raw)
	}
	if st, raw, _ = h.doRaw("POST", "/api/voice/tts", "application/json", []byte(`{"text":"hi"}`)); st != 409 && st != 200 {
		t.Fatalf("piper tts %d %s", st, raw) // 409 until Piper is installed
	}
}

func TestVoiceUsageAndBudget(t *testing.T) {
	h, _, id := voiceHub(t, 0.10, `"engine":"live"`)
	v := h.srv.voice.add("live")

	// a hidden run's tokens on the same ledger keep being priced from tokens (none here: unpriced)
	h.srv.noteProviderRun(id, "gpt-5", "planner", usage.Tokens{Input: 1000})

	st, res := h.do("POST", "/api/voice/sessions/"+v.ID+"/usage", map[string]any{"engine": "live", "model": "gpt-live-1.1", "seconds": 60, "standbySeconds": 60}, nil)
	if st != 200 || res["ok"] != true || math.Abs(res["monthCost"].(float64)-0.07) > 1e-9 {
		t.Fatalf("usage %d %v", st, res)
	}
	st, status := h.do("GET", "/api/voice", nil, nil)
	if st != 200 || status["ready"].(map[string]any)["live"] != true || math.Abs(status["monthCost"].(float64)-0.07) > 1e-9 || status["budget"] != 0.1 ||
		len(status["missing"].([]any)) != 0 || status["local"].(map[string]any)["piper"] == nil {
		t.Fatalf("status %d %v", st, status)
	}
	for _, bad := range []map[string]any{
		{"engine": "x", "model": "gpt-live-1"},
		{"engine": "live", "model": ""},
		{"engine": "live", "model": "gpt-live-1", "seconds": -1},
		{"engine": "realtime", "model": "gpt-realtime", "tokens": map[string]any{"audioIn": -5}},
	} {
		if st, _ := h.do("POST", "/api/voice/sessions/"+v.ID+"/usage", bad, nil); st != 400 {
			t.Fatalf("%v: %d", bad, st)
		}
	}

	// realtime tokens: audio in 100k (20k cached), audio out 50k on the mini table
	st, res = h.do("POST", "/api/voice/sessions/"+v.ID+"/usage", map[string]any{"engine": "realtime", "model": "gpt-realtime-2.1-mini",
		"tokens": map[string]any{"audioIn": 100_000, "audioInCached": 20_000, "audioOut": 50_000}}, nil)
	want := 0.07 + (80_000*10+20_000*0.30+50_000*20)/1e6
	if st != 200 || math.Abs(res["monthCost"].(float64)-want) > 1e-9 {
		t.Fatalf("realtime usage %d %v, want %v", st, res, want)
	}
	var spend ProviderSpend
	h.getJSON("/api/providers/"+id+"/spend", &spend)
	if math.Abs(spend.Cost-want) > 1e-9 || len(spend.Unpriced) != 1 || spend.Unpriced[0] != "gpt-5" || spend.Tokens.Input != 1000+80_000 || spend.Tokens.CacheRead != 20_000 {
		t.Fatalf("spend %+v", spend)
	}

	// the budget is spent: realtime and live refuse with 402, the status says so
	if err := h.srv.voiceBudgetCheck(); err == nil || !strings.Contains(err.Error(), "spent") {
		t.Fatalf("budget check %v", err)
	}
	st, body, _ := h.doRaw("POST", "/api/voice/sessions/"+v.ID+"/realtime", "application/sdp", []byte("v=0\r\n"))
	if st != 402 || !strings.Contains(string(body), "voice_budget") {
		t.Fatalf("realtime over budget %d %s", st, body)
	}
	if st, res = h.do("POST", "/api/voice/sessions/"+v.ID+"/live", map[string]any{"sdp": "v=0\r\n"}, nil); st != 402 || res["code"] != "voice_budget" {
		t.Fatalf("live over budget %d %v", st, res)
	}
	_, status = h.do("GET", "/api/voice", nil, nil)
	if status["ready"].(map[string]any)["live"] != false || len(status["missing"].([]any)) != 1 {
		t.Fatalf("status over budget %v", status)
	}

	// no provider: nothing to check against, the paid engines say what they miss
	if _, err := h.srv.settings.Patch([]byte(`{"voice":{"provider":""}}`)); err != nil {
		t.Fatal(err)
	}
	_, status = h.do("GET", "/api/voice", nil, nil)
	if m := status["missing"].([]any); len(m) != 1 || m[0] != "an OpenAI provider" || status["monthCost"] != 0.0 {
		t.Fatalf("no provider %v", status)
	}
	if st, res = h.do("POST", "/api/voice/sessions/"+v.ID+"/live", map[string]any{"sdp": "v=0\r\n"}, nil); st != 409 || res["code"] != "voice_engine_missing" {
		t.Fatalf("live without provider %d %v", st, res)
	}
}
