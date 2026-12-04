package local

import (
	"bufio"
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime/multipart"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

// Whisper's folder: bin/whisper-server, models/<model>, installed.json.

func (m *Manager) whisperBin() string { return filepath.Join(m.dir(Whisper), "bin", "whisper-server") }
func (m *Manager) whisperModel() string {
	return filepath.Join(m.dir(Whisper), "models", m.src.WhisperModel.Name)
}

// Parts of the whisper install's progress.
const (
	wpSource  = 0.04 // the source is downloaded
	wpConfig  = 0.07 // cmake configured it
	wpBuilt   = 0.45 // whisper-server is built; the model follows
	wpModel   = 0.98
	buildTime = 30 * time.Minute
)

func (m *Manager) installWhisper(ctx context.Context, stage string) error {
	tools, err := m.buildTools()
	if err != nil {
		return err
	}
	src := m.src.WhisperSource
	tarball := filepath.Join(stage, ".download-"+src.Name)
	err = m.download(ctx, src, tarball, func(done int64) {
		m.setProgress(Whisper, wpSource*float64(done)/float64(max(src.Size, 1)))
	})
	if err != nil {
		return err
	}
	unpack := filepath.Join(stage, ".src")
	if err := extractTarGz(tarball, unpack); err != nil {
		return fmt.Errorf("whisper.cpp's source: %w", err)
	}
	_ = os.Remove(tarball)
	// the tarball is one folder, whisper.cpp-<version>/
	des, err := os.ReadDir(unpack)
	if err != nil || len(des) != 1 || !des[0].IsDir() {
		return errors.New("whisper.cpp's source is not one folder")
	}
	root := filepath.Join(unpack, des[0].Name())
	bin, err := m.buildWhisper(ctx, root, tools, filepath.Join(stage, "build.log"))
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Join(stage, "bin"), 0o755); err != nil {
		return err
	}
	if err := os.Rename(bin, filepath.Join(stage, "bin", "whisper-server")); err != nil {
		return err
	}
	_ = os.RemoveAll(unpack)
	_ = os.Remove(filepath.Join(stage, "build.log"))

	models := filepath.Join(stage, "models")
	if err := os.MkdirAll(models, 0o755); err != nil {
		return err
	}
	mf := m.src.WhisperModel
	return m.download(ctx, mf, filepath.Join(models, mf.Name), func(done int64) {
		m.setProgress(Whisper, wpBuilt+(wpModel-wpBuilt)*float64(done)/float64(max(mf.Size, 1)))
	})
}

// buildTools are the extra cmake arguments for the tools found; an error says what is missing.
func (m *Manager) buildTools() ([]string, error) {
	var missing []string
	if _, err := m.cfg.LookPath("cmake"); err != nil {
		missing = append(missing, "cmake")
	}
	found := func(names ...string) bool {
		for _, n := range names {
			if _, err := m.cfg.LookPath(n); err == nil {
				return true
			}
		}
		return false
	}
	if os.Getenv("CXX") == "" && !found("c++", "g++", "clang++") {
		missing = append(missing, "a C++ compiler (g++ or clang++)")
	}
	if os.Getenv("CC") == "" && !found("cc", "gcc", "clang") {
		missing = append(missing, "a C compiler (gcc or clang)")
	}
	var gen []string
	if !found("make") {
		if found("ninja") {
			gen = []string{"-G", "Ninja"}
		} else {
			missing = append(missing, "make")
		}
	}
	if len(missing) > 0 {
		return nil, fmt.Errorf("whisper.cpp is built on this machine and needs %s. Install them (Debian/Ubuntu: sudo apt install build-essential cmake) and try again",
			strings.Join(missing, ", "))
	}
	return gen, nil
}

var buildPercent = regexp.MustCompile(`^\[\s*(\d{1,3})%\]`)

// buildWhisper configures and builds whisper-server in root/build and returns the program.
func (m *Manager) buildWhisper(ctx context.Context, root string, gen []string, logPath string) (string, error) {
	ctx, cancel := context.WithTimeout(ctx, buildTime)
	defer cancel()
	logf, err := os.OpenFile(logPath, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o600)
	if err != nil {
		return "", err
	}
	defer logf.Close()
	tail := &tailBuffer{max: 1500}
	run := func(step string, onLine func(string), args ...string) error {
		cmd := m.cfg.Command(ctx, "cmake", args...)
		cmd.Dir = root
		cmd.Env = append(cmd.Environ(), "CMAKE_BUILD_PARALLEL_LEVEL="+strconv.Itoa(runtime.NumCPU()))
		cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true, Pdeathsig: syscall.SIGKILL}
		cmd.Cancel = func() error { return syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL) }
		pr, pw := io.Pipe()
		cmd.Stdout, cmd.Stderr = pw, pw
		done := make(chan struct{})
		go func() {
			defer close(done)
			sc := bufio.NewScanner(pr)
			sc.Buffer(make([]byte, 64<<10), 1<<20)
			for sc.Scan() {
				line := sc.Text()
				fmt.Fprintln(logf, line)
				tail.add(line)
				if onLine != nil {
					onLine(line)
				}
			}
			_, _ = io.Copy(io.Discard, pr)
		}()
		err := cmd.Run()
		pw.Close()
		<-done
		if err != nil {
			if ctx.Err() == context.DeadlineExceeded {
				return fmt.Errorf("building whisper.cpp took longer than %s", buildTime)
			}
			if ctx.Err() != nil {
				return ctx.Err()
			}
			return fmt.Errorf("building whisper.cpp failed at %s (%v): %s", step, err, tail.String())
		}
		return nil
	}
	cfgArgs := append([]string{"-S", ".", "-B", "build"}, gen...)
	cfgArgs = append(cfgArgs, "-DCMAKE_BUILD_TYPE=Release", "-DBUILD_SHARED_LIBS=OFF",
		"-DWHISPER_BUILD_TESTS=OFF", "-DWHISPER_BUILD_EXAMPLES=ON", "-DWHISPER_BUILD_SERVER=ON",
		"-DWHISPER_SDL2=OFF", "-DWHISPER_CURL=OFF", "-DGGML_CCACHE=OFF")
	if err := run("configure", nil, cfgArgs...); err != nil {
		return "", err
	}
	m.setProgress(Whisper, wpConfig)
	err = run("build", func(line string) {
		if mm := buildPercent.FindStringSubmatch(line); mm != nil {
			p, _ := strconv.Atoi(mm[1])
			m.setProgress(Whisper, wpConfig+(wpBuilt-wpConfig)*float64(min(p, 100))/100)
		}
	}, "--build", "build", "--config", "Release", "--target", "whisper-server", "-j", strconv.Itoa(runtime.NumCPU()))
	if err != nil {
		return "", err
	}
	bin := filepath.Join(root, "build", "bin", "whisper-server")
	if fi, err := os.Stat(bin); err != nil || !fi.Mode().IsRegular() {
		return "", errors.New("building whisper.cpp made no whisper-server")
	}
	return bin, nil
}

// tailBuffer keeps the last lines written, about max bytes.
type tailBuffer struct {
	mu    sync.Mutex
	max   int
	lines []string
	n     int
}

func (t *tailBuffer) add(line string) {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.lines = append(t.lines, line)
	t.n += len(line) + 1
	for t.n > t.max && len(t.lines) > 1 {
		t.n -= len(t.lines[0]) + 1
		t.lines = t.lines[1:]
	}
}

func (t *tailBuffer) String() string {
	t.mu.Lock()
	defer t.mu.Unlock()
	return strings.TrimSpace(strings.Join(t.lines, "\n"))
}

// whisperServer is the running whisper-server, started on first use and stopped when idle.
type whisperServer struct {
	mu     sync.Mutex
	proc   *os.Process
	exited chan struct{}
	url    string
	timer  *time.Timer
	using  int
	stderr *tailBuffer
}

// startWhisper returns the base URL of a running whisper-server, starting one when needed.
// The caller calls doneWhisper after its request.
func (m *Manager) startWhisper(ctx context.Context) (string, error) {
	w := &m.whisper
	w.mu.Lock()
	defer w.mu.Unlock()
	if m.ctx.Err() != nil {
		return "", errors.New("the hub is stopping")
	}
	if w.timer != nil {
		w.timer.Stop()
		w.timer = nil
	}
	if w.proc != nil {
		select {
		case <-w.exited:
			w.proc = nil
		default:
			w.using++
			return w.url, nil
		}
	}
	port, err := freePort()
	if err != nil {
		return "", err
	}
	threads := min(max(runtime.NumCPU()/2, 1), 8)
	cmd := m.cfg.Command(m.ctx, m.whisperBin(), "--model", m.whisperModel(), "--host", "127.0.0.1",
		"--port", strconv.Itoa(port), "--threads", strconv.Itoa(threads), "--no-timestamps")
	cmd.Dir = m.dir(Whisper)
	stderr := &tailBuffer{max: 1500}
	cmd.Stdout = io.Discard
	cmd.Stderr = lineWriter{stderr}
	// it dies with the hub
	cmd.SysProcAttr = &syscall.SysProcAttr{Pdeathsig: syscall.SIGKILL}
	if err := cmd.Start(); err != nil {
		return "", fmt.Errorf("whisper-server does not start: %w", err)
	}
	exited := make(chan struct{})
	go func() { _ = cmd.Wait(); close(exited) }()
	base := "http://127.0.0.1:" + strconv.Itoa(port)
	if err := waitListening(ctx, base, exited); err != nil {
		_ = cmd.Process.Kill()
		<-exited
		return "", fmt.Errorf("whisper-server did not come up: %v: %s", err, stderr.String())
	}
	w.proc, w.exited, w.url, w.stderr, w.using = cmd.Process, exited, base, stderr, 1
	return base, nil
}

// doneWhisper ends one use; the server stops WhisperIdle after the last one.
func (m *Manager) doneWhisper() {
	w := &m.whisper
	w.mu.Lock()
	defer w.mu.Unlock()
	w.using--
	if w.using > 0 || w.proc == nil {
		return
	}
	proc := w.proc
	w.timer = time.AfterFunc(m.cfg.WhisperIdle, func() {
		w.mu.Lock()
		defer w.mu.Unlock()
		if w.proc == proc && w.using == 0 {
			w.stopLocked()
		}
	})
}

// WhisperRunning reports whether whisper-server runs.
func (m *Manager) WhisperRunning() bool {
	w := &m.whisper
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.proc == nil {
		return false
	}
	select {
	case <-w.exited:
		return false
	default:
		return true
	}
}

func (m *Manager) stopWhisper() {
	w := &m.whisper
	w.mu.Lock()
	defer w.mu.Unlock()
	w.stopLocked()
}

func (w *whisperServer) stopLocked() {
	if w.timer != nil {
		w.timer.Stop()
		w.timer = nil
	}
	if w.proc == nil {
		return
	}
	_ = w.proc.Signal(syscall.SIGTERM)
	select {
	case <-w.exited:
	case <-time.After(3 * time.Second):
		_ = w.proc.Kill()
		<-w.exited
	}
	w.proc = nil
}

type lineWriter struct{ t *tailBuffer }

func (l lineWriter) Write(p []byte) (int, error) {
	for _, line := range strings.Split(strings.TrimRight(string(p), "\n"), "\n") {
		l.t.add(line)
	}
	return len(p), nil
}

func freePort() (int, error) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return 0, err
	}
	defer ln.Close()
	return ln.Addr().(*net.TCPAddr).Port, nil
}

// waitListening waits for the server's port to accept connections (it loads the model first).
func waitListening(ctx context.Context, base string, exited <-chan struct{}) error {
	ctx, cancel := context.WithTimeout(ctx, 60*time.Second)
	defer cancel()
	addr := strings.TrimPrefix(base, "http://")
	for {
		c, err := net.DialTimeout("tcp", addr, time.Second)
		if err == nil {
			c.Close()
			return nil
		}
		select {
		case <-exited:
			return errors.New("it stopped")
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(50 * time.Millisecond):
		}
	}
}

// Transcribe turns WAV into text with whisper.cpp. lang is ISO 639-1 ("" = detect it);
// seconds is the audio's length.
func (m *Manager) Transcribe(ctx context.Context, wav []byte, lang string) (string, float64, error) {
	if !m.ready(Whisper) {
		return "", 0, ErrNotInstalled
	}
	seconds, err := wavSeconds(wav)
	if err != nil {
		return "", 0, err
	}
	if lang == "" {
		lang = "auto"
	} else if !langRe.MatchString(lang) {
		return "", 0, fmt.Errorf("unknown language %q", lang)
	}
	base, err := m.startWhisper(ctx)
	if err != nil {
		return "", 0, err
	}
	defer m.doneWhisper()

	var body bytes.Buffer
	mw := multipart.NewWriter(&body)
	fw, _ := mw.CreateFormFile("file", "audio.wav")
	_, _ = fw.Write(wav)
	_ = mw.WriteField("language", lang)
	_ = mw.WriteField("response_format", "json")
	_ = mw.WriteField("no_timestamps", "true")
	_ = mw.Close()
	ctx, cancel := context.WithTimeout(ctx, 2*time.Minute)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, base+"/inference", &body)
	if err != nil {
		return "", 0, err
	}
	req.Header.Set("Content-Type", mw.FormDataContentType())
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		return "", 0, fmt.Errorf("whisper-server: %w", err)
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	var out struct {
		Text  string `json:"text"`
		Error string `json:"error"`
	}
	if err := json.Unmarshal(raw, &out); err != nil || resp.StatusCode != http.StatusOK || out.Error != "" {
		msg := strings.TrimSpace(out.Error)
		if msg == "" {
			msg = strings.TrimSpace(string(raw))
		}
		return "", 0, fmt.Errorf("whisper-server answered %s: %s", resp.Status, msg)
	}
	return strings.TrimSpace(out.Text), seconds, nil
}

var langRe = regexp.MustCompile(`^(auto|[a-z]{2,3})$`)

// wavSeconds is the length of a PCM WAV.
func wavSeconds(b []byte) (float64, error) {
	if len(b) < 12 || string(b[:4]) != "RIFF" || string(b[8:12]) != "WAVE" {
		return 0, errors.New("the audio is not WAV")
	}
	var rate, channels, bits int
	for p := 12; p+8 <= len(b); {
		id, size := string(b[p:p+4]), int(binary.LittleEndian.Uint32(b[p+4:p+8]))
		body := p + 8
		switch id {
		case "fmt ":
			if size < 16 || body+16 > len(b) {
				return 0, errors.New("the WAV's format is damaged")
			}
			channels = int(binary.LittleEndian.Uint16(b[body+2:]))
			rate = int(binary.LittleEndian.Uint32(b[body+4:]))
			bits = int(binary.LittleEndian.Uint16(b[body+14:]))
		case "data":
			if rate <= 0 || channels <= 0 || bits < 8 {
				return 0, errors.New("the WAV has no format before its data")
			}
			// a streamed WAV may say 0 or more than there is
			n := min(size, len(b)-body)
			if size == 0 || size == 0xffffffff {
				n = len(b) - body
			}
			return float64(n) / float64(rate*channels*bits/8), nil
		}
		if size < 0 || body+size < body {
			break
		}
		p = body + size + size%2
	}
	return 0, errors.New("the WAV has no data")
}
