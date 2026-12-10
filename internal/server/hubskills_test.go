package server

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/azamrizki/nextboard/internal/machine"
	"github.com/azamrizki/nextboard/internal/session"
	"github.com/azamrizki/nextboard/internal/skills/builtin"
)

func findSkillItem(t *testing.T, list map[string]any, name string) map[string]any {
	t.Helper()
	for _, it := range list["items"].([]any) {
		if m := it.(map[string]any); m["name"] == name {
			return m
		}
	}
	return nil
}

func skillAgent(it map[string]any, kind string) map[string]any {
	m, _ := it["agents"].(map[string]any)[kind].(map[string]any)
	return m
}

// Settings › Skills (docs/API-agents.md §31): the built-in skill is there and on, its state is
// set per agent, a copy goes into the owner's skills, and a project's skills are shown read only.
func TestHubSkillsAPI(t *testing.T) {
	h := newTestHub(t)
	h.setup()
	if b, err := os.ReadFile(builtin.Path(h.srv.builtinSkillsDir(), "conventional-commits")); err != nil || !strings.Contains(string(b), "# Conventional Commits 1.0.0") {
		t.Fatalf("the built-in skill is not written: %v", err)
	}
	_, list := h.do("GET", "/api/skills/hub", nil, nil)
	cc := findSkillItem(t, list, "conventional-commits")
	if cc == nil || cc["source"] != "builtin" || cc["version"] != float64(1) || cc["enabled"] != true || cc["readOnly"] != true || skillAgent(cc, "commit")["on"] != true || skillAgent(cc, "claude")["setting"] != "inherit" {
		t.Fatalf("built-in skill %v", cc)
	}
	if st, one := h.do("GET", "/api/skills/hub/builtin/conventional-commits", nil, nil); st != 200 || !strings.Contains(one["content"].(string), "name: conventional-commits") || !strings.HasPrefix(one["body"].(string), "# Conventional Commits") {
		t.Fatalf("content %d %v", st, one)
	}
	if st, _ := h.do("GET", "/api/skills/hub/yours/conventional-commits", nil, nil); st != 404 {
		t.Fatalf("a built-in skill as the owner's: %d", st)
	}

	// per agent, then the switch
	st, it := h.do("PUT", "/api/skills/hub/conventional-commits/state", map[string]any{"agents": map[string]any{"codex": "off", "claude": "on"}}, nil)
	if st != 200 || skillAgent(it, "codex")["on"] != false || skillAgent(it, "codex")["setting"] != "off" || skillAgent(it, "opencode")["on"] != true {
		t.Fatalf("state %d %v", st, it)
	}
	_, it = h.do("PUT", "/api/skills/hub/conventional-commits/state", map[string]any{"enabled": false}, nil)
	if it["enabled"] != false || skillAgent(it, "opencode")["on"] != false || skillAgent(it, "claude")["on"] != true {
		t.Fatalf("switch off %v", it)
	}
	_, it = h.do("PUT", "/api/skills/hub/conventional-commits/state", map[string]any{"enabled": true, "agents": map[string]any{"codex": "inherit", "claude": "inherit"}}, nil)
	if it["enabled"] != true || skillAgent(it, "codex")["setting"] != "inherit" || skillAgent(it, "codex")["on"] != true {
		t.Fatalf("back to inherit %v", it)
	}
	if set := h.srv.settings.View().Skills; len(set.Enabled) != 0 || len(set.Agents["codex"]) != 0 {
		t.Fatalf("inherit leaves entries: %+v", set)
	}
	for _, bad := range []map[string]any{{"agents": map[string]any{"gemini": "on"}}, {"agents": map[string]any{"claude": "maybe"}}, {}} {
		if st, _ := h.do("PUT", "/api/skills/hub/conventional-commits/state", bad, nil); st != 400 {
			t.Errorf("%v: %d", bad, st)
		}
	}
	if st, _ := h.do("PUT", "/api/skills/hub/nope/state", map[string]any{"enabled": false}, nil); st != 404 {
		t.Errorf("unknown skill %d", st)
	}

	// the owner's: no built-in name, a copy to edit, no commit button
	if st, _ := h.do("PUT", "/api/nextcode/skills/conventional-commits", map[string]any{"description": "x", "body": "y"}, nil); st != 409 {
		t.Fatalf("an owner's skill with a built-in name: %d", st)
	}
	st, dup := h.do("POST", "/api/skills/hub/conventional-commits/duplicate", nil, nil)
	if st != 200 || dup["name"] != "conventional-commits-mine" || !strings.Contains(dup["body"].(string), "## Breaking changes") {
		t.Fatalf("duplicate %d %v", st, dup)
	}
	if _, dup = h.do("POST", "/api/skills/hub/conventional-commits/duplicate", map[string]any{}, nil); dup["name"] != "conventional-commits-mine-2" {
		t.Fatalf("second copy %v", dup)
	}
	_, list = h.do("GET", "/api/skills/hub", nil, nil)
	mine := findSkillItem(t, list, "conventional-commits-mine")
	if mine == nil || mine["source"] != "yours" || mine["readOnly"] != false || mine["enabled"] != true || skillAgent(mine, "commit") != nil {
		t.Fatalf("the copy %v", mine)
	}
	if st, _ := h.do("PUT", "/api/skills/hub/conventional-commits-mine/state", map[string]any{"agents": map[string]any{"commit": "on"}}, nil); st != 400 {
		t.Fatalf("the commit button for an owner's skill: %d", st)
	}
	h.do("PUT", "/api/skills/hub/conventional-commits-mine/state", map[string]any{"enabled": false, "agents": map[string]any{"claude": "on"}}, nil)
	if st, _ := h.do("DELETE", "/api/nextcode/skills/conventional-commits-mine", nil, nil); st != 200 {
		t.Fatalf("delete %d", st)
	}
	if set := h.srv.settings.View().Skills; set.Setting("claude", "conventional-commits-mine") != "" || !set.On("conventional-commits-mine") {
		t.Fatalf("a deleted skill keeps its settings: %+v", set)
	}

	// a project's skills: read only, loaded by the CLIs themselves
	dir := t.TempDir()
	write := func(p, text string) {
		_ = os.MkdirAll(filepath.Dir(p), 0o755)
		if err := os.WriteFile(p, []byte(text), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	write(filepath.Join(dir, ".claude", "skills", "db-migrate", "SKILL.md"), "---\nname: db-migrate\ndescription: Make a migration.\n---\n\nRun make migrate.\n")
	_, p := h.do("POST", "/api/projects", map[string]any{"machineId": "local", "path": dir, "name": "Shop"}, nil)
	_, list = h.do("GET", "/api/skills/hub", nil, nil)
	db := findSkillItem(t, list, "db-migrate")
	if db == nil || db["source"] != "project" || db["readOnly"] != true || db["projectName"] != "Shop" || db["description"] != "Make a migration." || skillAgent(db, "nextcode") != nil {
		t.Fatalf("project skill %v", db)
	}
	if st, one := h.do("GET", "/api/skills/hub/project/db-migrate?project="+p["id"].(string), nil, nil); st != 200 || one["body"] != "Run make migrate." {
		t.Fatalf("project skill content %d %v", st, one)
	}
	if st, _ := h.do("PUT", "/api/skills/hub/db-migrate/state", map[string]any{"enabled": false}, nil); st != 404 {
		t.Fatalf("a project's skill was set: %d", st)
	}
}

// The skills that are on reach each agent the way it takes them, and none that is off.
func TestHubSkillsReachAgents(t *testing.T) {
	h := newTestHub(t)
	pid, _, dir := orchSetup(t, h)
	launch := func(agentID string) (string, string) {
		t.Helper()
		c, err := h.srv.launchContext(session.Spec{ID: "s_skills01", Agent: agentID, MachineID: machine.LocalID, ProjectID: pid, Cwd: dir})
		if err != nil || c == nil {
			t.Fatalf("%s: %v", agentID, err)
		}
		return c.Prompt, c.SkillsDir
	}
	set := func(state map[string]any) {
		t.Helper()
		if st, r := h.do("PUT", "/api/skills/hub/conventional-commits/state", state, nil); st != 200 {
			t.Fatalf("state %d %v", st, r)
		}
	}

	// Claude Code: the hub's plugin
	_, plugin := launch("claude")
	if plugin == "" {
		t.Fatal("claude: no plugin folder")
	}
	if b, err := os.ReadFile(filepath.Join(plugin, "skills", "conventional-commits", "SKILL.md")); err != nil || !strings.Contains(string(b), "# Conventional Commits 1.0.0") {
		t.Fatalf("plugin skill: %v", err)
	}
	if b, err := os.ReadFile(filepath.Join(plugin, ".claude-plugin", "plugin.json")); err != nil || !strings.Contains(string(b), `"name": "nextboard"`) {
		t.Fatalf("plugin manifest: %s %v", b, err)
	}
	// Codex and OpenCode: named in the prompt, with the file in that folder
	for _, a := range []string{"codex", "opencode"} {
		prompt, _ := launch(a)
		if !strings.Contains(prompt, "- conventional-commits: Write commit messages in Conventional Commits 1.0.0 form.") ||
			!strings.Contains(prompt, filepath.Join(plugin, "skills", "conventional-commits", "SKILL.md")) {
			t.Fatalf("%s prompt:\n%s", a, prompt)
		}
	}
	// NextCode: its prompt, the file where the hub keeps it
	sp := session.Spec{ID: "s_skills02", Agent: "nextcode-api", MachineID: machine.LocalID, ProjectID: pid, Cwd: dir}
	nc := func() string {
		t.Helper()
		c, err := h.srv.launchContext(sp)
		if err != nil || c == nil {
			t.Fatalf("nextcode: %v", err)
		}
		return c.Prompt
	}
	if p := nc(); !strings.Contains(p, "- conventional-commits: ") || !strings.Contains(p, builtin.Path(h.srv.builtinSkillsDir(), "conventional-commits")) {
		t.Fatalf("nextcode prompt:\n%s", p)
	}
	if rules, on := h.srv.commitSkill(); !on || !strings.Contains(rules, "## Release mapping") {
		t.Fatalf("commit button: %v", on)
	}

	// off for some
	set(map[string]any{"agents": map[string]any{"claude": "off", "codex": "off", "nextcode": "off", "commit": "off"}})
	if _, plugin := launch("claude"); plugin != "" {
		t.Fatal("claude got a plugin with the skill off")
	}
	if prompt, _ := launch("codex"); strings.Contains(prompt, "conventional-commits") {
		t.Fatal("codex got the skill")
	}
	if prompt, _ := launch("opencode"); !strings.Contains(prompt, "conventional-commits") {
		t.Fatal("opencode lost the skill")
	}
	if strings.Contains(nc(), "conventional-commits") {
		t.Fatal("nextcode got the skill")
	}
	if _, on := h.srv.commitSkill(); on {
		t.Fatal("the commit button follows the skill with it off")
	}
	// off everywhere, on for one
	set(map[string]any{"enabled": false, "agents": map[string]any{"claude": "inherit", "codex": "on", "nextcode": "inherit", "commit": "inherit"}})
	if prompt, _ := launch("opencode"); strings.Contains(prompt, "conventional-commits") {
		t.Fatal("opencode got the skill with it off")
	}
	if prompt, _ := launch("codex"); !strings.Contains(prompt, "conventional-commits") {
		t.Fatal("codex lost the skill it is on for")
	}
}

// The owner's skills of before Settings › Skills stay NextCode's only; later ones follow the switch.
func TestOldSkillsStayNextCodes(t *testing.T) {
	h := newTestHub(t)
	h.srv.settings.Patch([]byte(`{"skills":{"scoped":false}}`))
	if _, err := h.srv.ncKit.PutSkill("release-check", "Before a release", "Run the tests."); err != nil {
		t.Fatal(err)
	}
	if err := h.srv.scopeOldSkills(); err != nil {
		t.Fatal(err)
	}
	set := h.srv.settings.View().Skills
	if !set.Scoped || set.For("claude", "release-check") || set.For("codex", "release-check") || !set.For("nextcode", "release-check") {
		t.Fatalf("after the move: %+v", set)
	}
	if _, err := h.srv.ncKit.PutSkill("deploy", "Deploy it", "Ask first."); err != nil {
		t.Fatal(err)
	}
	if err := h.srv.scopeOldSkills(); err != nil {
		t.Fatal(err)
	}
	if set := h.srv.settings.View().Skills; !set.For("claude", "deploy") {
		t.Fatalf("a new skill does not follow its switch: %+v", set)
	}
}
