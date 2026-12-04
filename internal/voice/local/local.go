// Package local runs the voice assistant's free speech engines on the hub (docs/API-voice.md
// §3.6): Piper speaks, whisper.cpp listens. Both are installed on request into <data>/voice:
// Piper from its release and voices, whisper.cpp built from source with the machine's compilers.
package local

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"
)

// Engines.
const (
	Piper   = "piper"
	Whisper = "whisper"
)

// States of an engine.
const (
	StateAbsent     = "absent"
	StateInstalling = "installing"
	StateReady      = "ready"
	StateFailed     = "failed"
)

var (
	ErrUnknownEngine = errors.New("unknown voice engine")
	ErrUnsupported   = errors.New("local voice engines run on Linux only")
	ErrBusy          = errors.New("the engine is being installed")
	ErrNotInstalled  = errors.New("voice engine not installed")
	ErrUnknownVoice  = errors.New("unknown Piper voice")
)

// Status is one engine's state.
type Status struct {
	State    string  `json:"state"`
	Progress float64 `json:"progress,omitempty"`
	Error    string  `json:"error,omitempty"`
	SizeMB   float64 `json:"sizeMB,omitempty"`
}

// Config sets a Manager up. Only Dir is needed; the rest is for tests.
type Config struct {
	// Dir is <data>/voice; each engine lives in Dir/<engine>.
	Dir string
	// Publish hears every change of an engine's status (progress at most twice a second).
	Publish func(engine string, st Status)

	Sources *Sources     // nil = DefaultSources
	Client  *http.Client // downloads
	// Hosts, when set, are the only host:port downloads may come from (tests: local servers).
	Hosts []string
	// Platform "goos/goarch" instead of this machine's.
	Platform string
	// Command makes the processes the engines run (cmake, piper, whisper-server).
	Command func(ctx context.Context, name string, args ...string) *exec.Cmd
	// LookPath finds the build tools.
	LookPath func(string) (string, error)
	// WhisperIdle stops whisper-server this long after its last use (default 5 minutes).
	WhisperIdle time.Duration
}

// Manager installs, removes and runs the engines.
type Manager struct {
	cfg Config
	src Sources

	mu   sync.Mutex
	jobs map[string]*job
	// failed is the error of an engine's last install, until the next one or a removal.
	failed map[string]string
	// size caches an installed engine's size in bytes.
	size   map[string]int64
	cancel context.CancelFunc
	ctx    context.Context
	wg     sync.WaitGroup
	closed bool

	whisper whisperServer
	speak   chan struct{} // at most this many Piper processes at once
}

type job struct {
	progress  float64
	published time.Time
}

// New makes a Manager. Nothing is downloaded or started until asked.
func New(cfg Config) *Manager {
	if cfg.Client == nil {
		cfg.Client = &http.Client{Timeout: 30 * time.Minute}
	}
	if cfg.Command == nil {
		cfg.Command = exec.CommandContext
	}
	if cfg.LookPath == nil {
		cfg.LookPath = exec.LookPath
	}
	if cfg.WhisperIdle <= 0 {
		cfg.WhisperIdle = 5 * time.Minute
	}
	src := DefaultSources()
	if cfg.Sources != nil {
		src = *cfg.Sources
	}
	ctx, cancel := context.WithCancel(context.Background())
	return &Manager{
		cfg: cfg, src: src, jobs: map[string]*job{}, failed: map[string]string{}, size: map[string]int64{},
		ctx: ctx, cancel: cancel, speak: make(chan struct{}, 2),
	}
}

func (m *Manager) platform() (goos, goarch string) {
	if goos, goarch, ok := strings.Cut(m.cfg.Platform, "/"); ok {
		return goos, goarch
	}
	return runtime.GOOS, runtime.GOARCH
}

// Supported says whether engine can be installed here; the error is a plain message when not.
func (m *Manager) Supported(engine string) error {
	goos, goarch := m.platform()
	switch engine {
	case Piper:
		if goos != "linux" {
			return fmt.Errorf("%w: Piper is for Linux on x86-64 or ARM64", ErrUnsupported)
		}
		if _, ok := m.src.PiperArchive[goarch]; !ok {
			return fmt.Errorf("%w: Piper is for Linux on x86-64 or ARM64, not %s", ErrUnsupported, goarch)
		}
	case Whisper:
		if goos != "linux" {
			return fmt.Errorf("%w: whisper.cpp is built on Linux only", ErrUnsupported)
		}
	default:
		return ErrUnknownEngine
	}
	return nil
}

func (m *Manager) dir(engine string) string { return filepath.Join(m.cfg.Dir, engine) }
func (m *Manager) staging(engine string) string {
	return filepath.Join(m.cfg.Dir, "."+engine+"-install")
}

func (m *Manager) version(engine string) string {
	if engine == Piper {
		return m.src.PiperVersion
	}
	return m.src.WhisperVersion
}

// marker is written last into an engine's folder: it is ready when the marker names this version.
type marker struct {
	Version     string    `json:"version"`
	InstalledAt time.Time `json:"installedAt"`
}

const markerName = "installed.json"

// ready reports whether engine is installed (its marker and its main files are there).
func (m *Manager) ready(engine string) bool {
	b, err := os.ReadFile(filepath.Join(m.dir(engine), markerName))
	if err != nil {
		return false
	}
	var mk marker
	if json.Unmarshal(b, &mk) != nil || mk.Version != m.version(engine) {
		return false
	}
	for _, p := range m.mainFiles(engine) {
		if fi, err := os.Stat(p); err != nil || !fi.Mode().IsRegular() {
			return false
		}
	}
	return true
}

// mainFiles are the files an installed engine cannot run without.
func (m *Manager) mainFiles(engine string) []string {
	if engine == Piper {
		files := []string{m.piperBin()}
		for name := range m.src.PiperVoices {
			model, config := m.voiceFiles(name)
			files = append(files, model, config)
		}
		return files
	}
	return []string{m.whisperBin(), m.whisperModel()}
}

// Status is engine's state.
func (m *Manager) Status(engine string) Status {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.statusLocked(engine)
}

func (m *Manager) statusLocked(engine string) Status {
	if j := m.jobs[engine]; j != nil {
		return Status{State: StateInstalling, Progress: round2(j.progress)}
	}
	if m.ready(engine) {
		n, ok := m.size[engine]
		if !ok {
			n = dirSize(m.dir(engine))
			m.size[engine] = n
		}
		return Status{State: StateReady, SizeMB: math.Round(float64(n)/(1<<20)*10) / 10}
	}
	if e := m.failed[engine]; e != "" {
		return Status{State: StateFailed, Error: e}
	}
	return Status{State: StateAbsent}
}

func round2(f float64) float64 { return math.Round(f*100) / 100 }

// Statuses are both engines'.
func (m *Manager) Statuses() map[string]Status {
	return map[string]Status{Piper: m.Status(Piper), Whisper: m.Status(Whisper)}
}

func (m *Manager) publish(engine string) {
	if m.cfg.Publish != nil {
		m.cfg.Publish(engine, m.Status(engine))
	}
}

// setProgress records a running job's progress (0..1), publishing it at most twice a second.
func (m *Manager) setProgress(engine string, p float64) {
	m.mu.Lock()
	j := m.jobs[engine]
	if j == nil {
		m.mu.Unlock()
		return
	}
	j.progress = min(max(p, j.progress), 0.99)
	due := time.Since(j.published) >= 500*time.Millisecond
	if due {
		j.published = time.Now()
	}
	m.mu.Unlock()
	if due {
		m.publish(engine)
	}
}

// Install starts installing engine in the background and returns its state: installing, or
// ready when it already is.
func (m *Manager) Install(engine string) (string, error) {
	if err := m.Supported(engine); err != nil {
		return "", err
	}
	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		return "", errors.New("the hub is stopping")
	}
	if m.jobs[engine] != nil {
		m.mu.Unlock()
		return StateInstalling, nil
	}
	if m.ready(engine) {
		m.mu.Unlock()
		return StateReady, nil
	}
	m.jobs[engine] = &job{published: time.Now()}
	delete(m.failed, engine)
	delete(m.size, engine)
	m.wg.Add(1)
	m.mu.Unlock()
	m.publish(engine)
	go func() {
		defer m.wg.Done()
		ctx, cancel := context.WithTimeout(m.ctx, time.Hour)
		defer cancel()
		err := m.install(ctx, engine)
		m.mu.Lock()
		delete(m.jobs, engine)
		if err != nil {
			m.failed[engine] = err.Error()
		}
		m.mu.Unlock()
		m.publish(engine)
	}()
	return StateInstalling, nil
}

// install puts engine together in its staging folder, then moves it in place.
func (m *Manager) install(ctx context.Context, engine string) error {
	stage := m.staging(engine)
	if err := os.RemoveAll(stage); err != nil {
		return err
	}
	if err := os.MkdirAll(stage, 0o700); err != nil {
		return err
	}
	ok := false
	defer func() {
		if !ok {
			_ = os.RemoveAll(stage)
		}
	}()
	var err error
	if engine == Piper {
		err = m.installPiper(ctx, stage)
	} else {
		err = m.installWhisper(ctx, stage)
	}
	if err != nil {
		if ctx.Err() != nil && m.ctx.Err() != nil {
			return errors.New("the install stopped with the hub")
		}
		return err
	}
	b, _ := json.Marshal(marker{Version: m.version(engine), InstalledAt: time.Now().UTC()})
	if err := os.WriteFile(filepath.Join(stage, markerName), b, 0o600); err != nil {
		return err
	}
	if engine == Whisper {
		m.stopWhisper()
	}
	final := m.dir(engine)
	if err := os.RemoveAll(final); err != nil {
		return err
	}
	if err := os.Rename(stage, final); err != nil {
		return err
	}
	ok = true
	return nil
}

// Remove deletes engine's folder; not while it is being installed.
func (m *Manager) Remove(engine string) error {
	if engine != Piper && engine != Whisper {
		return ErrUnknownEngine
	}
	m.mu.Lock()
	if m.jobs[engine] != nil {
		m.mu.Unlock()
		return ErrBusy
	}
	delete(m.failed, engine)
	delete(m.size, engine)
	m.mu.Unlock()
	if engine == Whisper {
		m.stopWhisper()
	}
	if err := os.RemoveAll(m.dir(engine)); err != nil {
		return err
	}
	_ = os.RemoveAll(m.staging(engine))
	m.publish(engine)
	return nil
}

// Close stops the installs and whisper-server, and waits for them.
func (m *Manager) Close() {
	if m == nil {
		return
	}
	m.mu.Lock()
	m.closed = true
	m.mu.Unlock()
	m.cancel()
	m.stopWhisper()
	m.wg.Wait()
}
