package local

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
)

// ---- fakes

// The test binary stands in for piper, cmake and whisper-server (TestHelperProcess).
const helperEnv = "VOICE_LOCAL_HELPER"

func fakeCommand(t *testing.T) func(ctx context.Context, name string, args ...string) *exec.Cmd {
	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	return func(ctx context.Context, name string, args ...string) *exec.Cmd {
		cmd := exec.CommandContext(ctx, self, append([]string{"-test.run=^TestHelperProcess$", "--", name}, args...)...)
		cmd.Env = append(os.Environ(), helperEnv+"=1")
		return cmd
	}
}

func TestHelperProcess(t *testing.T) {
	if os.Getenv(helperEnv) != "1" {
		t.Skip("helper process")
	}
	args := os.Args
	for len(args) > 0 && args[0] != "--" {
		args = args[1:]
	}
	if len(args) < 2 {
		os.Exit(2)
	}
	name, args := filepath.Base(args[1]), args[2:]
	switch name {
	case "piper":
		in, _ := io.ReadAll(os.Stdin)
		if strings.Contains(string(in), "FAIL") {
			fmt.Fprintln(os.Stderr, "boom")
			os.Exit(1)
		}
		if !strings.HasPrefix(os.Getenv("LD_LIBRARY_PATH"), "/") || flagValue(args, "--model") == "" {
			os.Exit(3)
		}
		os.Stdout.Write(pcmWAV(make([]int16, 11025), 22050))
	case "cmake":
		if os.Getenv("FAKE_CMAKE_FAIL") != "" {
			fmt.Println("-- The CXX compiler identification is GNU")
			fmt.Println("CMake Error: boom")
			os.Exit(1)
		}
		if len(args) > 0 && args[0] == "--build" {
			fmt.Println("[ 50%] Building CXX object whisper.cpp.o")
			if err := os.MkdirAll("build/bin", 0o755); err != nil {
				os.Exit(4)
			}
			_ = os.WriteFile("build/bin/whisper-server", []byte("fake"), 0o755)
			fmt.Println("[100%] Built target whisper-server")
		}
	case "whisper-server":
		if _, err := os.Stat(flagValue(args, "--model")); err != nil {
			fmt.Fprintln(os.Stderr, "no model")
			os.Exit(5)
		}
		ln, err := net.Listen("tcp", "127.0.0.1:"+flagValue(args, "--port"))
		if err != nil {
			os.Exit(6)
		}
		_ = http.Serve(ln, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path != "/inference" || r.ParseMultipartForm(1<<20) != nil {
				http.Error(w, `{"error":"bad request"}`, http.StatusBadRequest)
				return
			}
			f, _, err := r.FormFile("file")
			if err != nil {
				http.Error(w, `{"error":"no file"}`, http.StatusBadRequest)
				return
			}
			b, _ := io.ReadAll(f)
			_ = json.NewEncoder(w).Encode(map[string]string{"text": fmt.Sprintf(" halo dunia lang=%s bytes=%d\n", r.FormValue("language"), len(b))})
		}))
	default:
		os.Exit(7)
	}
	os.Exit(0)
}

func flagValue(args []string, flag string) string {
	for i, a := range args {
		if a == flag && i+1 < len(args) {
			return args[i+1]
		}
	}
	return ""
}

type tarEntry struct {
	name, body, link string
	typ              byte
	mode             int64
}

func makeTarGz(t *testing.T, entries ...tarEntry) []byte {
	t.Helper()
	var buf bytes.Buffer
	gz := gzip.NewWriter(&buf)
	tw := tar.NewWriter(gz)
	for _, e := range entries {
		h := &tar.Header{Name: e.name, Typeflag: e.typ, Mode: cmpMode(e.mode), Linkname: e.link, Size: int64(len(e.body))}
		if e.typ == 0 {
			h.Typeflag = tar.TypeReg
		}
		if h.Typeflag != tar.TypeReg {
			h.Size = 0
		}
		if err := tw.WriteHeader(h); err != nil {
			t.Fatal(err)
		}
		if h.Typeflag == tar.TypeReg {
			_, _ = tw.Write([]byte(e.body))
		}
	}
	_ = tw.Close()
	_ = gz.Close()
	return buf.Bytes()
}

func cmpMode(m int64) int64 {
	if m == 0 {
		return 0o644
	}
	return m
}

func fakePiperRelease(t *testing.T) []byte {
	return makeTarGz(t,
		tarEntry{name: "piper/", typ: tar.TypeDir, mode: 0o755},
		tarEntry{name: "piper/piper", body: "#!/bin/false\n", mode: 0o755},
		tarEntry{name: "piper/libespeak-ng.so.1.52.0.1", body: "lib"},
		tarEntry{name: "piper/libespeak-ng.so.1", typ: tar.TypeSymlink, link: "libespeak-ng.so.1.52.0.1"},
		tarEntry{name: "piper/espeak-ng-data/", typ: tar.TypeDir, mode: 0o755},
		tarEntry{name: "piper/espeak-ng-data/id_dict", body: "dict"},
	)
}

// fileServer serves files by path; a path in hold waits until its channel is closed.
type fileServer struct {
	*httptest.Server
	mu    sync.Mutex
	files map[string][]byte
	hold  map[string]chan struct{}
	hits  map[string]int
}

func newFileServer(t *testing.T) *fileServer {
	fs := &fileServer{files: map[string][]byte{}, hold: map[string]chan struct{}{}, hits: map[string]int{}}
	fs.Server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		fs.mu.Lock()
		b, ok := fs.files[r.URL.Path]
		h := fs.hold[r.URL.Path]
		fs.hits[r.URL.Path]++
		fs.mu.Unlock()
		if h != nil {
			select {
			case <-h:
			case <-r.Context().Done():
				return
			}
		}
		if !ok {
			http.NotFound(w, r)
			return
		}
		_, _ = w.Write(b)
	}))
	t.Cleanup(fs.Close)
	return fs
}

// add serves b at path and returns its pinned File.
func (fs *fileServer) add(path, name string, b []byte) File {
	fs.mu.Lock()
	fs.files[path] = b
	fs.mu.Unlock()
	sum := sha256.Sum256(b)
	return File{Name: name, URL: fs.URL + path, SHA256: hex.EncodeToString(sum[:]), Size: int64(len(b))}
}

func (fs *fileServer) host() string { u, _ := url.Parse(fs.URL); return u.Host }

// testSources serves a fake Piper release with one voice and whisper.cpp's source and model.
func testSources(t *testing.T, fs *fileServer) *Sources {
	src := fs.add("/whisper.tar.gz", "whisper.cpp.tar.gz", makeTarGz(t,
		tarEntry{name: "whisper.cpp-9.9.9/", typ: tar.TypeDir, mode: 0o755},
		tarEntry{name: "whisper.cpp-9.9.9/CMakeLists.txt", body: "project(whisper)\n"},
	))
	return &Sources{
		PiperVersion: "test-1",
		PiperArchive: map[string]File{"amd64": fs.add("/piper.tar.gz", "piper.tar.gz", fakePiperRelease(t))},
		PiperVoices: map[string]Voice{"id_ID-test-medium": {
			Model:  fs.add("/v.onnx", "id_ID-test-medium.onnx", bytes.Repeat([]byte("m"), 200<<10)),
			Config: fs.add("/v.onnx.json", "id_ID-test-medium.onnx.json", []byte(`{"audio":{"sample_rate":22050}}`)),
		}},
		WhisperVersion: "test-2",
		WhisperSource:  src,
		WhisperModel:   fs.add("/model.bin", "ggml-test.bin", bytes.Repeat([]byte("w"), 8192)),
	}
}

type events struct {
	mu   sync.Mutex
	list []string
}

func (e *events) add(engine string, st Status) {
	e.mu.Lock()
	e.list = append(e.list, engine+":"+st.State)
	e.mu.Unlock()
}

func (e *events) has(s string) bool {
	e.mu.Lock()
	defer e.mu.Unlock()
	for _, x := range e.list {
		if x == s {
			return true
		}
	}
	return false
}

func newTestManager(t *testing.T, fs *fileServer, ev *events) *Manager {
	m := New(Config{
		Dir: t.TempDir(), Sources: testSources(t, fs), Hosts: []string{fs.host()}, Platform: "linux/amd64",
		Publish: ev.add, Command: fakeCommand(t), WhisperIdle: 200 * time.Millisecond,
		LookPath: func(n string) (string, error) { return "/usr/bin/" + n, nil },
	})
	t.Cleanup(m.Close)
	return m
}

func waitState(t *testing.T, m *Manager, engine string) Status {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		if st := m.Status(engine); st.State != StateInstalling {
			return st
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatalf("%s still installing", engine)
	return Status{}
}

// ---- extraction

func TestVoiceLocalExtractTarGz(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "out")
	ar := filepath.Join(t.TempDir(), "a.tar.gz")
	if err := os.WriteFile(ar, fakePiperRelease(t), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := extractTarGz(ar, dir); err != nil {
		t.Fatal(err)
	}
	if fi, err := os.Stat(filepath.Join(dir, "piper", "piper")); err != nil || fi.Mode().Perm()&0o100 == 0 {
		t.Errorf("program: %v %v", fi, err)
	}
	if l, err := os.Readlink(filepath.Join(dir, "piper", "libespeak-ng.so.1")); err != nil || l != "libespeak-ng.so.1.52.0.1" {
		t.Errorf("link: %q %v", l, err)
	}
	// not into a folder that has something in it
	if err := extractTarGz(ar, dir); err == nil {
		t.Error("unpacked into a folder that is not empty")
	}
}

func TestVoiceLocalExtractRefusesEscapes(t *testing.T) {
	cases := map[string][]tarEntry{
		"dotdot":        {{name: "../evil", body: "x"}},
		"deep dotdot":   {{name: "a/../../evil", body: "x"}},
		"absolute":      {{name: "/tmp/evil", body: "x"}},
		"link up":       {{name: "l", typ: tar.TypeSymlink, link: "../evil"}},
		"link absolute": {{name: "l", typ: tar.TypeSymlink, link: "/etc/passwd"}},
		"link subdir":   {{name: "l", typ: tar.TypeSymlink, link: "sub/x"}},
		"link dot":      {{name: "l", typ: tar.TypeSymlink, link: "."}},
		"through link": {
			{name: "d/", typ: tar.TypeDir}, {name: "l", typ: tar.TypeSymlink, link: "d"},
			{name: "l/x", body: "x"},
		},
		"over a link": {
			{name: "f", body: "x"}, {name: "l", typ: tar.TypeSymlink, link: "f"},
			{name: "l", body: "overwrite"},
		},
		"hard link": {{name: "f", body: "x"}, {name: "h", typ: tar.TypeLink, link: "f"}},
		"device":    {{name: "dev", typ: tar.TypeChar}},
		"fifo":      {{name: "fifo", typ: tar.TypeFifo}},
	}
	for name, entries := range cases {
		t.Run(name, func(t *testing.T) {
			parent := t.TempDir()
			dir := filepath.Join(parent, "out")
			ar := filepath.Join(t.TempDir(), "a.tar.gz")
			if err := os.WriteFile(ar, makeTarGz(t, entries...), 0o600); err != nil {
				t.Fatal(err)
			}
			if err := extractTarGz(ar, dir); err == nil {
				t.Fatal("unpacked")
			}
			des, _ := os.ReadDir(parent)
			for _, d := range des {
				if d.Name() != "out" {
					t.Errorf("wrote %s beside the folder", d.Name())
				}
			}
			if b, err := os.ReadFile(filepath.Join(dir, "f")); err == nil && string(b) != "x" {
				t.Errorf("overwrote f: %q", b)
			}
		})
	}
	// not a gzip at all
	ar := filepath.Join(t.TempDir(), "a.tar.gz")
	_ = os.WriteFile(ar, []byte("not a tarball"), 0o600)
	if err := extractTarGz(ar, filepath.Join(t.TempDir(), "out")); err == nil {
		t.Error("unpacked junk")
	}
}

// ---- downloads

func TestVoiceLocalDownloadChecks(t *testing.T) {
	fs := newFileServer(t)
	m := New(Config{Dir: t.TempDir(), Hosts: []string{fs.host()}})
	defer m.Close()
	f := fs.add("/f", "f", []byte("hello"))
	to := filepath.Join(t.TempDir(), "f")
	if err := m.download(context.Background(), f, to, nil); err != nil {
		t.Fatal(err)
	}
	bad := f
	bad.SHA256 = strings.Repeat("0", 64)
	if err := m.download(context.Background(), bad, to, nil); !errors.Is(err, ErrChecksum) {
		t.Errorf("wrong sum: %v", err)
	}
	small := f
	small.Size = 3
	if err := m.download(context.Background(), small, to, nil); err == nil || errors.Is(err, ErrChecksum) {
		t.Errorf("too large: %v", err)
	}
	other := f
	other.URL = "http://example.com/f"
	if err := m.download(context.Background(), other, to, nil); err == nil || !strings.Contains(err.Error(), "refusing") {
		t.Errorf("other host: %v", err)
	}
	// a redirect to a host not on the list is not followed
	redir := httptest.NewServer(http.RedirectHandler("http://example.com/f", http.StatusFound))
	defer redir.Close()
	m2 := New(Config{Dir: t.TempDir(), Hosts: []string{strings.TrimPrefix(redir.URL, "http://")}})
	defer m2.Close()
	rf := f
	rf.URL = redir.URL + "/f"
	if err := m2.download(context.Background(), rf, to, nil); err == nil || !strings.Contains(err.Error(), "refusing") {
		t.Errorf("redirect: %v", err)
	}
	// the real hosts
	for h, want := range map[string]bool{"huggingface.co": true, "us.aws.cdn.hf.co": true, "release-assets.githubusercontent.com": true,
		"github.com": true, "evilhf.co": false, "example.com": false, "github.com.evil.io": false} {
		if hostAllowed(h) != want {
			t.Errorf("host %s: want %v", h, want)
		}
	}
}

// ---- install, speak, transcribe

func TestVoiceLocalPiperLifecycle(t *testing.T) {
	fs := newFileServer(t)
	ev := &events{}
	m := newTestManager(t, fs, ev)
	ctx := context.Background()

	if st := m.Status(Piper); st.State != StateAbsent {
		t.Fatalf("before: %+v", st)
	}
	if _, err := m.Speak(ctx, "halo", "id_ID-test-medium"); !errors.Is(err, ErrNotInstalled) {
		t.Fatalf("speak before install: %v", err)
	}
	state, err := m.Install(Piper)
	if err != nil || state != StateInstalling {
		t.Fatalf("install: %s %v", state, err)
	}
	st := waitState(t, m, Piper)
	if st.State != StateReady || st.SizeMB <= 0 {
		t.Fatalf("after: %+v", st)
	}
	if !ev.has("piper:installing") || !ev.has("piper:ready") {
		t.Errorf("events: %v", ev.list)
	}
	if state, _ := m.Install(Piper); state != StateReady {
		t.Errorf("install again: %s", state)
	}
	// nothing left over beside it
	des, _ := os.ReadDir(m.cfg.Dir)
	if len(des) != 1 || des[0].Name() != Piper {
		t.Errorf("voice folder: %v", des)
	}

	wav, err := m.Speak(ctx, "Halo,\nsaya asisten.", "id_ID-test-medium")
	if err != nil || !bytes.HasPrefix(wav, []byte("RIFF")) {
		t.Fatalf("speak: %v", err)
	}
	if secs, err := wavSeconds(wav); err != nil || secs != 0.5 {
		t.Errorf("speech length: %v %v", secs, err)
	}
	if _, err := m.Speak(ctx, "halo", "en_US-nope-medium"); !errors.Is(err, ErrUnknownVoice) {
		t.Errorf("unknown voice: %v", err)
	}
	if _, err := m.Speak(ctx, "FAIL", "id_ID-test-medium"); err == nil || !strings.Contains(err.Error(), "boom") {
		t.Errorf("piper failing: %v", err)
	}

	if err := m.Remove(Piper); err != nil {
		t.Fatal(err)
	}
	if st := m.Status(Piper); st.State != StateAbsent {
		t.Errorf("after remove: %+v", st)
	}
	if _, err := os.Stat(m.dir(Piper)); !os.IsNotExist(err) {
		t.Errorf("folder still there: %v", err)
	}
}

func TestVoiceLocalChecksumFails(t *testing.T) {
	fs := newFileServer(t)
	m := newTestManager(t, fs, &events{})
	v := m.src.PiperVoices["id_ID-test-medium"]
	v.Model.SHA256 = strings.Repeat("a", 64)
	m.src.PiperVoices["id_ID-test-medium"] = v
	if _, err := m.Install(Piper); err != nil {
		t.Fatal(err)
	}
	st := waitState(t, m, Piper)
	if st.State != StateFailed || !strings.Contains(st.Error, "checksum") {
		t.Fatalf("status: %+v", st)
	}
	if _, err := os.Stat(m.dir(Piper)); !os.IsNotExist(err) {
		t.Errorf("a failed install left %s: %v", m.dir(Piper), err)
	}
	if _, err := os.Stat(m.staging(Piper)); !os.IsNotExist(err) {
		t.Errorf("a failed install left its staging folder: %v", err)
	}
	// a removal forgets the failure
	if err := m.Remove(Piper); err != nil || m.Status(Piper).State != StateAbsent {
		t.Errorf("remove after failure: %v %+v", err, m.Status(Piper))
	}
}

func TestVoiceLocalBusyWhileInstalling(t *testing.T) {
	fs := newFileServer(t)
	m := newTestManager(t, fs, &events{})
	release := make(chan struct{})
	fs.mu.Lock()
	fs.hold["/v.onnx.json"] = release
	fs.mu.Unlock()
	if _, err := m.Install(Piper); err != nil {
		t.Fatal(err)
	}
	if state, err := m.Install(Piper); err != nil || state != StateInstalling {
		t.Errorf("second install: %s %v", state, err)
	}
	if err := m.Remove(Piper); !errors.Is(err, ErrBusy) {
		t.Errorf("remove while installing: %v", err)
	}
	deadline := time.Now().Add(5 * time.Second)
	for m.Status(Piper).Progress == 0 && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if st := m.Status(Piper); st.State != StateInstalling || st.Progress < 0.9 || st.Progress >= 1 {
		t.Errorf("progress: %+v", st)
	}
	close(release)
	if st := waitState(t, m, Piper); st.State != StateReady {
		t.Fatalf("after: %+v", st)
	}
	fs.mu.Lock()
	defer fs.mu.Unlock()
	if fs.hits["/piper.tar.gz"] != 1 {
		t.Errorf("downloaded the release %d times", fs.hits["/piper.tar.gz"])
	}
}

func TestVoiceLocalWhisperLifecycle(t *testing.T) {
	fs := newFileServer(t)
	ev := &events{}
	m := newTestManager(t, fs, ev)
	ctx := context.Background()
	wav := pcmWAV(make([]int16, 32000), 16000)

	if _, _, err := m.Transcribe(ctx, wav, "id"); !errors.Is(err, ErrNotInstalled) {
		t.Fatalf("before install: %v", err)
	}
	if _, err := m.Install(Whisper); err != nil {
		t.Fatal(err)
	}
	if st := waitState(t, m, Whisper); st.State != StateReady {
		t.Fatalf("install: %+v", st)
	}
	if _, err := os.Stat(filepath.Join(m.dir(Whisper), ".src")); !os.IsNotExist(err) {
		t.Errorf("the source was kept: %v", err)
	}
	text, secs, err := m.Transcribe(ctx, wav, "id")
	if err != nil {
		t.Fatal(err)
	}
	if want := "halo dunia lang=id bytes=" + strconv.Itoa(len(wav)); text != want || secs != 2 {
		t.Errorf("transcribe: %q %v", text, secs)
	}
	if !m.WhisperRunning() {
		t.Error("whisper-server not running after a use")
	}
	if text, _, err := m.Transcribe(ctx, wav, ""); err != nil || !strings.Contains(text, "lang=auto") {
		t.Errorf("no language: %q %v", text, err)
	}
	if _, _, err := m.Transcribe(ctx, []byte("not a wav"), "id"); err == nil {
		t.Error("transcribed junk")
	}
	// it stops when idle
	deadline := time.Now().Add(5 * time.Second)
	for m.WhisperRunning() && time.Now().Before(deadline) {
		time.Sleep(20 * time.Millisecond)
	}
	if m.WhisperRunning() {
		t.Error("whisper-server still running after its idle time")
	}
	// and starts again on the next use
	if _, _, err := m.Transcribe(ctx, wav, "en"); err != nil {
		t.Fatal(err)
	}
	if err := m.Remove(Whisper); err != nil {
		t.Fatal(err)
	}
	if m.WhisperRunning() || m.Status(Whisper).State != StateAbsent {
		t.Errorf("after remove: running=%v %+v", m.WhisperRunning(), m.Status(Whisper))
	}
}

func TestVoiceLocalWhisperBuildFails(t *testing.T) {
	fs := newFileServer(t)
	m := newTestManager(t, fs, &events{})
	// no compilers: it fails before downloading anything
	m.cfg.LookPath = func(n string) (string, error) {
		if n == "make" {
			return "/usr/bin/make", nil
		}
		return "", exec.ErrNotFound
	}
	if _, err := m.Install(Whisper); err != nil {
		t.Fatal(err)
	}
	st := waitState(t, m, Whisper)
	if st.State != StateFailed || !strings.Contains(st.Error, "cmake") || !strings.Contains(st.Error, "C++ compiler") {
		t.Fatalf("no tools: %+v", st)
	}
	fs.mu.Lock()
	hits := fs.hits["/whisper.tar.gz"]
	fs.mu.Unlock()
	if hits != 0 {
		t.Errorf("downloaded the source without the tools to build it")
	}
	// cmake fails: the error carries its last lines
	m.cfg.LookPath = func(n string) (string, error) { return "/usr/bin/" + n, nil }
	t.Setenv("FAKE_CMAKE_FAIL", "1")
	if _, err := m.Install(Whisper); err != nil {
		t.Fatal(err)
	}
	st = waitState(t, m, Whisper)
	if st.State != StateFailed || !strings.Contains(st.Error, "CMake Error: boom") {
		t.Fatalf("cmake failing: %+v", st)
	}
}

func TestVoiceLocalPlatforms(t *testing.T) {
	for platform, want := range map[string][2]bool{
		"linux/amd64": {true, true}, "linux/arm64": {true, true}, "linux/386": {false, true},
		"darwin/arm64": {false, false}, "windows/amd64": {false, false},
	} {
		m := New(Config{Dir: t.TempDir(), Platform: platform})
		for i, e := range []string{Piper, Whisper} {
			err := m.Supported(e)
			if (err == nil) != want[i] || (err != nil && !errors.Is(err, ErrUnsupported)) {
				t.Errorf("%s %s: %v", platform, e, err)
			}
		}
		if _, err := m.Install("espeak"); !errors.Is(err, ErrUnknownEngine) {
			t.Errorf("unknown engine: %v", err)
		}
		m.Close()
	}
}

func TestVoiceLocalWAVSeconds(t *testing.T) {
	if s, err := wavSeconds(pcmWAV(make([]int16, 8000), 16000)); err != nil || s != 0.5 {
		t.Errorf("16 kHz: %v %v", s, err)
	}
	// a streamed WAV that does not know its length
	w := pcmWAV(make([]int16, 16000), 16000)
	copy(w[40:], []byte{0xff, 0xff, 0xff, 0xff})
	if s, err := wavSeconds(w); err != nil || s != 1 {
		t.Errorf("streamed: %v %v", s, err)
	}
	for _, b := range [][]byte{nil, []byte("RIFF\x00\x00\x00\x00WAVE"), []byte("ID3 an mp3 file....")} {
		if _, err := wavSeconds(b); err == nil {
			t.Errorf("%q: no error", b)
		}
	}
}
