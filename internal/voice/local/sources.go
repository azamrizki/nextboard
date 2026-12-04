package local

// The pinned downloads of the local speech engines (docs/API-voice.md §3.6). Every file is
// checked against its SHA-256 before it is used; a file that changed upstream fails the install.

// File is one download.
type File struct {
	Name   string // the file name it is saved under
	URL    string
	SHA256 string // hex
	Size   int64  // bytes; a download larger than this fails
}

// Voice is one Piper voice: the model and its config.
type Voice struct {
	Model, Config File
}

// Sources are what the engines are made from. Tests replace them.
type Sources struct {
	PiperVersion string
	// PiperArchive by GOARCH.
	PiperArchive map[string]File
	// PiperVoices by voice name (settings.voice.piperVoice).
	PiperVoices map[string]Voice

	WhisperVersion string
	WhisperSource  File // the tag's source tarball
	WhisperModel   File
}

const (
	piperRelease = "https://github.com/rhasspy/piper/releases/download/2023.11.14-2/"
	piperVoices  = "https://huggingface.co/rhasspy/piper-voices/resolve/main/"
)

// DefaultSources are the pinned releases.
func DefaultSources() Sources {
	return Sources{
		PiperVersion: "2023.11.14-2",
		PiperArchive: map[string]File{
			"amd64": {Name: "piper.tar.gz", URL: piperRelease + "piper_linux_x86_64.tar.gz",
				SHA256: "a50cb45f355b7af1f6d758c1b360717877ba0a398cc8cbe6d2a7a3a26e225992", Size: 26460462},
			"arm64": {Name: "piper.tar.gz", URL: piperRelease + "piper_linux_aarch64.tar.gz",
				SHA256: "fea0fd2d87c54dbc7078d0f878289f404bd4d6eea6e7444a77835d1537ab88eb", Size: 26004717},
		},
		PiperVoices: map[string]Voice{
			"id_ID-news_tts-medium": {
				Model: File{Name: "id_ID-news_tts-medium.onnx", URL: piperVoices + "id/id_ID/news_tts/medium/id_ID-news_tts-medium.onnx",
					SHA256: "ed8f02aa593f7af6b19acbdb8142e0da0dd72f46194eb33d38e0eb10a52597e8", Size: 62950044},
				Config: File{Name: "id_ID-news_tts-medium.onnx.json", URL: piperVoices + "id/id_ID/news_tts/medium/id_ID-news_tts-medium.onnx.json",
					SHA256: "1ef677072668a5e172e0759b1d3871f129009d1167f093325a17607f7add5ad7", Size: 5050},
			},
			"en_US-lessac-medium": {
				Model: File{Name: "en_US-lessac-medium.onnx", URL: piperVoices + "en/en_US/lessac/medium/en_US-lessac-medium.onnx",
					SHA256: "5efe09e69902187827af646e1a6e9d269dee769f9877d17b16b1b46eeaaf019f", Size: 63201294},
				Config: File{Name: "en_US-lessac-medium.onnx.json", URL: piperVoices + "en/en_US/lessac/medium/en_US-lessac-medium.onnx.json",
					SHA256: "efe19c417bed055f2d69908248c6ba650fa135bc868b0e6abb3da181dab690a0", Size: 4885},
			},
		},

		WhisperVersion: "v1.9.6+small-q5_1",
		WhisperSource: File{Name: "whisper.cpp.tar.gz", URL: "https://codeload.github.com/ggml-org/whisper.cpp/tar.gz/refs/tags/v1.9.6",
			SHA256: "7ab15dc88022d2425ad94dcffd8abbf1b6d7018089b4e48d6b40780738e0b445", Size: 10064959},
		WhisperModel: File{Name: "ggml-small-q5_1.bin", URL: "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-small-q5_1.bin",
			SHA256: "ae85e4a935d7a567bd102fe55afc16bb595bdb618e11b2fc7591bc08120411bb", Size: 190085487},
	}
}

// downloadHosts are the hosts files come from, and the CDNs they redirect to. Exact names, or
// a suffix starting with a dot.
var downloadHosts = []string{
	"github.com", "codeload.github.com", "objects.githubusercontent.com", "release-assets.githubusercontent.com",
	"huggingface.co", ".huggingface.co", ".hf.co",
}
