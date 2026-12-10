package gitsvc

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/azamrizki/nextboard/internal/jobs"
)

// The ✦ button follows the conventional-commits skill (Settings › Skills): its text is the
// prompt's rules; with the skill off for the button the message is a plain subject and body.
func TestSuggestAIFollowsTheSkill(t *testing.T) {
	f := newFixture(t, true)
	f.initRepo()
	write(t, f.dir, "app.go", "package app\n")
	var req jobs.RunnerRequest
	f.svc.Runner = func(r jobs.RunnerRequest) (jobs.Job, error) { req = r; return jobs.Job{ID: "jb_x"}, nil }

	// nil: the built-in text
	if _, err := f.svc.SuggestAI(ctx(t), f.repo, nil, false); err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{`<skill name="conventional-commits">`, "## Breaking changes → major release", "fix → patch · feat → minor"} {
		if !strings.Contains(req.Prompt, want) {
			t.Errorf("prompt lacks %q", want)
		}
	}
	if string(req.Schema) != string(commitSchema) {
		t.Error("not the Conventional Commits schema")
	}

	// the owner's text reaches the model as it is
	f.svc.CommitRules = func() (string, bool) { return "# House rules\nAlways a scope.", true }
	if _, err := f.svc.SuggestAI(ctx(t), f.repo, nil, false); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(req.Prompt, "# House rules\nAlways a scope.") || strings.Contains(req.Prompt, "semantic-release") {
		t.Fatalf("prompt:\n%s", req.Prompt)
	}

	// off: free form
	f.svc.CommitRules = func() (string, bool) { return "ignored", false }
	if _, err := f.svc.SuggestAI(ctx(t), f.repo, nil, false); err != nil {
		t.Fatal(err)
	}
	if strings.Contains(req.Prompt, "Conventional Commits") || strings.Contains(req.Prompt, "<skill") || string(req.Schema) != string(freeSchema) {
		t.Fatalf("the skill is off, prompt:\n%s", req.Prompt)
	}
	raw, err := req.Transform("", json.RawMessage(`{"subject":"Let users sign in.","body":"They could not."}`))
	if err != nil {
		t.Fatal(err)
	}
	var out map[string]string
	if err := json.Unmarshal(raw, &out); err != nil || out["message"] != "Let users sign in\n\nThey could not." || out["subject"] != "Let users sign in" {
		t.Fatalf("result %s %v", raw, err)
	}
	if _, err := req.Transform("", json.RawMessage(`{"subject":" ","body":""}`)); err == nil {
		t.Fatal("an empty subject must fail")
	}
}
