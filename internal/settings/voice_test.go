package settings

import "testing"

// The voice assistant is experimental: off until the owner turns it on.
func TestVoiceAssistantOffByDefault(t *testing.T) {
	if Defaults().Voice.Assistant {
		t.Fatal("the voice assistant is on by default")
	}
}
