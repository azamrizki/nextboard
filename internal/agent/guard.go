package agent

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
)

// Blocked commands (docs/API-orchestration.md §12): the owner's list of commands an agent
// needs their approval for, enforced by the CLI itself or, for the hub's own bash tool, by
// the hub. A model can talk itself past an instruction but not past this. It is still no
// sandbox: an agent with a shell can write a script that does the same thing.
//
// A pattern is the start of a command: "git push --force" also covers what comes after it.
// "*" stands for anything, so "*db:reset*" finds it anywhere in the command.

// codexRulesFile is ours inside a config folder the hub made.
const codexRulesFile = "nextboard.rules"

// anywhere is a pattern for a CLI that matches the text it is about to run. Claude Code only
// strips a few wrappers, and "Bash(rm *)" does not stop `bash -c 'rm x'`, so the pattern may
// sit anywhere in the text. A commit message quoting the command also asks, which is the
// right side to err on.
func anywhere(p string) string {
	return "*" + strings.TrimPrefix(strings.TrimSuffix(p, "*"), "*") + "*"
}

// ClaudeAskRules are permission rules: the CLI asks in the console before running it. Its
// documentation says ask rules hold in every mode, bypassPermissions included.
func ClaudeAskRules(patterns []string) []string {
	out := make([]string, 0, len(patterns))
	for _, p := range patterns {
		out = append(out, "Bash("+anywhere(p)+")")
	}
	return out
}

// OpenCodeBash is the bash entry of OpenCode's permission config. The last match wins, and
// the keys go out sorted, so "*" comes first.
func OpenCodeBash(patterns []string) map[string]string {
	out := map[string]string{"*": "allow"}
	for _, p := range patterns {
		out[anywhere(p)] = "ask"
	}
	return out
}

// CodexRules is an execpolicy file. Codex matches whole words from the start of a command,
// so a pattern with "*" anywhere but its end cannot be written for it.
func CodexRules(patterns []string) string {
	var b strings.Builder
	for _, p := range patterns {
		p = strings.TrimSuffix(p, "*")
		if strings.Contains(p, "*") {
			continue
		}
		words := strings.Fields(p)
		if len(words) == 0 {
			continue
		}
		quoted := make([]string, len(words))
		for i, w := range words {
			quoted[i] = tomlString(w) // a JSON string is a Starlark string
		}
		fmt.Fprintf(&b, "prefix_rule(pattern = [%s], decision = \"prompt\", justification = \"Blocked by the owner in NextBoard\")\n", strings.Join(quoted, ", "))
	}
	return b.String()
}

// WriteCodexRules puts the rules in a Codex config folder, which all its consoles share;
// no rules, no file. noSudo adds the rules that refuse sudo in its shell.
func WriteCodexRules(codexHome string, patterns []string, noSudo bool) error {
	file := filepath.Join(codexHome, "rules", codexRulesFile)
	rules := CodexRules(patterns)
	if noSudo {
		rules += codexSudoRules()
	}
	if rules == "" {
		if err := os.Remove(file); err != nil && !os.IsNotExist(err) {
			return err
		}
		return nil
	}
	if err := os.MkdirAll(filepath.Dir(file), 0o700); err != nil {
		return err
	}
	return os.WriteFile(file, []byte(rules), 0o600)
}

// nextcodeGuard is NB_NEXTCODE_GUARD: what NextCode's own agent enforces itself, the commands
// that ask the owner first, the project's sandbox and whether sudo is refused. "" when there is
// none of them.
func nextcodeGuard(blocked []string, sb *Sandbox, noSudo bool) string {
	if len(blocked) == 0 && sb == nil && !noSudo {
		return ""
	}
	type sandbox struct {
		Network bool     `json:"network"`
		Write   []string `json:"write"`
	}
	g := struct {
		Blocked []string `json:"blocked"`
		Sandbox *sandbox `json:"sandbox,omitempty"`
		NoSudo  bool     `json:"noSudo,omitempty"`
	}{Blocked: append([]string{}, blocked...), NoSudo: noSudo}
	if sb != nil {
		g.Sandbox = &sandbox{Network: sb.Network, Write: append([]string{}, sb.Write...)}
	}
	b, _ := json.Marshal(g)
	return string(b)
}

var (
	commandSeparators = regexp.MustCompile("&&|\\|\\||[;|&\\n()`{}]")
	commandEnvPrefix  = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]*=\S*$`)
	commandWrappers   = []string{"sudo", "env", "command", "exec", "nohup", "time", "nice"}
	commandShellC     = regexp.MustCompile(`^(?:ba|z|da)?sh\s+-l?c\s+(.+)$`)
)

// CommandBlocked returns the pattern a command falls under, "" when none. Each part of a
// compound command is looked at on its own. It splits without reading quotes, so it may
// look at too much, which errs on the side of asking.
func CommandBlocked(patterns []string, command string) string {
	if len(patterns) == 0 {
		return ""
	}
	for _, part := range commandParts(command, 0) {
		for _, p := range patterns {
			if blockedMatch(p, part) {
				return p
			}
		}
	}
	return ""
}

func commandParts(command string, depth int) []string {
	var out []string
	for _, raw := range commandSeparators.Split(command, -1) {
		words := strings.Fields(raw)
		for len(words) > 0 && (commandEnvPrefix.MatchString(words[0]) || slices.Contains(commandWrappers, words[0])) {
			words = words[1:]
		}
		if len(words) == 0 {
			continue
		}
		part := strings.Join(words, " ")
		if m := commandShellC.FindStringSubmatch(part); m != nil && depth < 3 {
			out = append(out, commandParts(strings.Trim(m[1], `"'`), depth+1)...)
			continue
		}
		out = append(out, part)
	}
	// What a split would cut in two is still found in the whole.
	if depth == 0 {
		out = append(out, strings.Join(strings.Fields(command), " "))
	}
	return out
}

// blockedMatch: a pattern covers the start of a command, and "*" stands for anything.
func blockedMatch(pattern, command string) bool {
	pieces := strings.Split(strings.Join(strings.Fields(pattern), " "), "*")
	if !strings.HasPrefix(command, pieces[0]) {
		return false
	}
	rest := command[len(pieces[0]):]
	for _, piece := range pieces[1:] {
		i := strings.Index(rest, piece)
		if i < 0 {
			return false
		}
		rest = rest[i+len(piece):]
	}
	return true
}

// ---- sudo in an agent's own shell (docs/API-vault.md, "sudo_run") ----
//
// The owner keeps the sudo password in the vault and an agent runs a root command through the
// hub's sudo_run, which the owner approves and the hub logs. sudo in the agent's own shell is
// refused, so that no root command goes around that and no password prompt hangs a console.
// Like the blocked commands this is a guard and no sandbox: a script the agent writes can still
// call sudo.

// SudoRefused is what an agent reads when its shell would run sudo.
const SudoRefused = "Use the sudo_run tool: sudo here is refused so every root command is approved and logged."

var (
	// sudoPrograms run a command as another user.
	sudoPrograms = []string{"sudo", "sudoedit", "doas", "pkexec", "su"}
	// sudoWrappers run the words after them as a command; shell keywords start one as well.
	sudoWrappers = []string{"env", "command", "builtin", "exec", "nohup", "time", "nice", "ionice", "timeout", "stdbuf",
		"xargs", "setsid", "noglob", "then", "do", "else", "elif", "if", "while", "until", "!"}
	sudoArg = regexp.MustCompile(`^(-.*|[0-9.]+[smhd]?)$`)
)

// SudoInvoked reports whether a shell command runs sudo (or doas, pkexec, su) as a command, in
// any part of a compound command, behind env, xargs and the like, or in sh -c. A word sudo
// elsewhere, as in grep sudo file, is not. It splits without reading quotes, so a quoted
// "a; sudo b" counts too, which errs on the side of refusing.
func SudoInvoked(command string) bool {
	return sudoIn(command, 0)
}

func sudoIn(command string, depth int) bool {
	for _, raw := range commandSeparators.Split(command, -1) {
		words := strings.Fields(raw)
		wrapped := false
	strip:
		for len(words) > 0 {
			w := words[0]
			switch {
			case commandEnvPrefix.MatchString(w):
			case slices.Contains(sudoWrappers, w):
				wrapped = true
			case wrapped && sudoArg.MatchString(w): // timeout 30, nice -n 5, xargs -0
			default:
				break strip
			}
			words = words[1:]
		}
		if len(words) == 0 {
			continue
		}
		name := strings.Trim(words[0], `"'\`)
		if i := strings.LastIndexByte(name, '/'); i >= 0 {
			name = name[i+1:]
		}
		if slices.Contains(sudoPrograms, name) {
			return true
		}
		if m := commandShellC.FindStringSubmatch(strings.Join(words, " ")); m != nil && depth < 3 && sudoIn(strings.Trim(m[1], `"'`), depth+1) {
			return true
		}
	}
	return false
}

// ClaudeSudoDenyRules are permission rules that refuse sudo in Claude Code's Bash. Claude Code
// applies a deny rule to every part of a compound command, past leading assignments and the
// wrappers it strips (timeout, nice, nohup, …); env and xargs it does not strip.
func ClaudeSudoDenyRules() []string {
	var out []string
	for _, p := range sudoPrograms {
		out = append(out, "Bash("+p+" *)")
	}
	for _, p := range sudoPrograms {
		out = append(out, "Bash(env *"+p+" *)", "Bash(xargs *"+p+" *)")
	}
	return out
}

// OpenCodeSudo are the entries of OpenCode's bash permission that refuse sudo.
func OpenCodeSudo() map[string]string {
	out := map[string]string{}
	for _, p := range sudoPrograms {
		out[p] = "deny"
		out[p+" *"] = "deny"
	}
	return out
}

// codexSudoRules refuse sudo in Codex's shell, which matches each command of a script.
func codexSudoRules() string {
	var b strings.Builder
	for _, p := range sudoPrograms {
		fmt.Fprintf(&b, "prefix_rule(pattern = [%s], decision = \"forbidden\", justification = %s)\n", tomlString(p), tomlString(SudoRefused))
	}
	return b.String()
}
