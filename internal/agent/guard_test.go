package agent

import (
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

func TestCommandBlocked(t *testing.T) {
	patterns := []string{"git push --force", "git reset --hard", "*db:reset*", "rm -rf ~", "*drop database*"}
	blocked := map[string]string{
		"git push --force":                        "git push --force",
		"git push --force origin main":            "git push --force",
		"git push --force-with-lease":             "git push --force",
		"  git   push   --force  ":                "git push --force",
		"cd app && git reset --hard HEAD~1":       "git reset --hard",
		"make build; git reset --hard":            "git reset --hard",
		"true | git reset --hard":                 "git reset --hard",
		"(git reset --hard)":                      "git reset --hard",
		"echo $(git reset --hard)":                "git reset --hard",
		"echo `git reset --hard`":                 "git reset --hard",
		"FOO=1 BAR=2 git reset --hard":            "git reset --hard",
		"sudo git reset --hard":                   "git reset --hard",
		"env FOO=1 git reset --hard":              "git reset --hard",
		`bash -c "git reset --hard"`:              "git reset --hard",
		`sh -lc 'cd x && git reset --hard'`:       "git reset --hard",
		"npm run db:reset":                        "*db:reset*",
		"cd api && npm run db:reset -- --seed":    "*db:reset*",
		"rm -rf ~/projects":                       "rm -rf ~",
		`psql -c "drop database app"`:             "*drop database*",
		"mysql -e 'select 1; drop database app;'": "*drop database*",
		"git reset --hard\nrm -rf ~":              "git reset --hard",
	}
	for cmd, want := range blocked {
		if got := CommandBlocked(patterns, cmd); got != want {
			t.Errorf("%q: %q, want %q", cmd, got, want)
		}
	}
	for _, cmd := range []string{"", "git push", "git push origin main", "git reset HEAD~1", "git status", "npm test", "rm -rf build", "echo reset", "ls ~"} {
		if got := CommandBlocked(patterns, cmd); got != "" {
			t.Errorf("%q fell under %q", cmd, got)
		}
	}
	if got := CommandBlocked(nil, "git reset --hard"); got != "" {
		t.Errorf("no list: %q", got)
	}
}

func TestBlockedForEachCLI(t *testing.T) {
	patterns := []string{"git push --force", "npm run db:reset*", "*drop database*", "git push *--force"}
	claude := ClaudeAskRules(patterns)
	want := []string{"Bash(*git push --force*)", "Bash(*npm run db:reset*)", "Bash(*drop database*)", "Bash(*git push *--force*)"}
	if strings.Join(claude, "|") != strings.Join(want, "|") {
		t.Fatalf("claude %q", claude)
	}
	open := OpenCodeBash(patterns)
	if open["*"] != "allow" || open["*git push --force*"] != "ask" || open["*drop database*"] != "ask" || open["*npm run db:reset*"] != "ask" {
		t.Fatalf("opencode %v", open)
	}
	// Codex matches words from the start: what has "*" before its end stays out.
	rules := CodexRules(patterns)
	if strings.Count(rules, "prefix_rule(") != 2 || !strings.Contains(rules, `pattern = ["git", "push", "--force"], decision = "prompt"`) || !strings.Contains(rules, `["npm", "run", "db:reset"]`) {
		t.Fatalf("codex:\n%s", rules)
	}
	dir := t.TempDir()
	if err := WriteCodexRules(dir, patterns, false); err != nil {
		t.Fatal(err)
	}
	file := filepath.Join(dir, "rules", codexRulesFile)
	b, err := os.ReadFile(file)
	if err != nil || string(b) != rules {
		t.Fatalf("%v %s", err, b)
	}
	if err := WriteCodexRules(dir, nil, false); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(file); !os.IsNotExist(err) {
		t.Fatalf("an empty list leaves the file: %v", err)
	}
	if err := WriteCodexRules(t.TempDir(), nil, false); err != nil {
		t.Fatalf("nothing to remove: %v", err)
	}
}

func TestClaudeSettingsCarryBlocked(t *testing.T) {
	var v struct {
		Permissions struct {
			Ask []string `json:"ask"`
		} `json:"permissions"`
	}
	if err := json.Unmarshal([]byte(claudeSettings(false, "", false, []string{"git push --force"}, nil, nil, nil, nil)), &v); err != nil || len(v.Permissions.Ask) != 1 || v.Permissions.Ask[0] != "Bash(*git push --force*)" {
		t.Fatalf("%v %+v", err, v)
	}
	if s := claudeSettings(false, "", false, nil, nil, nil, nil, nil); strings.Contains(s, "permissions") {
		t.Fatalf("no list: %s", s)
	}
}

func TestSudoInvoked(t *testing.T) {
	for _, c := range []string{
		"sudo apt-get install -y nginx",
		"sudo",
		"/usr/bin/sudo -n true",
		"cd /srv && sudo systemctl restart nginx",
		"ls; sudo rm -rf /tmp/x",
		"echo pw | sudo -S true",
		"false || sudo true",
		"make & sudo true",
		"echo $(sudo cat /etc/shadow)",
		"echo `sudo id`",
		"env FOO=1 sudo id",
		"FOO=1 sudo id",
		"find . -name x | xargs sudo rm",
		"find . | xargs -0 -n1 sudo rm",
		"timeout 30 sudo id",
		"nice -n 5 sudo id",
		"nohup sudo id &",
		"doas id",
		"pkexec id",
		"su -c 'id' root",
		"su - root",
		"sudoedit /etc/hosts",
		`bash -c "sudo id"`,
		`sh -lc 'cd /x && sudo id'`,
		"if true; then sudo id; fi",
		"for f in a b; do sudo rm $f; done",
		"( sudo id )",
		"'sudo' id",
		"git status\nsudo id",
	} {
		if !SudoInvoked(c) {
			t.Errorf("not refused: %q", c)
		}
	}
	for _, c := range []string{
		"grep sudo /etc/group",
		"grep -r 'sudo' .",
		"cat /etc/sudoers.d/README",
		"man sudo",
		"which sudo doas",
		"apt-cache policy sudo",
		`git commit -m "docs: explain sudo_run"`,
		"echo use sudo_run",
		"ls -la /usr/bin/su",
		"sudo_run_helper --x",
		"env | grep SUDO",
		"timeout 30 make",
		"supervisorctl status",
	} {
		if SudoInvoked(c) {
			t.Errorf("refused: %q", c)
		}
	}
}

func TestSudoRefusedByEachCLI(t *testing.T) {
	// Claude Code: deny rules, which win over ask and allow in every mode.
	var v struct {
		Permissions struct {
			Deny []string `json:"deny"`
		} `json:"permissions"`
	}
	if err := json.Unmarshal([]byte(claudeSettings(false, "", false, nil, nil, ClaudeSudoDenyRules(), nil, nil)), &v); err != nil ||
		!slices.Contains(v.Permissions.Deny, "Bash(sudo *)") || !slices.Contains(v.Permissions.Deny, "Bash(su *)") || !slices.Contains(v.Permissions.Deny, "Bash(env *sudo *)") {
		t.Fatalf("%v %+v", err, v)
	}
	for _, r := range ClaudeSudoDenyRules() {
		if strings.HasPrefix(r, "Bash(*") {
			t.Fatalf("%s would refuse grep sudo too", r)
		}
	}
	// OpenCode: deny entries next to the blocked ones.
	if o := OpenCodeSudo(); o["sudo *"] != "deny" || o["doas *"] != "deny" || o["su"] != "deny" {
		t.Fatalf("opencode %v", o)
	}
	// Codex: forbidden rules, with the pointer to sudo_run.
	dir := t.TempDir()
	if err := WriteCodexRules(dir, nil, true); err != nil {
		t.Fatal(err)
	}
	b, _ := os.ReadFile(filepath.Join(dir, "rules", codexRulesFile))
	if !strings.Contains(string(b), `prefix_rule(pattern = ["sudo"], decision = "forbidden", justification = "Use the sudo_run tool`) {
		t.Fatalf("codex:\n%s", b)
	}
	// NextCode's own agent: in its guard.
	if g := nextcodeGuard(nil, nil, true); g != `{"blocked":[],"noSudo":true}` {
		t.Fatalf("nextcode guard %s", g)
	}
	if g := nextcodeGuard(nil, nil, false); g != "" {
		t.Fatalf("nextcode guard without anything %s", g)
	}
}
