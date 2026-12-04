package local

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"syscall"
	"time"
)

// Piper's folder: piper/ (the release: program, libraries, espeak-ng-data), voices/, installed.json.

func (m *Manager) piperBin() string { return filepath.Join(m.dir(Piper), "piper", "piper") }

func (m *Manager) voiceFiles(name string) (model, config string) {
	v := m.src.PiperVoices[name]
	return filepath.Join(m.dir(Piper), "voices", v.Model.Name), filepath.Join(m.dir(Piper), "voices", v.Config.Name)
}

// Voices are the Piper voices an install brings, sorted.
func (m *Manager) Voices() []string {
	names := make([]string, 0, len(m.src.PiperVoices))
	for n := range m.src.PiperVoices {
		names = append(names, n)
	}
	slices.Sort(names)
	return names
}

func (m *Manager) installPiper(ctx context.Context, stage string) error {
	_, goarch := m.platform()
	archive := m.src.PiperArchive[goarch]
	files := []File{archive}
	for _, name := range m.Voices() {
		v := m.src.PiperVoices[name]
		files = append(files, v.Model, v.Config)
	}
	var total, before int64
	for _, f := range files {
		total += max(f.Size, 1)
	}
	progress := func(done int64) { m.setProgress(Piper, 0.97*float64(before+done)/float64(total)) }

	tarball := filepath.Join(stage, ".download-"+archive.Name)
	if err := m.download(ctx, archive, tarball, progress); err != nil {
		return err
	}
	before += max(archive.Size, 1)
	unpack := filepath.Join(stage, ".unpack")
	if err := extractTarGz(tarball, unpack); err != nil {
		return fmt.Errorf("Piper's release: %w", err)
	}
	_ = os.Remove(tarball)
	// the release is one folder, piper/
	if fi, err := os.Lstat(filepath.Join(unpack, "piper", "piper")); err != nil || !fi.Mode().IsRegular() {
		return errors.New("Piper's release has no piper program")
	}
	if err := os.Rename(filepath.Join(unpack, "piper"), filepath.Join(stage, "piper")); err != nil {
		return err
	}
	_ = os.RemoveAll(unpack)

	voices := filepath.Join(stage, "voices")
	if err := os.MkdirAll(voices, 0o755); err != nil {
		return err
	}
	for _, f := range files[1:] {
		if err := m.download(ctx, f, filepath.Join(voices, f.Name), progress); err != nil {
			return err
		}
		before += max(f.Size, 1)
	}
	return nil
}

// maxSpeech bounds Piper's answer: a sentence is a few hundred KB.
const maxSpeech = 32 << 20

// Speak says text with a Piper voice, as WAV (22.05 kHz mono for the medium voices).
func (m *Manager) Speak(ctx context.Context, text, voice string) ([]byte, error) {
	if !m.ready(Piper) {
		return nil, ErrNotInstalled
	}
	if _, ok := m.src.PiperVoices[voice]; !ok {
		return nil, fmt.Errorf("%w %q", ErrUnknownVoice, voice)
	}
	// Piper reads one utterance per line
	text = strings.Join(strings.Fields(text), " ")
	if text == "" {
		return nil, errors.New("nothing to say")
	}
	select {
	case m.speak <- struct{}{}:
		defer func() { <-m.speak }()
	case <-ctx.Done():
		return nil, ctx.Err()
	}
	ctx, cancel := context.WithTimeout(ctx, 60*time.Second)
	defer cancel()
	model, config := m.voiceFiles(voice)
	dir := filepath.Dir(m.piperBin())
	cmd := m.cfg.Command(ctx, m.piperBin(), "--quiet", "--model", model, "--config", config,
		"--espeak_data", filepath.Join(dir, "espeak-ng-data"), "--output_file", "-")
	cmd.Dir = dir
	cmd.Env = append(cmd.Environ(), "LD_LIBRARY_PATH="+dir)
	cmd.Stdin = strings.NewReader(text + "\n")
	var out limitedBuffer
	out.max = maxSpeech
	var stderr limitedBuffer
	stderr.max = 4 << 10
	cmd.Stdout, cmd.Stderr = &out, &stderr
	cmd.SysProcAttr = &syscall.SysProcAttr{Pdeathsig: syscall.SIGKILL}
	if err := cmd.Run(); err != nil {
		if ctx.Err() != nil {
			return nil, fmt.Errorf("Piper took too long: %w", ctx.Err())
		}
		return nil, fmt.Errorf("Piper failed: %v: %s", err, strings.TrimSpace(stderr.String()))
	}
	b := out.Bytes()
	if out.over {
		return nil, errors.New("Piper's answer is too long")
	}
	if len(b) < 44 || !bytes.HasPrefix(b, []byte("RIFF")) {
		return nil, fmt.Errorf("Piper did not answer with WAV: %s", strings.TrimSpace(stderr.String()))
	}
	return b, nil
}

// limitedBuffer keeps the first max bytes written to it and notes that there were more.
type limitedBuffer struct {
	bytes.Buffer
	max  int
	over bool
}

func (l *limitedBuffer) Write(p []byte) (int, error) {
	if room := l.max - l.Len(); room < len(p) {
		l.over = true
		l.Buffer.Write(p[:max(room, 0)])
		return len(p), nil
	}
	return l.Buffer.Write(p)
}

var _ io.Writer = (*limitedBuffer)(nil)
