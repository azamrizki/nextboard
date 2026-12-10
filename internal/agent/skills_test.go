package agent

import (
	"encoding/json"
	"strings"
	"testing"
)

// The hub's skills (docs/API-agents.md §31): Claude Code loads the folder as a plugin, on This PC
// and for a server alike; OpenCode may read it here; nothing when there is none.
func TestSkillsDirLaunch(t *testing.T) {
	ctx := func(dir string, remote bool) *LaunchContext {
		return &LaunchContext{MCPURL: "http://127.0.0.1:1/nb/mcp/s", WorkDir: "/home/me/shop", SkillsDir: dir, Remote: remote}
	}
	claude, _ := builtinByID("claude")
	for _, remote := range []bool{false, true} {
		p, err := Build(claude, Options{Mode: ModeFresh, Context: ctx("/data/skills/plugin-ab12", remote)})
		if err != nil {
			t.Fatal(err)
		}
		if wrap := envMap(p.Env)["NB_WRAP"]; !strings.Contains(wrap, "--plugin-dir /data/skills/plugin-ab12") {
			t.Fatalf("claude (remote %v): no --plugin-dir in %s", remote, wrap)
		}
	}
	p, _ := Build(claude, Options{Mode: ModeFresh, Context: ctx("", false)})
	if strings.Contains(envMap(p.Env)["NB_WRAP"], "--plugin-dir") {
		t.Fatal("claude: --plugin-dir without skills")
	}

	opencode, _ := builtinByID("opencode")
	var cfg struct {
		Permission map[string]any `json:"permission"`
	}
	p, _ = Build(opencode, Options{Mode: ModeFresh, Context: ctx("/data/skills/plugin-ab12", false)})
	if err := json.Unmarshal([]byte(envMap(p.Env)["OPENCODE_CONFIG_CONTENT"]), &cfg); err != nil {
		t.Fatal(err)
	}
	if ext, _ := cfg.Permission["external_directory"].(map[string]any); ext["/data/skills/plugin-ab12/*"] != "allow" {
		t.Fatalf("opencode: %v", cfg.Permission)
	}
	p, _ = Build(opencode, Options{Mode: ModeFresh, Context: ctx("/data/skills/plugin-ab12", true)})
	_ = json.Unmarshal([]byte(envMap(p.Env)["OPENCODE_CONFIG_CONTENT"]), &cfg)
	if cfg.Permission["external_directory"] != "deny" {
		t.Fatalf("opencode on a server: %v", cfg.Permission["external_directory"])
	}
}
