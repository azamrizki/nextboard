package edtools

import (
	"bytes"
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/azamrizki/nextboard/internal/studio"
)

// fakeNPM puts an npm in bin that "installs" a package by writing the command it brings,
// or fails like npm without write access to its global folder.
func fakeNPM(t *testing.T, bin, command string, eacces bool) {
	t.Helper()
	script := "#!/bin/sh\necho \"$@\" >> \"" + filepath.Join(bin, "npm.log") + "\"\n"
	if eacces {
		script += "echo 'npm error code EACCES' >&2; exit 243\n"
	} else {
		script += "printf '#!/bin/sh\\n' > \"" + filepath.Join(bin, command) + "\"; chmod +x \"" + filepath.Join(bin, command) + "\"\n"
	}
	if err := os.WriteFile(filepath.Join(bin, "npm"), []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
}

func setup(t *testing.T) (bin string) {
	t.Helper()
	old := Tools
	t.Cleanup(func() { Tools = old })
	Tools = []Tool{{Command: "nbtest-lsp", Package: "@nbtest/lsp", For: "a test"}}
	bin = t.TempDir()
	t.Setenv("HOME", t.TempDir())
	t.Setenv("PATH", bin+":/usr/bin:/bin")
	oldLogin := loginPath
	t.Cleanup(func() { loginPath = oldLogin })
	loginPath = func() string { return "" }
	return bin
}

func TestEnsureInstallsWhatIsMissing(t *testing.T) {
	bin := setup(t)
	fakeNPM(t, bin, "nbtest-lsp", false)
	var out bytes.Buffer
	r := Ensure(context.Background(), &out)
	if len(r.Installed) != 1 || r.Installed[0] != "@nbtest/lsp" || len(r.Failed) != 0 {
		t.Fatalf("%+v\n%s", r, out.String())
	}
	if log, _ := os.ReadFile(filepath.Join(bin, "npm.log")); !strings.Contains(string(log), "install -g --no-fund --no-audit @nbtest/lsp") {
		t.Fatalf("npm %q", log)
	}
	// there now: nothing to do, npm not run again
	r = Ensure(context.Background(), nil)
	if len(r.Present) != 1 || len(r.Installed) != 0 {
		t.Fatalf("second %+v", r)
	}
	if log, _ := os.ReadFile(filepath.Join(bin, "npm.log")); strings.Count(string(log), "install") != 1 {
		t.Fatalf("npm ran again: %q", log)
	}
}

func TestEnsureWithoutNpmOrWithoutAccess(t *testing.T) {
	bin := setup(t)
	var out bytes.Buffer
	r := Ensure(context.Background(), &out)
	if !r.NoNpm || len(r.Failed) != 1 || !strings.Contains(out.String(), "npm install -g @nbtest/lsp") {
		t.Fatalf("no npm: %+v\n%s", r, out.String())
	}
	fakeNPM(t, bin, "nbtest-lsp", true)
	out.Reset()
	r = Ensure(context.Background(), &out)
	if r.NoNpm || len(r.Failed) != 1 || !strings.Contains(out.String(), "without sudo") {
		t.Fatalf("EACCES: %+v\n%s", r, out.String())
	}
}

func TestEnsureOncePerVersion(t *testing.T) {
	bin := setup(t)
	fakeNPM(t, bin, "nbtest-lsp", false)
	data := t.TempDir()
	EnsureOnce(context.Background(), data, "0.26.0")
	if _, err := os.Stat(filepath.Join(bin, "nbtest-lsp")); err != nil {
		t.Fatal("not installed on the first start of a version")
	}
	// gone again: the same version does not try again, the next one does
	_ = os.Remove(filepath.Join(bin, "nbtest-lsp"))
	EnsureOnce(context.Background(), data, "0.26.0")
	if _, err := os.Stat(filepath.Join(bin, "nbtest-lsp")); err == nil {
		t.Fatal("tried again for the same version")
	}
	EnsureOnce(context.Background(), data, "0.27.0")
	if _, err := os.Stat(filepath.Join(bin, "nbtest-lsp")); err != nil {
		t.Fatal("not installed for a new version")
	}
}

// Every server installed here is one the editor's catalog runs (studio.LangServers), with the
// package its Install names: the two lists cannot drift apart.
func TestToolsAreTheCatalogs(t *testing.T) {
	for _, tool := range Tools {
		if tool.Command == "tsc" {
			continue // TypeScript itself, for typescript-language-server's tsserver
		}
		ok := false
		for _, ls := range studio.LangServers {
			for _, c := range ls.Candidates {
				if c[0] == tool.Command && strings.Contains(ls.Install, tool.Package) {
					ok = true
				}
			}
		}
		if !ok {
			t.Errorf("%s (%s) is not a catalog server installed with that package", tool.Command, tool.Package)
		}
	}
}

// A hub run as a service has a bare PATH; npm from nvm is only on the login shell's: it is found
// there and run with it.
func TestEnsureFindsNpmOnTheLoginShellsPath(t *testing.T) {
	setup(t)
	t.Setenv("PATH", "/usr/bin:/bin")
	nvm := t.TempDir()
	fakeNPM(t, nvm, "nbtest-lsp", false)
	loginPath = func() string { return nvm + ":/usr/bin:/bin" }
	r := Ensure(context.Background(), nil)
	if r.NoNpm || len(r.Installed) != 1 {
		t.Fatalf("%+v", r)
	}
	// and what it installed there is found next time
	if r := Ensure(context.Background(), nil); len(r.Present) != 1 {
		t.Fatalf("second %+v", r)
	}
}

// Without npm nothing is marked done: the next start tries again.
func TestEnsureOnceRetriesWithoutNpm(t *testing.T) {
	bin := setup(t)
	data := t.TempDir()
	EnsureOnce(context.Background(), data, "0.26.2")
	if _, err := os.Stat(filepath.Join(data, markerName)); err == nil {
		t.Fatal("marked done without npm")
	}
	fakeNPM(t, bin, "nbtest-lsp", false)
	EnsureOnce(context.Background(), data, "0.26.2")
	if _, err := os.Stat(filepath.Join(bin, "nbtest-lsp")); err != nil {
		t.Fatal("not installed once npm came")
	}
}
