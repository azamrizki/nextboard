package local

import (
	"bytes"
	"context"
	"encoding/binary"
	"os"
	"testing"
	"time"
)

// TestRealEngines installs both engines for real (about 350 MB of downloads and a build of a
// minute or more) into NEXTBOARD_VOICE_REAL_DIR, then speaks a sentence and hears it back.
// Skipped unless that variable is set.
func TestRealEngines(t *testing.T) {
	dir := os.Getenv("NEXTBOARD_VOICE_REAL_DIR")
	if dir == "" {
		t.Skip("NEXTBOARD_VOICE_REAL_DIR not set")
	}
	m := New(Config{Dir: dir, Publish: func(engine string, st Status) { t.Logf("%s: %+v", engine, st) }})
	defer m.Close()
	for _, e := range []string{Piper, Whisper} {
		start := time.Now()
		if _, err := m.Install(e); err != nil {
			t.Fatal(err)
		}
		for m.Status(e).State == StateInstalling {
			time.Sleep(time.Second)
		}
		st := m.Status(e)
		t.Logf("%s installed in %s: %+v", e, time.Since(start).Round(time.Second), st)
		if st.State != StateReady {
			t.Fatalf("%s: %+v", e, st)
		}
	}
	ctx := context.Background()
	for _, c := range []struct{ voice, text string }{
		{"id_ID-news_tts-medium", "Halo, saya asisten suara NextBoard. Ada dua agen yang menunggu jawaban Anda."},
		{"en_US-lessac-medium", "Hello, two agents are waiting for your answer."},
	} {
		start := time.Now()
		wav, err := m.Speak(ctx, c.text, c.voice)
		if err != nil {
			t.Fatal(err)
		}
		secs, _ := wavSeconds(wav)
		t.Logf("piper %s: %.1fs of speech in %s", c.voice, secs, time.Since(start).Round(time.Millisecond))
	}
	wav, err := m.Speak(ctx, "Halo, saya asisten suara NextBoard. Ada dua agen yang menunggu jawaban Anda.", "id_ID-news_tts-medium")
	if err != nil {
		t.Fatal(err)
	}
	wav16 := resample16k(t, wav)
	for i := range 2 {
		start := time.Now()
		text, secs, err := m.Transcribe(ctx, wav16, "id")
		if err != nil {
			t.Fatal(err)
		}
		t.Logf("whisper #%d: %.1fs of audio in %s: %q", i+1, secs, time.Since(start).Round(time.Millisecond), text)
	}
}

// resample16k turns a 16-bit mono WAV into 16 kHz, what the browser sends, by linear interpolation.
func resample16k(t *testing.T, wav []byte) []byte {
	t.Helper()
	rate := int(binary.LittleEndian.Uint32(wav[24:]))
	i := bytes.Index(wav, []byte("data"))
	if i < 0 {
		t.Fatal("no data chunk")
	}
	pcm := wav[i+8:]
	n := len(pcm) / 2
	in := make([]float64, n)
	for k := range n {
		in[k] = float64(int16(binary.LittleEndian.Uint16(pcm[2*k:])))
	}
	outN := n * 16000 / rate
	out := make([]int16, outN)
	for k := range outN {
		pos := float64(k) * float64(rate) / 16000
		j := int(pos)
		f := pos - float64(j)
		a, b := in[min(j, n-1)], in[min(j+1, n-1)]
		out[k] = int16(a + (b-a)*f)
	}
	return pcmWAV(out, 16000)
}

// pcmWAV wraps 16-bit mono samples in a WAV header.
func pcmWAV(s []int16, rate int) []byte {
	var b bytes.Buffer
	data := len(s) * 2
	b.WriteString("RIFF")
	binary.Write(&b, binary.LittleEndian, uint32(36+data))
	b.WriteString("WAVEfmt ")
	binary.Write(&b, binary.LittleEndian, uint32(16))
	binary.Write(&b, binary.LittleEndian, uint16(1))
	binary.Write(&b, binary.LittleEndian, uint16(1))
	binary.Write(&b, binary.LittleEndian, uint32(rate))
	binary.Write(&b, binary.LittleEndian, uint32(rate*2))
	binary.Write(&b, binary.LittleEndian, uint16(2))
	binary.Write(&b, binary.LittleEndian, uint16(16))
	b.WriteString("data")
	binary.Write(&b, binary.LittleEndian, uint32(data))
	binary.Write(&b, binary.LittleEndian, s)
	return b.Bytes()
}
