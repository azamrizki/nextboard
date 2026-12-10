package builtin

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestRegistryMatchesFiles(t *testing.T) {
	for _, s := range List() {
		text, err := Content(s.Name)
		if err != nil {
			t.Fatalf("%s: %v", s.Name, err)
		}
		if !strings.Contains(text, "name: "+s.Name+"\n") {
			t.Errorf("%s: front matter names another skill", s.Name)
		}
		desc, body := Parts(text)
		if desc == "" || body == "" || s.Version < 1 {
			t.Errorf("%s: description %q, body %d bytes, version %d", s.Name, desc, len(body), s.Version)
		}
	}
	entries, _ := files.ReadDir(".")
	if len(entries) != len(List()) {
		t.Errorf("%d embedded folders, %d in the registry", len(entries), len(List()))
	}
	if s, ok := Get(CommitSkill); !ok || !s.Commit {
		t.Fatalf("the commit skill is missing: %+v", s)
	}
	if _, err := Content("nope"); err != ErrNotFound {
		t.Fatalf("unknown skill: %v", err)
	}
}

func TestExtract(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "builtin")
	stale := filepath.Join(dir, "old-skill")
	if err := os.MkdirAll(stale, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := Extract(dir); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(stale); !os.IsNotExist(err) {
		t.Errorf("a skill NextBoard no longer has stays: %v", err)
	}
	p := Path(dir, CommitSkill)
	fi, err := os.Stat(p)
	if err != nil {
		t.Fatal(err)
	}
	if fi.Mode().Perm() != 0o400 {
		t.Errorf("mode %v, want read only", fi.Mode().Perm())
	}
	// an older text (an update) is rewritten, though the file is read only
	if err := os.Chmod(p, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(p, []byte("old"), 0o400); err != nil {
		t.Fatal(err)
	}
	if err := Extract(dir); err != nil {
		t.Fatal(err)
	}
	b, _ := os.ReadFile(p)
	want, _ := Content(CommitSkill)
	if string(b) != want {
		t.Errorf("not rewritten: %q", b)
	}
	if fi, _ := os.Stat(p); fi.Mode().Perm() != 0o400 {
		t.Errorf("mode after rewrite %v", fi.Mode().Perm())
	}
}
