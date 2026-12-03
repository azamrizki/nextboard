// Package edtools installs the tools the code editor relies on that do not come with NextBoard:
// the language servers installed with npm (TypeScript, Vue, Tailwind CSS, PHP, YAML, Bash;
// docs/API-studio.md §7.3). They are
// set up when NextBoard is installed or updated (`nextboard install`, `nextboard update`, and the
// hub itself once per version, which covers an update from the web), and by `nextboard tools`.
// Never with sudo: a machine whose npm needs it is told the command to run.
package edtools

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"

	"github.com/azamrizki/nextboard/internal/machine"
)

// Tool is one command the editor runs, and the npm package that brings it.
type Tool struct {
	Command string
	Package string
	// For says what it gives, for the messages.
	For string
}

// Tools are those NextBoard sets up: the language servers of the editor's catalog that npm
// installs (studio/lsp.go), in the order they are installed. TypeScript's server reads tsserver
// from a TypeScript up to 6 beside it; TypeScript itself is installed only where there is no tsc
// at all, so a TypeScript the owner installed is never replaced.
var Tools = []Tool{
	{Command: "tsc", Package: "typescript@6", For: "the TypeScript and JavaScript server's tsserver"},
	{Command: "typescript-language-server", Package: "typescript-language-server", For: "TypeScript and JavaScript in the code editor"},
	{Command: "vue-language-server", Package: "@vue/language-server", For: "Vue in the code editor"},
	{Command: "tailwindcss-language-server", Package: "@tailwindcss/language-server", For: "Tailwind CSS suggestions in the code editor"},
	{Command: "intelephense", Package: "intelephense", For: "PHP in the code editor"},
	{Command: "yaml-language-server", Package: "yaml-language-server", For: "YAML in the code editor"},
	{Command: "bash-language-server", Package: "bash-language-server", For: "shell scripts in the code editor"},
}

// installMax bounds one npm install.
const installMax = 5 * time.Minute

// extraPath is where per-user installs usually are, also when a login shell left them out (the
// language servers are looked up the same way, studio/lsp.go).
const extraPath = "$HOME/.npm-global/bin:$HOME/.local/bin:$HOME/.bun/bin"

// loginPath is the PATH of the user's interactive login shell, as the hub's own commands and the
// editor's language servers get it (machine.Local): a hub run as a service has a bare PATH of its
// own, and Node.js from nvm, asdf or fnm is only on the one the shell's rc file makes. Tests replace it.
var loginPath = func() string { return machine.NewLocal(machine.Config{}).LoginPath() }

// searchPath is where commands are looked for and npm runs: the login shell's PATH, this
// process's, then the usual per-user folders.
func searchPath() string {
	home, _ := os.UserHomeDir()
	var parts []string
	seen := map[string]bool{}
	for _, list := range []string{loginPath(), os.Getenv("PATH"), strings.ReplaceAll(extraPath, "$HOME", home)} {
		for _, d := range filepath.SplitList(list) {
			if d != "" && !seen[d] {
				seen[d] = true
				parts = append(parts, d)
			}
		}
	}
	return strings.Join(parts, string(os.PathListSeparator))
}

// lookIn is the path of name in one of path's folders, "" when none has it.
func lookIn(path, name string) string {
	for _, d := range filepath.SplitList(path) {
		f := filepath.Join(d, name)
		if st, err := os.Stat(f); err == nil && !st.IsDir() && st.Mode()&0o111 != 0 {
			return f
		}
	}
	return ""
}

// Result says what Ensure did.
type Result struct {
	// Present were there already; Installed were installed now; Failed could not be.
	Present, Installed, Failed []string
	// NoNpm: npm is not on this machine, so nothing could be installed.
	NoNpm bool
}

// Ensure installs each tool that is missing, telling out what it does (nil: quiet).
func Ensure(ctx context.Context, out io.Writer) Result {
	say := func(format string, a ...any) {
		if out != nil {
			fmt.Fprintf(out, format+"\n", a...)
		}
	}
	var r Result
	var missing []Tool
	path := searchPath()
	for _, t := range Tools {
		if lookIn(path, t.Command) != "" {
			r.Present = append(r.Present, t.Package)
		} else {
			missing = append(missing, t)
		}
	}
	if len(missing) == 0 {
		return r
	}
	npm := lookIn(path, "npm")
	if npm == "" {
		r.NoNpm = true
		for _, t := range missing {
			r.Failed = append(r.Failed, t.Package)
			say("Not installed: %s (%s). It needs npm: install Node.js, then run: npm install -g %s", t.Package, t.For, t.Package)
		}
		return r
	}
	for _, t := range missing {
		say("Installing %s (%s)…", t.Package, t.For)
		c, cancel := context.WithTimeout(ctx, installMax)
		cmd := exec.CommandContext(c, npm, "install", "-g", "--no-fund", "--no-audit", t.Package)
		// npm runs node by name: the same PATH it was found on
		cmd.Env = append(withoutPath(os.Environ()), "PATH="+path)
		b, err := cmd.CombinedOutput()
		cancel()
		if err != nil {
			r.Failed = append(r.Failed, t.Package)
			msg := lastLine(string(b))
			if strings.Contains(string(b), "EACCES") {
				msg = "npm cannot write its global folder without sudo"
			}
			say("Not installed: %s: %s. Run it yourself: npm install -g %s (with sudo if your npm needs it)", t.Package, msg, t.Package)
			continue
		}
		r.Installed = append(r.Installed, t.Package)
		say("Installed %s.", t.Package)
	}
	return r
}

func withoutPath(env []string) []string {
	out := env[:0:0]
	for _, kv := range env {
		if !strings.HasPrefix(kv, "PATH=") {
			out = append(out, kv)
		}
	}
	return out
}

func lastLine(s string) string {
	lines := strings.Split(strings.TrimSpace(s), "\n")
	for i := len(lines) - 1; i >= 0; i-- {
		if l := strings.TrimSpace(lines[i]); l != "" {
			return l
		}
	}
	return "npm failed"
}

// markerName records the version whose tools were seen to, in the data folder.
const markerName = "editor-tools.json"

// EnsureOnce runs Ensure once per NextBoard version (the hub at start, after an install or an
// update from the web), in the background of the caller, logging what it did. A version already
// seen to is not tried again; one whose npm was not found is, at the next start.
func EnsureOnce(ctx context.Context, dataDir, version string) {
	path := filepath.Join(dataDir, markerName)
	var mark struct {
		Version string `json:"version"`
	}
	if b, err := os.ReadFile(path); err == nil && json.Unmarshal(b, &mark) == nil && mark.Version == version {
		return
	}
	r := Ensure(ctx, nil)
	if ctx.Err() != nil {
		return
	}
	switch {
	case len(r.Installed) > 0:
		log.Printf("editor tools: installed %s", strings.Join(r.Installed, ", "))
	case r.NoNpm:
		log.Printf("editor tools: npm not found, so %s is not installed", strings.Join(r.Failed, ", "))
	case len(r.Failed) > 0:
		log.Printf("editor tools: could not install %s (npm install -g by hand)", strings.Join(r.Failed, ", "))
	}
	// without npm nothing was tried: the next start tries again (npm may come, or be found then)
	if r.NoNpm {
		return
	}
	b, _ := json.Marshal(map[string]string{"version": version})
	if err := os.WriteFile(path, b, 0o600); err != nil {
		log.Printf("editor tools: %v", err)
	}
}
