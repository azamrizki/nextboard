package server

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os/exec"
	"strings"
	"testing"
	"time"

	voicelocal "github.com/azamrizki/nextboard/internal/voice/local"
)

// voiceLocalFiles serves a fake Piper release and voice; a request for the voice's config waits
// on hold until it is closed.
func voiceLocalFiles(t *testing.T, hold chan struct{}) (*httptest.Server, *voicelocal.Sources) {
	t.Helper()
	var buf bytes.Buffer
	gz := gzip.NewWriter(&buf)
	tw := tar.NewWriter(gz)
	for _, e := range []struct {
		name, body string
		typ        byte
	}{
		{"piper/", "", tar.TypeDir},
		{"piper/piper", "#!/bin/false\n", tar.TypeReg},
		{"piper/espeak-ng-data/", "", tar.TypeDir},
	} {
		_ = tw.WriteHeader(&tar.Header{Name: e.name, Typeflag: e.typ, Mode: 0o755, Size: int64(len(e.body))})
		_, _ = tw.Write([]byte(e.body))
	}
	_ = tw.Close()
	_ = gz.Close()
	files := map[string][]byte{
		"/piper.tar.gz": buf.Bytes(),
		"/v.onnx":       bytes.Repeat([]byte("m"), 300<<10),
		"/v.onnx.json":  []byte(`{}`),
	}
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/v.onnx.json" && hold != nil {
			select {
			case <-hold:
			case <-r.Context().Done():
				return
			}
		}
		b, ok := files[r.URL.Path]
		if !ok {
			http.NotFound(w, r)
			return
		}
		_, _ = w.Write(b)
	}))
	t.Cleanup(ts.Close)
	file := func(path, name string) voicelocal.File {
		sum := sha256.Sum256(files[path])
		return voicelocal.File{Name: name, URL: ts.URL + path, SHA256: hex.EncodeToString(sum[:]), Size: int64(len(files[path]))}
	}
	return ts, &voicelocal.Sources{
		PiperVersion: "test",
		PiperArchive: map[string]voicelocal.File{"amd64": file("/piper.tar.gz", "piper.tar.gz")},
		PiperVoices: map[string]voicelocal.Voice{"id_ID-test-medium": {
			Model: file("/v.onnx", "id_ID-test-medium.onnx"), Config: file("/v.onnx.json", "id_ID-test-medium.onnx.json"),
		}},
		WhisperVersion: "test",
	}
}

func useVoiceLocal(t *testing.T, h *testHub, ts *httptest.Server, src *voicelocal.Sources, platform string) {
	t.Helper()
	m := h.srv.newVoiceLocal(voicelocal.Config{
		Dir: t.TempDir(), Sources: src, Hosts: []string{strings.TrimPrefix(ts.URL, "http://")}, Platform: platform,
		// "piper" answers with a WAV header and silence
		Command: func(ctx context.Context, _ string, _ ...string) *exec.Cmd {
			return exec.CommandContext(ctx, "sh", "-c", "cat >/dev/null; printf RIFF; head -c 60 /dev/zero")
		},
	})
	old := h.srv.voiceLocal
	h.srv.voiceLocal = m
	old.Close()
	t.Cleanup(m.Close)
}

func voiceLocalState(t *testing.T, h *testHub, engine string) map[string]any {
	t.Helper()
	code, body := h.do("GET", "/api/voice", nil, nil)
	if code != http.StatusOK {
		t.Fatalf("GET /api/voice: %d %v", code, body)
	}
	local, _ := body["local"].(map[string]any)
	st, _ := local[engine].(map[string]any)
	if st == nil {
		t.Fatalf("no local.%s in %v", engine, body)
	}
	return st
}

func TestVoiceLocalEndpoints(t *testing.T) {
	h := newTestHub(t)
	h.setup()
	hold := make(chan struct{})
	ts, src := voiceLocalFiles(t, hold)
	useVoiceLocal(t, h, ts, src, "linux/amd64")
	sub := h.srv.events.Subscribe("voiceLocal")
	defer h.srv.events.Unsubscribe(sub)
	ctx := context.Background()

	if code, _ := h.do("POST", "/api/voice/local/espeak/install", nil, nil); code != http.StatusNotFound {
		t.Errorf("unknown engine install: %d", code)
	}
	if code, _ := h.do("DELETE", "/api/voice/local/espeak", nil, nil); code != http.StatusNotFound {
		t.Errorf("unknown engine delete: %d", code)
	}
	if st := voiceLocalState(t, h, "piper"); st["state"] != "absent" {
		t.Errorf("before: %v", st)
	}
	if _, err := h.srv.voiceLocalSpeak(ctx, "halo", "id_ID-test-medium"); !errors.Is(err, errVoiceLocalMissing) {
		t.Errorf("speak before install: %v", err)
	}
	if _, _, err := h.srv.voiceLocalTranscribe(ctx, []byte("RIFF"), "id"); !errors.Is(err, errVoiceLocalMissing) {
		t.Errorf("transcribe before install: %v", err)
	}

	code, body := h.do("POST", "/api/voice/local/piper/install", nil, nil)
	if code != http.StatusAccepted || body["state"] != "installing" {
		t.Fatalf("install: %d %v", code, body)
	}
	if code, body := h.do("DELETE", "/api/voice/local/piper", nil, nil); code != http.StatusConflict || body["code"] != "voice_installing" {
		t.Errorf("delete while installing: %d %v", code, body)
	}
	if st := voiceLocalState(t, h, "piper"); st["state"] != "installing" {
		t.Errorf("while installing: %v", st)
	}
	close(hold)
	deadline := time.Now().Add(10 * time.Second)
	for voiceLocalState(t, h, "piper")["state"] == "installing" && time.Now().Before(deadline) {
		time.Sleep(20 * time.Millisecond)
	}
	st := voiceLocalState(t, h, "piper")
	if st["state"] != "ready" || st["sizeMB"] == nil {
		t.Fatalf("after install: %v", st)
	}
	// the events said so too
	sawReady := false
	for !sawReady {
		select {
		case msg := <-sub.C:
			var ev map[string]any
			_ = json.Unmarshal(msg, &ev)
			if ev["engine"] != "piper" {
				t.Errorf("event: %s", msg)
			}
			sawReady = ev["state"] == "ready"
		case <-time.After(2 * time.Second):
			t.Fatal("no ready event")
		}
	}
	if code, body := h.do("POST", "/api/voice/local/piper/install", nil, nil); code != http.StatusOK || body["state"] != "ready" {
		t.Errorf("install again: %d %v", code, body)
	}

	wav, err := h.srv.voiceLocalSpeak(ctx, "halo", "id_ID-test-medium")
	if err != nil || !bytes.HasPrefix(wav, []byte("RIFF")) {
		t.Errorf("speak: %q %v", wav, err)
	}
	if _, err := h.srv.voiceLocalSpeak(ctx, "halo", "en_US-lessac-medium"); err == nil || errors.Is(err, errVoiceLocalMissing) {
		t.Errorf("a voice not installed: %v", err)
	}

	if code, _ := h.do("DELETE", "/api/voice/local/piper", nil, nil); code != http.StatusOK {
		t.Errorf("delete: %d", code)
	}
	if st := voiceLocalState(t, h, "piper"); st["state"] != "absent" {
		t.Errorf("after delete: %v", st)
	}
	if _, err := h.srv.voiceLocalSpeak(ctx, "halo", "id_ID-test-medium"); !errors.Is(err, errVoiceLocalMissing) {
		t.Errorf("speak after delete: %v", err)
	}
}

func TestVoiceLocalUnsupportedPlatform(t *testing.T) {
	h := newTestHub(t)
	h.setup()
	ts, src := voiceLocalFiles(t, nil)
	useVoiceLocal(t, h, ts, src, "darwin/arm64")
	for _, e := range []string{"piper", "whisper"} {
		code, body := h.do("POST", "/api/voice/local/"+e+"/install", nil, nil)
		if msg, _ := body["error"].(string); code != http.StatusNotImplemented || !strings.Contains(msg, "Linux") {
			t.Errorf("%s: %d %v", e, code, body)
		}
	}
}

// The engines the assistant's settings use install by themselves once the hub runs: not while
// the assistant is off, then as soon as it is on with speak "piper".
func TestVoiceLocalAutoInstall(t *testing.T) {
	h := newTestHub(t)
	h.setup()
	ts, src := voiceLocalFiles(t, nil)
	useVoiceLocal(t, h, ts, src, "linux/amd64")
	// a hub under test never downloads by itself
	if code, b := h.do("PATCH", "/api/settings", map[string]any{"voice": map[string]any{"assistant": true, "listen": "browser"}}, nil); code != 200 {
		t.Fatalf("settings %d %v", code, b)
	}
	time.Sleep(200 * time.Millisecond)
	if st := voiceLocalState(t, h, "piper"); st["state"] != "absent" {
		t.Fatalf("installed without Run: %v", st)
	}

	h.srv.voiceAuto.on.Store(true)
	h.do("PATCH", "/api/settings", map[string]any{"voice": map[string]any{"assistant": false}}, nil)
	time.Sleep(200 * time.Millisecond)
	if st := voiceLocalState(t, h, "piper"); st["state"] != "absent" {
		t.Fatalf("installed with the assistant off: %v", st)
	}
	h.do("PATCH", "/api/settings", map[string]any{"voice": map[string]any{"assistant": true}}, nil)
	end := time.Now().Add(15 * time.Second)
	for voiceLocalState(t, h, "piper")["state"] != "ready" {
		if time.Now().After(end) {
			t.Fatalf("piper: %v", voiceLocalState(t, h, "piper"))
		}
		time.Sleep(50 * time.Millisecond)
	}
	// whisper was not asked for (listen "browser")
	if st := voiceLocalState(t, h, "whisper"); st["state"] != "absent" {
		t.Fatalf("whisper: %v", st)
	}
}

// Speech that needs an engine still installing says so, not "not installed".
func TestVoiceLocalMissingSaysWhy(t *testing.T) {
	h := newTestHub(t)
	h.setup()
	hold := make(chan struct{})
	ts, src := voiceLocalFiles(t, hold)
	useVoiceLocal(t, h, ts, src, "linux/amd64")
	if got := h.srv.voiceLocalMissing("piper", "Piper"); !strings.Contains(got, "not installed") {
		t.Fatalf("absent: %q", got)
	}
	if code, _ := h.do("POST", "/api/voice/local/piper/install", nil, nil); code != http.StatusAccepted {
		t.Fatalf("install %d", code)
	}
	if got := h.srv.voiceLocalMissing("piper", "Piper"); !strings.Contains(got, "still being installed") {
		t.Fatalf("installing: %q", got)
	}
	close(hold)
}
