package agent

import (
	"strings"
	"testing"
)

// The convention names the project's own folder, every kind, the scratch rules and the hub's
// data folder, and is left out of a console in no project.
func TestStorageRule(t *testing.T) {
	r := StorageRule("p_ab12cd34ef", "/home/me/.nextboard/")
	for _, want := range []string{
		"~/.nextboard/p_ab12cd34ef/backups/", "~/.nextboard/p_ab12cd34ef/secrets/", "~/.nextboard/p_ab12cd34ef/scripts/",
		"~/.nextboard/p_ab12cd34ef/nginx/", "~/.nextboard/p_ab12cd34ef/data/", "~/.nextboard/p_ab12cd34ef/tmp/, never in /tmp",
		"install -d -m 700", "$(umask 077; mktemp -p", "trap 'rm -f \"$f\"' EXIT", "Never set umask 077 for the whole shell",
		"sudo -u", "/home/me/.nextboard is NextBoard's own data folder",
	} {
		if !strings.Contains(r, want) {
			t.Fatalf("the rule lacks %q:\n%s", want, r)
		}
	}
	if StorageRule("", "/x") != "" {
		t.Fatal("a console in no project gets no rule")
	}
}
