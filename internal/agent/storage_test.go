package agent

import (
	"strings"
	"testing"
)

// The convention names the project's folders here and on a server, every kind, the scratch rules
// and the hub's data folder, and is left out of a console in no project.
func TestStorageRule(t *testing.T) {
	r := StorageRule("p_ab12cd34ef", "/home/me/.nextboard/")
	for _, want := range []string{
		"on this computer, where your commands run (NextBoard runs here), under ~/.nextboard-agents/p_ab12cd34ef/",
		"On a server you reach (over ssh or NextBoard's server tools), under ~/.nextboard/p_ab12cd34ef/",
		"backups/", "secrets/", "scripts/", "nginx/", "data/", "tmp/ (scratch files)",
		"T=~/.nextboard-agents/p_ab12cd34ef/tmp;", "on a server, T=~/.nextboard/p_ab12cd34ef/tmp", "never in /tmp",
		"install -d -m 700", "$(umask 077; mktemp -p", "trap 'rm -f \"$f\"' EXIT", "Never set umask 077 for the whole shell",
		"sudo -u", "/home/me/.nextboard is NextBoard's own data folder: never create, write or delete anything in it",
	} {
		if !strings.Contains(r, want) {
			t.Fatalf("the rule lacks %q:\n%s", want, r)
		}
	}
	if StorageRule("", "/x") != "" {
		t.Fatal("a console in no project gets no rule")
	}
}
