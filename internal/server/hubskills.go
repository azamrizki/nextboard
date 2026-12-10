package server

// Skills every agent gets (docs/API-agents.md §31, Settings › Skills): NextBoard's built-in ones
// and the owner's own (the folder NextCode's skills were kept in), set once in the hub and given
// to each agent at launch the way it takes them, with nothing written to a CLI's config.
//   - NextCode, on every engine: listed in its prompt (kit.Prompt), the files read from where
//     they are.
//   - Claude Code: a plugin folder of the hub's (--plugin-dir), its skills /nextboard:<name>.
//   - Codex and OpenCode: listed in the launch prompt with the path of each file in that folder;
//     for a server Codex gets their text (it has no local tool to read with) and OpenCode a copy
//     next to it, where its skill tool finds the project's.
//   - The Git panel's ✦ button: the conventional-commits skill's text is its rules.
// A console started on another machine than This PC gets none: the files are on the hub.

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"github.com/azamrizki/nextboard/internal/agent"
	"github.com/azamrizki/nextboard/internal/nextcode/kit"
	"github.com/azamrizki/nextboard/internal/settings"
	"github.com/azamrizki/nextboard/internal/skills/builtin"
)

// Sources of a skill.
const (
	skillBuiltin = "builtin"
	skillYours   = "yours"
	skillProject = "project"
)

const (
	// skillsInlineMax is how much skill text a Codex console on a server gets in its prompt.
	skillsInlineMax = 32 << 10
	// skillBundleKeep: a plugin folder not used for this long goes.
	skillBundleKeep = 30 * 24 * time.Hour
)

// hubSkill is a built-in or an owner's skill.
type hubSkill struct {
	Name        string
	Description string
	Source      string
	Path        string // its SKILL.md
	Version     int    // built-in only
	Commit      bool   // the commit-message button's
}

func (s *Server) builtinSkillsDir() string { return s.st.Path("skills", "builtin") }

// setupHubSkills writes the built-in skills, gives the owner's skills of before Settings › Skills
// to NextCode only, as they were, and hands the commit skill to the Git panel.
func (s *Server) setupHubSkills() {
	if err := builtin.Extract(s.builtinSkillsDir()); err != nil {
		log.Printf("built-in skills: %v", err)
	}
	if err := s.scopeOldSkills(); err != nil {
		log.Printf("skills: %v", err)
	}
	if s.gitPrev != nil {
		s.gitPrev.git.CommitRules = s.commitSkill
	}
	s.pruneSkillBundles()
}

// scopeOldSkills runs once: the owner's skills that exist when Settings › Skills arrives reached
// NextCode only, so they stay that way (off for every agent, on for NextCode); the owner turns
// one on for the others. Skills made later follow their switch, which is on.
func (s *Server) scopeOldSkills() error {
	cur := s.settings.View().Skills
	if cur.Scoped {
		return nil
	}
	patch := map[string]any{"scoped": true}
	enabled, nc := map[string]any{}, map[string]any{}
	for _, sk := range s.ncKit.Skills() {
		if _, isBuiltin := builtin.Get(sk.Name); isBuiltin {
			continue
		}
		if _, set := cur.Enabled[sk.Name]; set {
			continue
		}
		enabled[sk.Name], nc[sk.Name] = false, "on"
	}
	if len(enabled) > 0 {
		patch["enabled"], patch["agents"] = enabled, map[string]any{"nextcode": nc}
	}
	b, _ := json.Marshal(map[string]any{"skills": patch})
	_, err := s.settings.Patch(b)
	return err
}

// commitSkill is the commit-message button's rules: the skill's text and whether it is on there.
func (s *Server) commitSkill() (string, bool) {
	if !s.settings.View().Skills.For("commit", builtin.CommitSkill) {
		return "", false
	}
	text, err := builtin.Content(builtin.CommitSkill)
	if err != nil {
		return "", false
	}
	_, body := builtin.Parts(text)
	return body, true
}

// hubSkills is every built-in and owner's skill, by name. An owner's skill with a built-in's
// name stays out: the built-in one is the skill of that name.
func (s *Server) hubSkills() []hubSkill {
	var out []hubSkill
	dir := s.builtinSkillsDir()
	for _, b := range builtin.List() {
		text, err := builtin.Content(b.Name)
		if err != nil {
			continue
		}
		desc, _ := builtin.Parts(text)
		out = append(out, hubSkill{Name: b.Name, Description: desc, Source: skillBuiltin, Path: builtin.Path(dir, b.Name), Version: b.Version, Commit: b.Commit})
	}
	for _, k := range s.ncKit.Skills() {
		if _, isBuiltin := builtin.Get(k.Name); isBuiltin {
			continue
		}
		out = append(out, hubSkill{Name: k.Name, Description: k.Description, Source: skillYours, Path: k.Path})
	}
	sort.SliceStable(out, func(i, j int) bool {
		if (out[i].Source == skillBuiltin) != (out[j].Source == skillBuiltin) {
			return out[i].Source == skillBuiltin
		}
		return out[i].Name < out[j].Name
	})
	return out
}

// skillKind is the Settings › Skills kind of an agent: nextcode, claude, codex, opencode, or ""
// for a CLI that has no way to take skills at launch.
func skillKind(a agent.Agent) string {
	if a.Engine != "" {
		return "nextcode"
	}
	switch b := a.CapBase(); b {
	case "claude", "codex", "opencode":
		return b
	}
	return ""
}

// effectiveSkills are the skills an agent kind gets now.
func (s *Server) effectiveSkills(kind string) []hubSkill {
	set := s.settings.View().Skills
	var out []hubSkill
	for _, sk := range s.hubSkills() {
		if set.For(kind, sk.Name) {
			out = append(out, sk)
		}
	}
	return out
}

// nextcodeSkills are NextCode's, for its prompt.
func (s *Server) nextcodeSkills() []kit.Skill {
	var out []kit.Skill
	for _, sk := range s.effectiveSkills("nextcode") {
		out = append(out, kit.Skill{Name: sk.Name, Description: sk.Description, Path: sk.Path})
	}
	return out
}

// skillBundle is the hub's plugin folder of these skills, <data>/skills/plugin-<hash>: a Claude
// Code plugin named nextboard, and the one place the other CLIs read the files from. Its name
// follows the text of the skills, so a running console keeps reading the folder it started with.
func (s *Server) skillBundle(list []hubSkill) (string, error) {
	type file struct{ name, text string }
	files := make([]file, 0, len(list))
	h := sha256.New()
	for _, sk := range list {
		b, err := os.ReadFile(sk.Path)
		if err != nil {
			return "", err
		}
		files = append(files, file{sk.Name, string(b)})
		fmt.Fprintf(h, "%s\x00%d\x00%s\x00", sk.Name, len(b), b)
	}
	root := s.st.Path("skills")
	dir := filepath.Join(root, "plugin-"+hex.EncodeToString(h.Sum(nil))[:16])
	if _, err := os.Stat(dir); err == nil {
		now := time.Now()
		_ = os.Chtimes(dir, now, now)
		return dir, nil
	}
	if err := os.MkdirAll(root, 0o700); err != nil {
		return "", err
	}
	tmp, err := os.MkdirTemp(root, ".tmp-plugin-")
	if err != nil {
		return "", err
	}
	defer os.RemoveAll(tmp)
	manifest, _ := json.MarshalIndent(map[string]string{"name": "nextboard", "version": "1.0.0",
		"description": "NextBoard's skills (Settings › Skills): the built-in ones and the owner's."}, "", "  ")
	if err := writeBundleFile(filepath.Join(tmp, ".claude-plugin", "plugin.json"), string(manifest)+"\n"); err != nil {
		return "", err
	}
	for _, f := range files {
		if err := writeBundleFile(filepath.Join(tmp, "skills", f.name, "SKILL.md"), f.text); err != nil {
			return "", err
		}
	}
	if err := os.Rename(tmp, dir); err != nil {
		if _, serr := os.Stat(dir); serr == nil {
			return dir, nil // another launch made it first
		}
		return "", err
	}
	return dir, nil
}

func writeBundleFile(p, text string) error {
	if err := os.MkdirAll(filepath.Dir(p), 0o700); err != nil {
		return err
	}
	return os.WriteFile(p, []byte(text), 0o400)
}

// pruneSkillBundles removes the plugin folders no launch used for a long time.
func (s *Server) pruneSkillBundles() {
	root := s.st.Path("skills")
	entries, _ := os.ReadDir(root)
	for _, e := range entries {
		if !e.IsDir() || !(strings.HasPrefix(e.Name(), "plugin-") || strings.HasPrefix(e.Name(), ".tmp-plugin-")) {
			continue
		}
		if fi, err := e.Info(); err == nil && time.Since(fi.ModTime()) > skillBundleKeep {
			_ = os.RemoveAll(filepath.Join(root, e.Name()))
		}
	}
}

// launchSkills gives a Claude Code, Codex or OpenCode console its skills, and returns what its
// prompt says of them.
func (s *Server) launchSkills(c *agent.LaunchContext, kind string) string {
	list := s.effectiveSkills(kind)
	if len(list) == 0 {
		return ""
	}
	if kind == "codex" && c.Remote {
		return inlineSkills(list)
	}
	if kind == "opencode" && c.Remote {
		mirrorHubSkills(c.WorkDir, list)
		return ""
	}
	dir, err := s.skillBundle(list)
	if err != nil {
		log.Printf("skills for a launch: %v", err)
		return ""
	}
	c.SkillsDir = dir
	if kind == "claude" {
		return "" // its own plugin: Claude Code lists the skills itself
	}
	var b strings.Builder
	b.WriteString("# Skills\nNextBoard's skills, for tasks of these kinds. When a task matches one, read its SKILL.md first and follow it.\n")
	for _, sk := range list {
		fmt.Fprintf(&b, "- %s: %s (%s)\n", sk.Name, sk.Description, filepath.Join(dir, "skills", sk.Name, "SKILL.md"))
	}
	return b.String()
}

// inlineSkills is the text of the skills, for a console that cannot read a file on This PC.
func inlineSkills(list []hubSkill) string {
	var b strings.Builder
	b.WriteString("# Skills\nNextBoard's skills, for tasks of these kinds. When a task matches one, follow it.\n")
	for _, sk := range list {
		text, err := os.ReadFile(sk.Path)
		if err != nil {
			continue
		}
		_, body := builtin.Parts(string(text))
		part := fmt.Sprintf("\n## Skill %s: %s\n\n%s\n", sk.Name, sk.Description, body)
		if b.Len()+len(part) > skillsInlineMax {
			log.Printf("skills: over %d bytes for a Codex console on a server, %s and what follows stay out", skillsInlineMax, sk.Name)
			break
		}
		b.WriteString(part)
	}
	return b.String()
}

// mirrorHubSkills copies the skills next to an OpenCode console that works on a server, where its
// skill tool loads the project's; a project's skill of the same name stays.
func mirrorHubSkills(workDir string, list []hubSkill) {
	if workDir == "" {
		return
	}
	for _, sk := range list {
		dst := filepath.Join(workDir, filepath.FromSlash(mirrorPlaces["opencode"].skills), sk.Name, "SKILL.md")
		if _, err := os.Stat(dst); err == nil {
			continue
		}
		text, err := os.ReadFile(sk.Path)
		if err != nil {
			continue
		}
		if os.MkdirAll(filepath.Dir(dst), 0o700) != nil || os.WriteFile(dst, text, 0o600) != nil {
			log.Printf("skills: could not copy %s for OpenCode", sk.Name)
		}
	}
}

// forgetSkillSettings removes a deleted skill's entries from Settings › Skills.
func (s *Server) forgetSkillSettings(name string) {
	cur := s.settings.View().Skills
	patch := map[string]any{}
	if _, ok := cur.Enabled[name]; ok {
		patch["enabled"] = map[string]any{name: nil}
	}
	agents := map[string]any{}
	for k, m := range cur.Agents {
		if _, ok := m[name]; ok {
			agents[k] = map[string]any{name: nil}
		}
	}
	if len(agents) > 0 {
		patch["agents"] = agents
	}
	if len(patch) == 0 {
		return
	}
	b, _ := json.Marshal(map[string]any{"skills": patch})
	if _, err := s.settings.Patch(b); err != nil {
		log.Printf("skills: forget %s: %v", name, err)
	}
}

// skillAgents are the agent kinds a skill can be set for.
func skillAgents(sk hubSkill) []string {
	if sk.Commit {
		return settings.SkillAgents
	}
	var out []string
	for _, k := range settings.SkillAgents {
		if k != "commit" {
			out = append(out, k)
		}
	}
	return out
}
