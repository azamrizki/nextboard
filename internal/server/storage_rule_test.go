package server

import (
	"strings"
	"testing"

	"github.com/azamrizki/nextboard/internal/machine"
	"github.com/azamrizki/nextboard/internal/session"
)

// Every agent of a project launched with context is told where it keeps files on servers:
// ~/.nextboard-agents/<project id>/<kind>/ here, ~/.nextboard/<project id>/<kind>/ on a server,
// never /tmp; a console in no project is not.
func TestLaunchStorageRule(t *testing.T) {
	h := newTestHub(t)
	pid, _, dir := orchSetup(t, h)
	prompt := func(projectID string) string {
		t.Helper()
		c, err := h.srv.launchContext(session.Spec{ID: "s_storage01", Agent: "fake-claude", MachineID: machine.LocalID, ProjectID: projectID, Cwd: dir})
		if err != nil || c == nil {
			t.Fatalf("launch: %v", err)
		}
		return c.Prompt
	}
	p := prompt(pid)
	for _, want := range []string{"~/.nextboard-agents/" + pid + "/", "~/.nextboard/" + pid + "/", "T=~/.nextboard-agents/" + pid + "/tmp;", h.srv.st.Dir + " is NextBoard's own data folder"} {
		if !strings.Contains(p, want) {
			t.Fatalf("the prompt lacks %q:\n%s", want, p)
		}
	}
	if strings.Contains(prompt(""), "~/.nextboard/") {
		t.Fatal("a console in no project got the rule")
	}
}
