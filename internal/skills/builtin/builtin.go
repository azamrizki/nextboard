// Package builtin holds the skills NextBoard brings itself (docs/API-agents.md §31): plain
// SKILL.md files built into the program, one version each. At hub start they are written to a
// folder of the hub's (Extract), read only and rewritten whenever NextBoard updates them, so every
// agent reads the same text from a real path. They are not edited: "Duplicate to edit" copies
// one into the owner's own skills.
package builtin

import (
	"embed"
	"errors"
	"os"
	"path/filepath"
	"regexp"
	"strings"
)

//go:embed */SKILL.md
var files embed.FS

// Skill is one built-in skill.
type Skill struct {
	Name string
	// Version goes up whenever its text changes.
	Version int
	// Commit: the Git panel's commit-message button (✦) takes its rules from this skill, and the
	// commit boxes check the message against it.
	Commit bool
}

// CommitSkill is the skill the commit-message button follows.
const CommitSkill = "conventional-commits"

var registry = []Skill{
	{Name: CommitSkill, Version: 1, Commit: true},
}

// ErrNotFound: no built-in skill of that name.
var ErrNotFound = errors.New("no such built-in skill")

var nameRe = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,63}$`)

// List is every built-in skill, by name.
func List() []Skill { return append([]Skill(nil), registry...) }

// Get is one built-in skill.
func Get(name string) (Skill, bool) {
	for _, s := range registry {
		if s.Name == name {
			return s, true
		}
	}
	return Skill{}, false
}

// Content is a skill's SKILL.md as it is built in.
func Content(name string) (string, error) {
	if _, ok := Get(name); !ok {
		return "", ErrNotFound
	}
	b, err := files.ReadFile(name + "/SKILL.md")
	if err != nil {
		return "", err
	}
	return string(b), nil
}

// Parts are a SKILL.md's description and its text after the front matter.
func Parts(content string) (description, body string) {
	rest, ok := strings.CutPrefix(content, "---\n")
	if !ok {
		return "", strings.TrimSpace(content)
	}
	head, body, ok := strings.Cut(rest, "\n---")
	if !ok {
		return "", strings.TrimSpace(content)
	}
	for _, l := range strings.Split(head, "\n") {
		if k, v, ok := strings.Cut(l, ":"); ok && strings.TrimSpace(k) == "description" {
			description = strings.TrimSpace(v)
		}
	}
	return description, strings.TrimSpace(strings.TrimPrefix(body, "\n"))
}

// Path is where Extract writes a skill in dir.
func Path(dir, name string) string { return filepath.Join(dir, name, "SKILL.md") }

// Extract writes every built-in skill to dir/<name>/SKILL.md (read only), rewriting one whose
// text changed, and removes the folders of skills NextBoard no longer has.
func Extract(dir string) error {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	want := map[string]bool{}
	for _, s := range registry {
		want[s.Name] = true
		text, err := Content(s.Name)
		if err != nil {
			return err
		}
		p := Path(dir, s.Name)
		if b, err := os.ReadFile(p); err == nil && string(b) == text {
			if err := os.Chmod(p, 0o400); err != nil {
				return err
			}
			continue
		}
		if err := os.MkdirAll(filepath.Dir(p), 0o700); err != nil {
			return err
		}
		if err := writeReadOnly(p, text); err != nil {
			return err
		}
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		return err
	}
	for _, e := range entries {
		if e.IsDir() && nameRe.MatchString(e.Name()) && !want[e.Name()] {
			if err := os.RemoveAll(filepath.Join(dir, e.Name())); err != nil {
				return err
			}
		}
	}
	return nil
}

func writeReadOnly(path, text string) error {
	tmp, err := os.CreateTemp(filepath.Dir(path), ".tmp-*")
	if err != nil {
		return err
	}
	_, err = tmp.WriteString(text)
	if err == nil {
		err = tmp.Chmod(0o400)
	}
	if cerr := tmp.Close(); err == nil {
		err = cerr
	}
	if err == nil {
		err = os.Rename(tmp.Name(), path)
	}
	if err != nil {
		os.Remove(tmp.Name())
	}
	return err
}
