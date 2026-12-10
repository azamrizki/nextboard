package server

// Settings › Skills (docs/API-agents.md §31): the hub's skills, which agent gets which, and a
// look at the project skills the CLIs load by themselves. The owner's skills are written with
// /api/nextcode/skills, as before.

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"sort"

	"github.com/azamrizki/nextboard/internal/machine"
	"github.com/azamrizki/nextboard/internal/settings"
	"github.com/azamrizki/nextboard/internal/skills"
	"github.com/azamrizki/nextboard/internal/skills/builtin"
)

const (
	projectSkillsMax    = 200
	projectSkillFileMax = 256 << 10
)

func (s *Server) hubSkillsRoutes(authed func(string, handler)) {
	authed("GET /api/skills/hub", s.handleHubSkills)
	authed("GET /api/skills/hub/{source}/{name}", s.handleHubSkill)
	authed("PUT /api/skills/hub/{name}/state", s.handleHubSkillState)
	authed("POST /api/skills/hub/{name}/duplicate", s.handleHubSkillDuplicate)
}

// skillAgentState is one agent kind's setting for a skill and what it comes to.
type skillAgentState struct {
	Setting string `json:"setting"` // inherit | on | off
	On      bool   `json:"on"`
}

type hubSkillItem struct {
	Name        string                     `json:"name"`
	Source      string                     `json:"source"`
	Description string                     `json:"description"`
	Path        string                     `json:"path"`
	Version     int                        `json:"version,omitempty"`
	Commit      bool                       `json:"commit,omitempty"`
	ReadOnly    bool                       `json:"readOnly"`
	Enabled     bool                       `json:"enabled"`
	Agents      map[string]skillAgentState `json:"agents"`
	ProjectID   string                     `json:"projectId,omitempty"`
	ProjectName string                     `json:"projectName,omitempty"`
	PartName    string                     `json:"partName,omitempty"`
}

func hubSkillItemOf(sk hubSkill, set settings.Skills) hubSkillItem {
	it := hubSkillItem{Name: sk.Name, Source: sk.Source, Description: sk.Description, Path: sk.Path, Version: sk.Version, Commit: sk.Commit,
		ReadOnly: sk.Source == skillBuiltin, Enabled: set.On(sk.Name), Agents: map[string]skillAgentState{}}
	for _, k := range skillAgents(sk) {
		setting := set.Setting(k, sk.Name)
		if setting == "" {
			setting = "inherit"
		}
		it.Agents[k] = skillAgentState{Setting: setting, On: set.For(k, sk.Name)}
	}
	return it
}

func (s *Server) handleHubSkills(w http.ResponseWriter, r *http.Request, p *principal) {
	set := s.settings.View().Skills
	items := []hubSkillItem{}
	for _, sk := range s.hubSkills() {
		items = append(items, hubSkillItemOf(sk, set))
	}
	items = append(items, s.projectSkills("")...)
	writeJSON(w, http.StatusOK, map[string]any{"items": items, "agents": settings.SkillAgents,
		"builtinDir": s.builtinSkillsDir(), "yoursDir": s.ncKit.SkillsDir()})
}

// projectSkills are the skills in .claude/skills of the parts of the projects on This PC (one
// project's when projectID is set), read only: Claude Code, Codex and OpenCode load them by
// themselves; NextCode takes none of a project's.
func (s *Server) projectSkills(projectID string) []hubSkillItem {
	var out []hubSkillItem
	for _, pr := range s.projects.List() {
		if projectID != "" && pr.ID != projectID {
			continue
		}
		for _, pt := range pr.Parts {
			if pt.MachineID != machine.LocalID || !filepath.IsAbs(pt.Path) {
				continue
			}
			root := filepath.Join(pt.Path, ".claude", "skills")
			entries, _ := os.ReadDir(root)
			for _, e := range entries {
				if len(out) >= projectSkillsMax {
					return out
				}
				p := filepath.Join(root, e.Name(), "SKILL.md")
				fi, err := os.Stat(p)
				if !e.IsDir() || err != nil || fi.Size() > projectSkillFileMax {
					continue
				}
				b, err := os.ReadFile(p)
				if err != nil {
					continue
				}
				fm := skills.ParseFrontmatter(string(b))
				name := fm.Values["name"]
				if name == "" {
					name = e.Name()
				}
				it := hubSkillItem{Name: name, Source: skillProject, Description: fm.Values["description"], Path: p, ReadOnly: true, Enabled: true,
					Agents: map[string]skillAgentState{}, ProjectID: pr.ID, ProjectName: pr.Name, PartName: pt.Name}
				for _, k := range []string{"claude", "codex", "opencode"} {
					it.Agents[k] = skillAgentState{Setting: "inherit", On: true}
				}
				out = append(out, it)
			}
		}
	}
	sort.SliceStable(out, func(i, j int) bool { return out[i].ProjectName+out[i].Name < out[j].ProjectName+out[j].Name })
	return out
}

func (s *Server) findHubSkill(name string) (hubSkill, bool) {
	for _, sk := range s.hubSkills() {
		if sk.Name == name {
			return sk, true
		}
	}
	return hubSkill{}, false
}

// handleHubSkill is one skill's file: GET /api/skills/hub/{builtin|yours|project}/{name}
// (a project's with ?project=).
func (s *Server) handleHubSkill(w http.ResponseWriter, r *http.Request, p *principal) {
	source, name := r.PathValue("source"), r.PathValue("name")
	var it hubSkillItem
	switch source {
	case skillBuiltin, skillYours:
		sk, ok := s.findHubSkill(name)
		if !ok || sk.Source != source {
			writeErrCode(w, http.StatusNotFound, "skill_not_found", "no such skill")
			return
		}
		it = hubSkillItemOf(sk, s.settings.View().Skills)
	case skillProject:
		found := false
		for _, x := range s.projectSkills(r.URL.Query().Get("project")) {
			if x.Name == name {
				it, found = x, true
				break
			}
		}
		if !found {
			writeErrCode(w, http.StatusNotFound, "skill_not_found", "no such skill")
			return
		}
	default:
		writeErrCode(w, http.StatusBadRequest, "bad_request", "source: builtin, yours or project")
		return
	}
	var content string
	if source == skillBuiltin {
		content, _ = builtin.Content(name) // as built in, whatever happened to the copy
	} else {
		b, err := os.ReadFile(it.Path)
		if err != nil {
			writeErrCode(w, http.StatusNotFound, "skill_not_found", "the skill's file cannot be read")
			return
		}
		content = string(b)
	}
	_, body := builtin.Parts(content)
	writeJSON(w, http.StatusOK, map[string]any{"skill": it, "content": content, "body": body})
}

// handleHubSkillState sets a skill's switch and its per-agent settings:
// {"enabled": bool, "agents": {"claude": "inherit"|"on"|"off"}}, each part optional.
func (s *Server) handleHubSkillState(w http.ResponseWriter, r *http.Request, p *principal) {
	var req struct {
		Enabled *bool             `json:"enabled"`
		Agents  map[string]string `json:"agents"`
	}
	if !decode(w, r, &req) {
		return
	}
	name := r.PathValue("name")
	sk, ok := s.findHubSkill(name)
	if !ok {
		writeErrCode(w, http.StatusNotFound, "skill_not_found", "no such skill; a project's skills are set in the project")
		return
	}
	allowed := map[string]bool{}
	for _, k := range skillAgents(sk) {
		allowed[k] = true
	}
	patch := map[string]any{}
	if req.Enabled != nil {
		if *req.Enabled {
			patch["enabled"] = map[string]any{name: nil} // on is what no entry means
		} else {
			patch["enabled"] = map[string]any{name: false}
		}
	}
	if len(req.Agents) > 0 {
		agents := map[string]any{}
		for k, v := range req.Agents {
			if !allowed[k] {
				writeErrCode(w, http.StatusBadRequest, "bad_setting", fmt.Sprintf("%q is not an agent this skill can be set for", k))
				return
			}
			switch v {
			case "inherit":
				agents[k] = map[string]any{name: nil}
			case "on", "off":
				agents[k] = map[string]any{name: v}
			default:
				writeErrCode(w, http.StatusBadRequest, "bad_setting", "an agent's setting is inherit, on or off")
				return
			}
		}
		patch["agents"] = agents
	}
	if len(patch) == 0 {
		writeErrCode(w, http.StatusBadRequest, "bad_request", "nothing to change")
		return
	}
	b, _ := json.Marshal(map[string]any{"skills": patch})
	next, err := s.settings.Patch(b)
	if err != nil {
		var se *settings.Error
		if errors.As(err, &se) {
			writeErrCode(w, http.StatusBadRequest, se.Code, se.Msg)
			return
		}
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, hubSkillItemOf(sk, next.Skills))
}

// handleHubSkillDuplicate copies a skill into the owner's, to edit: {"name": optional}, by
// default <name>-mine.
func (s *Server) handleHubSkillDuplicate(w http.ResponseWriter, r *http.Request, p *principal) {
	var req struct {
		Name string `json:"name"`
	}
	if r.ContentLength != 0 && !decode(w, r, &req) {
		return
	}
	sk, ok := s.findHubSkill(r.PathValue("name"))
	if !ok {
		writeErrCode(w, http.StatusNotFound, "skill_not_found", "no such skill")
		return
	}
	text, err := os.ReadFile(sk.Path)
	if sk.Source == skillBuiltin {
		var c string
		c, err = builtin.Content(sk.Name)
		text = []byte(c)
	}
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	name := req.Name
	if name == "" {
		name = sk.Name + "-mine"
		for i := 2; s.skillNameTaken(name); i++ {
			name = fmt.Sprintf("%s-mine-%d", sk.Name, i)
		}
	} else if s.skillNameTaken(name) {
		writeErrCode(w, http.StatusConflict, "skill_exists", "there is a skill by that name")
		return
	}
	desc, body := builtin.Parts(string(text))
	if desc == "" {
		desc = sk.Description
	}
	out, err := s.ncKit.PutSkill(name, desc, body)
	if err != nil {
		kitErr(w, err)
		return
	}
	s.events.Publish(map[string]any{"type": "nextcodeSkills"})
	writeJSON(w, http.StatusOK, out)
}

func (s *Server) skillNameTaken(name string) bool {
	if _, ok := builtin.Get(name); ok {
		return true
	}
	_, err := s.ncKit.Skill(name)
	return err == nil
}
