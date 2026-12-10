package settings

import "regexp"

// Skills is which skills reach which agent (docs/API-agents.md §31): the built-in ones and the
// owner's own (Settings › Skills). A skill with no entry is on; an agent with no entry follows
// the skill's switch.
type Skills struct {
	// Enabled is a skill's switch for every agent; only false is kept.
	Enabled map[string]bool `json:"enabled"`
	// Agents overrides the switch per agent kind (SkillAgents): "on" or "off".
	Agents map[string]map[string]string `json:"agents"`
	// Scoped: the owner's skills of before Settings › Skills were set to reach NextCode only, as
	// they did (done once, at hub start).
	Scoped bool `json:"scoped"`
}

// SkillAgents are the agent kinds a skill can be set for: NextCode (every engine), Claude Code,
// Codex, OpenCode, and the Git panel's commit-message button.
var SkillAgents = []string{"nextcode", "claude", "codex", "opencode", "commit"}

// MaxSkillEntries bounds each map of the section.
const MaxSkillEntries = 500

var skillNameRe = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,63}$`)

// On is a skill's switch for every agent.
func (s Skills) On(name string) bool {
	v, ok := s.Enabled[name]
	return !ok || v
}

// Setting is what an agent kind has for a skill: "on", "off" or "" (inherit).
func (s Skills) Setting(kind, name string) string { return s.Agents[kind][name] }

// For reports whether a skill reaches an agent kind: its own setting, else the skill's switch.
func (s Skills) For(kind, name string) bool {
	switch s.Setting(kind, name) {
	case "on":
		return true
	case "off":
		return false
	}
	return s.On(name)
}

func isSkillAgent(kind string) bool {
	for _, k := range SkillAgents {
		if k == kind {
			return true
		}
	}
	return false
}

func validateSkills(s *Skills) error {
	if len(s.Enabled) > MaxSkillEntries {
		return badSetting("skills.enabled: at most %d skills", MaxSkillEntries)
	}
	for name := range s.Enabled {
		if !skillNameRe.MatchString(name) {
			return badSetting("skills.enabled: %q is not a skill's name", name)
		}
	}
	for kind, m := range s.Agents {
		if !isSkillAgent(kind) {
			return badSetting("skills.agents: %q is not nextcode, claude, codex, opencode or commit", kind)
		}
		if len(m) > MaxSkillEntries {
			return badSetting("skills.agents.%s: at most %d skills", kind, MaxSkillEntries)
		}
		for name, v := range m {
			if !skillNameRe.MatchString(name) {
				return badSetting("skills.agents.%s: %q is not a skill's name", kind, name)
			}
			if v != "on" && v != "off" {
				return badSetting("skills.agents.%s.%s: on or off (no entry follows the skill's switch)", kind, name)
			}
		}
	}
	return nil
}
