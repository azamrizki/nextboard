// Package voice holds the voice assistant's pure parts (docs/API-voice.md): what OpenAI's speech
// models cost, the length of a WAV recording, and a small client of OpenAI's speech endpoints.
package voice

import (
	"math"
	"regexp"
	"strings"
)

// Tokens is a realtime model's usage, as the browser sums it from `response.done`. AudioIn and
// TextIn count every input token, cached ones included (OpenAI's input_token_details); the
// Cached fields say how many of them were read from the cache.
type Tokens struct {
	AudioIn       int64 `json:"audioIn"`
	AudioInCached int64 `json:"audioInCached"`
	AudioOut      int64 `json:"audioOut"`
	TextIn        int64 `json:"textIn"`
	TextInCached  int64 `json:"textInCached"`
	TextOut       int64 `json:"textOut"`
}

// Split gives the input that was not read from the cache (fresh), the input that was (cached)
// and the output (out), audio and text together.
func (t Tokens) Split() (fresh, cached, out int64) {
	ac := min(max(t.AudioInCached, 0), max(t.AudioIn, 0))
	tc := min(max(t.TextInCached, 0), max(t.TextIn, 0))
	return max(t.AudioIn, 0) - ac + max(t.TextIn, 0) - tc, ac + tc, max(t.AudioOut, 0) + max(t.TextOut, 0)
}

// Usage is what one voice session (or one call through the hub) used (§3.3).
type Usage struct {
	Engine         string  `json:"engine"`
	Model          string  `json:"model"`
	Seconds        float64 `json:"seconds,omitempty"`        // live: active seconds
	StandbySeconds float64 `json:"standbySeconds,omitempty"` // live: standby seconds
	Tokens         *Tokens `json:"tokens,omitempty"`         // realtime
	TTSChars       int     `json:"ttsChars,omitempty"`       // gpt-4o-mini-tts
	STTSeconds     float64 `json:"sttSeconds,omitempty"`     // gpt-4o-mini-transcribe
}

// ProviderPrice is a provider's own price of a model, USD per 1M tokens.
type ProviderPrice struct {
	Input, Output, CacheRead float64
}

// tokenPrice is USD per 1M tokens.
type tokenPrice struct {
	AudioIn, Cached, AudioOut, TextIn, TextOut float64
}

// The models of §6.
const (
	TranscribeModel = "gpt-4o-mini-transcribe"
	SpeechModel     = "gpt-4o-mini-tts"

	transcribePerMinute = 0.003
	speechPerMinute     = 0.015
	speechCharsMinute   = 900 // characters in a minute of speech
	livePerMinute       = 0.05
	liveStandbyMinute   = 0.02
)

var (
	realtimeFull = tokenPrice{AudioIn: 32, Cached: 0.40, AudioOut: 64, TextIn: 4, TextOut: 24}
	realtimeMini = tokenPrice{AudioIn: 10, Cached: 0.30, AudioOut: 20, TextIn: 0.60, TextOut: 2.40}

	tokenModels = map[string]tokenPrice{
		"gpt-realtime-2.1": realtimeFull, "gpt-realtime-2": realtimeFull, "gpt-realtime": realtimeFull,
		"gpt-realtime-2.1-mini": realtimeMini, "gpt-realtime-mini": realtimeMini,
	}
	liveModels = map[string]bool{"gpt-live-1.1": true, "gpt-live-1": true}

	datedRe = regexp.MustCompile(`-\d{4}-\d{2}-\d{2}$`)
)

// baseModel is a model's name without a date snapshot (gpt-realtime-mini-2025-10-06).
func baseModel(m string) string {
	m = strings.ToLower(strings.TrimSpace(m))
	if i := strings.LastIndex(m, "/"); i >= 0 {
		m = m[i+1:]
	}
	return datedRe.ReplaceAllString(m, "")
}

// Known reports whether the table of §6 prices model.
func Known(model string) bool {
	b := baseModel(model)
	_, tok := tokenModels[b]
	return tok || liveModels[b] || b == TranscribeModel || b == SpeechModel
}

// Price is what u cost in US dollars. A provider's own price of the model (own, nil = none) wins
// over the table for tokens; the per-minute and per-character parts always use the table.
// A model the table does not know costs nothing for its tokens or minutes.
func Price(model string, u Usage, own *ProviderPrice) float64 {
	b := baseModel(model)
	var cost float64
	if u.Tokens != nil {
		fresh, cached, out := u.Tokens.Split()
		switch tp, ok := tokenModels[b]; {
		case own != nil:
			cr := own.CacheRead
			if cr == 0 {
				cr = own.Input
			}
			cost += (float64(fresh)*own.Input + float64(cached)*cr + float64(out)*own.Output) / 1e6
		case ok:
			t := *u.Tokens
			ac := min(max(t.AudioInCached, 0), max(t.AudioIn, 0))
			tc := min(max(t.TextInCached, 0), max(t.TextIn, 0))
			cost += (float64(max(t.AudioIn, 0)-ac)*tp.AudioIn + float64(ac+tc)*tp.Cached +
				float64(max(t.AudioOut, 0))*tp.AudioOut + float64(max(t.TextIn, 0)-tc)*tp.TextIn +
				float64(max(t.TextOut, 0))*tp.TextOut) / 1e6
		}
	}
	if liveModels[b] {
		cost += pos(u.Seconds)/60*livePerMinute + pos(u.StandbySeconds)/60*liveStandbyMinute
	}
	stt := pos(u.STTSeconds)
	if b == TranscribeModel {
		stt += pos(u.Seconds)
	}
	// the pipeline's speech through OpenAI is priced whatever model it is reported with
	cost += TranscribeCost(stt) + SpeechCost(u.TTSChars)
	return cost
}

// TranscribeCost is what gpt-4o-mini-transcribe costs for seconds of audio.
func TranscribeCost(seconds float64) float64 { return pos(seconds) / 60 * transcribePerMinute }

// SpeechCost is what gpt-4o-mini-tts costs for chars characters (≈ 900 a minute).
func SpeechCost(chars int) float64 {
	return float64(max(chars, 0)) / speechCharsMinute * speechPerMinute
}

func pos(f float64) float64 {
	if f > 0 && !math.IsInf(f, 0) {
		return f
	}
	return 0
}
