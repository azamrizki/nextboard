package server

import (
	"os"
	"path/filepath"
	"testing"
	"time"
)

// A commit made through the hub keeps what it holds in review, and Undo keep puts it back.
func TestReviewKeptByCommitAPI(t *testing.T) {
	h := newP7Hub(t)
	dir := t.TempDir()
	pid, _ := h.gitProject(dir)
	base := "/api/projects/" + pid
	write := func(rel, text string) {
		t.Helper()
		if err := os.WriteFile(filepath.Join(dir, rel), []byte(text), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	// only the hub's own commits count: a snapshot noticing the commit first keeps nothing
	if st, r := h.do("PATCH", "/api/settings", map[string]any{"review": map[string]any{"keepOnCommit": "hub"}}, nil); st != 200 {
		t.Fatalf("settings %d %v", st, r)
	}
	if st, s := h.do("POST", base+"/git/init", nil, nil); st != 200 {
		t.Fatalf("init %d %v", st, s)
	}
	write("a.txt", "a\n")
	write("b.txt", "b\n")
	if st, c := h.do("POST", base+"/git/commit", map[string]any{"message": "first", "all": true}, nil); st != 200 {
		t.Fatalf("commit %d %v", st, c)
	}
	key := h.srv.reviewKeyOf(pid, "")
	if err := h.srv.review.Snapshot(key); err != nil {
		t.Fatal(err)
	}
	rv := h.srv.review
	rv.SessionChanged(key, "s_one", "@Ash", "claude", true, true)
	time.Sleep(300 * time.Millisecond)
	write("a.txt", "a!\n")
	write("b.txt", "b!\n")
	rv.SessionChanged(key, "s_one", "", "", false, false)

	type summary struct {
		Agents []struct {
			Files []struct {
				Path string `json:"path"`
			} `json:"files"`
		} `json:"agents"`
		Kept []struct {
			Path    string `json:"path"`
			Commit  string `json:"commit"`
			Partial bool   `json:"partial"`
		} `json:"kept"`
	}
	pending := func(s summary) int {
		n := 0
		for _, a := range s.Agents {
			n += len(a.Files)
		}
		return n
	}
	var sum summary
	waitTrue(t, "the changes", 10*time.Second, func() bool {
		sum = summary{}
		h.getJSON(base+"/review", &sum)
		return pending(sum) == 2
	})
	st, c := h.do("POST", base+"/git/commit", map[string]any{"message": "a", "paths": []string{"a.txt"}}, nil)
	if st != 200 {
		t.Fatalf("commit %d %v", st, c)
	}
	hash := c["commit"].(map[string]any)["hash"].(string)
	waitTrue(t, "the keep", 10*time.Second, func() bool {
		sum = summary{}
		h.getJSON(base+"/review", &sum)
		return len(sum.Kept) == 1
	})
	if k := sum.Kept[0]; k.Path != "a.txt" || k.Commit != hash || k.Partial || pending(sum) != 1 {
		t.Fatalf("summary %+v", sum)
	}
	if st, r := h.do("POST", base+"/review/unkeep", map[string]any{"commit": hash}, nil); st != 200 {
		t.Fatalf("unkeep %d %v", st, r)
	}
	sum = summary{}
	h.getJSON(base+"/review", &sum)
	if pending(sum) != 2 || len(sum.Kept) != 0 {
		t.Fatalf("after unkeep %+v", sum)
	}
	if st, r := h.do("POST", base+"/review/unkeep", map[string]any{"commit": hash}, nil); st != 404 || r["code"] != "no_change" {
		t.Fatalf("unkeep again %d %v", st, r)
	}
}
