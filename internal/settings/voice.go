package settings

// Voice is the spoken assistant's section (docs/API-voice.md §2), a beta that is off by default.
// The older push-to-talk and dictation keep their preferences in the browser.
type Voice struct {
	// Assistant turns the beta on.
	Assistant bool `json:"assistant"`
	// Engine is how a turn is heard, thought and spoken (VoiceEngines).
	Engine string `json:"engine"`
	// Listen and Speak are the pipeline engine's ears and mouth (VoiceListen, VoiceSpeak).
	Listen string `json:"listen"`
	Speak  string `json:"speak"`
	// BrainModel is the voice NextCode chat's model; "" = NextCode's default.
	BrainModel string `json:"brainModel"`
	// Provider is the OpenAI API provider (ap_…) the paid engines run on; "" = none.
	Provider      string `json:"provider"`
	RealtimeModel string `json:"realtimeModel"`
	LiveModel     string `json:"liveModel"`
	OpenAIVoice   string `json:"openaiVoice"`
	PiperVoice    string `json:"piperVoice"`
	// Language the assistant speaks and hears (LeadLanguages keys, without "").
	Language string `json:"language"`
	// IdleCloseSec: a session closes after this long without speech (30–900).
	IdleCloseSec int `json:"idleCloseSec"`
	// What the assistant may do without asking "ya?" first.
	AllowSend  bool `json:"allowSend"`
	AllowOpen  bool `json:"allowOpen"`
	AllowRisky bool `json:"allowRisky"`
}

var (
	VoiceEngines      = map[string]bool{"pipeline": true, "realtime": true, "live": true}
	VoiceListen       = map[string]bool{"browser": true, "openai": true, "whisper": true}
	VoiceSpeak        = map[string]bool{"browser": true, "piper": true, "openai": true}
	VoiceOpenAIVoices = map[string]bool{"alloy": true, "ash": true, "ballad": true, "coral": true, "echo": true,
		"sage": true, "shimmer": true, "verse": true, "marin": true, "cedar": true}
)

func defaultVoice() Voice {
	// whisper and piper: free and private, installed on the hub by themselves once in use
	return Voice{Engine: "pipeline", Listen: "whisper", Speak: "piper", BrainModel: "haiku",
		RealtimeModel: "gpt-realtime-2.1-mini", LiveModel: "gpt-live-1.1", OpenAIVoice: "marin",
		PiperVoice: "id_ID-news_tts-medium", Language: "id", IdleCloseSec: 120, AllowSend: true, AllowOpen: true}
}

// NeedsProvider reports whether the chosen engines call OpenAI.
func (v Voice) NeedsProvider() bool {
	return v.Engine == "realtime" || v.Engine == "live" ||
		(v.Engine == "pipeline" && (v.Listen == "openai" || v.Speak == "openai"))
}

func validateVoice(v *Voice) error {
	switch {
	case !VoiceEngines[v.Engine]:
		return badSetting("voice.engine: pipeline, realtime or live")
	case !VoiceListen[v.Listen]:
		return badSetting("voice.listen: browser, openai or whisper")
	case !VoiceSpeak[v.Speak]:
		return badSetting("voice.speak: browser, piper or openai")
	case v.BrainModel != "" && !modelRe.MatchString(v.BrainModel):
		return badSetting("voice.brainModel is not a model name")
	case v.Provider != "" && !providerRe.MatchString(v.Provider):
		return badSetting("voice.provider must be the id of an API provider")
	case !modelRe.MatchString(v.RealtimeModel):
		return badSetting("voice.realtimeModel is not a model name")
	case !modelRe.MatchString(v.LiveModel):
		return badSetting("voice.liveModel is not a model name")
	case !VoiceOpenAIVoices[v.OpenAIVoice]:
		return badSetting("voice.openaiVoice: alloy, ash, ballad, coral, echo, sage, shimmer, verse, marin or cedar")
	case !piperVoiceRe.MatchString(v.PiperVoice):
		return badSetting("voice.piperVoice: a Piper voice name such as id_ID-news_tts-medium")
	case v.Language != "id" && v.Language != "en":
		return badSetting(`voice.language: "id" or "en"`)
	case v.IdleCloseSec < 30 || v.IdleCloseSec > 900:
		return badSetting("voice.idleCloseSec: 30 to 900 seconds")
	}
	return nil
}
