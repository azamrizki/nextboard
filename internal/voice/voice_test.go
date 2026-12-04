package voice

import (
	"context"
	"encoding/binary"
	"errors"
	"io"
	"math"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func near(a, b float64) bool { return math.Abs(a-b) < 1e-9 }

func TestPrice(t *testing.T) {
	for _, c := range []struct {
		name  string
		model string
		u     Usage
		own   *ProviderPrice
		want  float64
	}{
		{"realtime mini", "gpt-realtime-2.1-mini", Usage{Tokens: &Tokens{AudioIn: 1_000_000, AudioInCached: 500_000, AudioOut: 1_000_000, TextIn: 1_000_000, TextOut: 1_000_000}},
			nil, 0.5*10 + 0.5*0.30 + 20 + 0.60 + 2.40},
		{"realtime full, dated", "gpt-realtime-2025-08-28", Usage{Tokens: &Tokens{AudioIn: 1_000_000, AudioOut: 500_000}}, nil, 32 + 32},
		{"text cached", "gpt-realtime-2", Usage{Tokens: &Tokens{TextIn: 1_000_000, TextInCached: 1_000_000}}, nil, 0.40},
		{"cached above input is clamped", "gpt-realtime-mini", Usage{Tokens: &Tokens{AudioIn: 100, AudioInCached: 1_000_000}}, nil, 100 * 0.30 / 1e6},
		{"own price wins", "gpt-realtime-mini", Usage{Tokens: &Tokens{AudioIn: 1_000_000, AudioInCached: 200_000, AudioOut: 1_000_000}},
			&ProviderPrice{Input: 1, Output: 2, CacheRead: 0.5}, 0.8 + 0.1 + 2},
		{"own price without cache price", "x-model", Usage{Tokens: &Tokens{TextIn: 1_000_000, TextInCached: 1_000_000}}, &ProviderPrice{Input: 3}, 3},
		{"live", "gpt-live-1.1", Usage{Seconds: 120, StandbySeconds: 60}, nil, 0.10 + 0.02},
		{"live ignores own token price", "gpt-live-1", Usage{Seconds: 60}, &ProviderPrice{Input: 100}, 0.05},
		{"transcribe", TranscribeModel, Usage{Seconds: 60}, nil, 0.003},
		{"transcribe sttSeconds", TranscribeModel, Usage{STTSeconds: 30}, nil, 0.0015},
		{"tts", SpeechModel, Usage{TTSChars: 1800}, nil, 0.03},
		{"pipeline extras", "anything", Usage{STTSeconds: 60, TTSChars: 900}, nil, 0.003 + 0.015},
		{"unknown model", "gpt-9", Usage{Tokens: &Tokens{AudioIn: 1_000_000}, Seconds: 60}, nil, 0},
		{"negative is nothing", "gpt-live-1", Usage{Seconds: -60, TTSChars: -5}, nil, 0},
	} {
		if got := Price(c.model, c.u, c.own); !near(got, c.want) {
			t.Errorf("%s: %v, want %v", c.name, got, c.want)
		}
	}
	if !Known("gpt-realtime-mini-2025-10-06") || !Known("gpt-live-1") || Known("gpt-4o") {
		t.Fatal("Known")
	}
}

// wav builds a 16-bit PCM WAV of n samples, with an extra chunk before the data.
func wav(rate, channels, n int, dataSize uint32) []byte {
	le := binary.LittleEndian
	b := []byte("RIFF\x00\x00\x00\x00WAVE")
	fmtc := make([]byte, 24)
	copy(fmtc, "fmt ")
	le.PutUint32(fmtc[4:], 16)
	le.PutUint16(fmtc[8:], 1)
	le.PutUint16(fmtc[10:], uint16(channels))
	le.PutUint32(fmtc[12:], uint32(rate))
	le.PutUint32(fmtc[16:], uint32(rate*channels*2))
	le.PutUint16(fmtc[20:], uint16(channels*2))
	le.PutUint16(fmtc[22:], 16)
	b = append(b, fmtc...)
	b = append(b, []byte("LIST\x03\x00\x00\x00abc\x00")...) // odd size, padded
	data := make([]byte, 8+n*channels*2)
	copy(data, "data")
	le.PutUint32(data[4:], dataSize)
	b = append(b, data...)
	le.PutUint32(b[4:], uint32(len(b)-8))
	return b
}

func TestWAVDuration(t *testing.T) {
	info, err := WAVDuration(wav(16000, 1, 32000, 64000))
	if err != nil || !near(info.Seconds, 2) || info.SampleRate != 16000 || info.Channels != 1 || info.Bits != 16 {
		t.Fatalf("%+v %v", info, err)
	}
	// streaming recorders leave the size unknown: what is there counts
	if info, err := WAVDuration(wav(8000, 2, 8000, 0xFFFFFFFF)); err != nil || !near(info.Seconds, 1) {
		t.Fatalf("unknown size %+v %v", info, err)
	}
	if info, err := WAVDuration(wav(16000, 1, 1600, 1<<30)); err != nil || !near(info.Seconds, 0.1) {
		t.Fatalf("size past the end %+v %v", info, err)
	}
	for _, b := range [][]byte{nil, []byte("RIFF....WAVX"), []byte("ID3\x03 an mp3 file"), wav(16000, 1, 10, 20)[:30]} {
		if _, err := WAVDuration(b); !errors.Is(err, ErrNotWAV) {
			t.Fatalf("%q: %v", b, err)
		}
	}
}

func TestClient(t *testing.T) {
	const key = "sk-test-SECRET-abcdef0123"
	var gotSDP, gotSession, gotSDPType string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer "+key {
			w.WriteHeader(401)
			_, _ = io.WriteString(w, `{"error":{"message":"Incorrect API key provided: `+key+`. And sk-abcd****wxyz."}}`)
			return
		}
		switch r.URL.Path {
		case "/v1/realtime/calls":
			mr, err := r.MultipartReader()
			if err != nil {
				t.Error(err)
				return
			}
			for {
				p, err := mr.NextPart()
				if err != nil {
					break
				}
				b, _ := io.ReadAll(p)
				switch p.FormName() {
				case "sdp":
					gotSDP, gotSDPType = string(b), p.Header.Get("Content-Type")
				case "session":
					gotSession = string(b)
				}
			}
			w.Header().Set("Location", "/v1/realtime/calls/rtc_123")
			w.WriteHeader(201)
			_, _ = io.WriteString(w, "v=0\r\nanswer\r\n")
		case "/v1/audio/transcriptions":
			if err := r.ParseMultipartForm(1 << 20); err != nil || r.FormValue("model") != TranscribeModel || r.FormValue("language") != "id" {
				w.WriteHeader(400)
				_, _ = io.WriteString(w, `{"error":{"message":"bad form"}}`)
				return
			}
			_, _ = io.WriteString(w, `{"text":" halo "}`)
		default:
			w.WriteHeader(404)
		}
	}))
	defer srv.Close()
	c := &Client{BaseURL: srv.URL + "/v1/", Key: key}
	ans, id, err := c.RealtimeCall(context.Background(), "v=0\r\noffer\r\n", map[string]string{"type": "realtime"})
	if err != nil || ans != "v=0\r\nanswer\r\n" || id != "rtc_123" || gotSDP != "v=0\r\noffer\r\n" || gotSDPType != "application/sdp" || gotSession != `{"type":"realtime"}` {
		t.Fatalf("%q %q %v / %q %q %q", ans, id, err, gotSDP, gotSDPType, gotSession)
	}
	if txt, err := c.Transcribe(context.Background(), []byte("RIFF"), "a.wav", TranscribeModel, "id"); err != nil || txt != "halo" {
		t.Fatalf("%q %v", txt, err)
	}
	// a wrong key: OpenAI's message, without any key in it
	bad := &Client{BaseURL: srv.URL + "/v1", Key: "sk-wrong-0123456789"}
	_, err = bad.Speech(context.Background(), SpeechRequest{Model: SpeechModel})
	var ae *APIError
	if !errors.As(err, &ae) || ae.Status != 401 || !strings.Contains(ae.Message, "Incorrect API key") ||
		strings.Contains(ae.Message, key) || strings.Contains(ae.Message, "sk-wrong") || strings.Contains(ae.Message, "wxyz") {
		t.Fatalf("%v", err)
	}
}
