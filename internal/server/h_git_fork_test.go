package server

import (
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestGitForkAPI(t *testing.T) {
	h := newP7Hub(t)
	dir := t.TempDir()
	bare := filepath.Join(t.TempDir(), "remote.git")
	runGit(t, filepath.Dir(bare), "init", "-q", "--bare", "-b", "main", bare)
	runGit(t, dir, "init", "-q", "-b", "main")
	os.WriteFile(filepath.Join(dir, "a.txt"), []byte("base\n"), 0o644)
	runGit(t, dir, "add", "-A")
	runGit(t, dir, "commit", "-qm", "base")
	runGit(t, dir, "remote", "add", "origin", "https://user:tok@example.invalid/app.git")
	runGit(t, dir, "remote", "add", "local", bare)
	runGit(t, dir, "push", "-q", "local", "main")
	runGit(t, dir, "tag", "v1")
	pid, _ := h.gitProject(dir)
	g := "/api/projects/" + pid + "/git"

	// refs, credentials hidden
	st, refs := h.do("GET", g+"/refs", nil, nil)
	if st != 200 || refs["head"] != "main" || len(refs["tags"].([]any)) != 1 {
		t.Fatalf("refs %d %v", st, refs)
	}
	for _, rm := range refs["remotes"].([]any) {
		m := rm.(map[string]any)
		if strings.Contains(m["fetchUrl"].(string), "tok") {
			t.Fatalf("credentials in %v", m)
		}
	}

	// a branch with a slash renamed through an escaped path
	runGit(t, dir, "branch", "feature/x")
	if st, s := h.do("POST", g+"/branches/"+url.PathEscape("feature/x")+"/rename", map[string]any{"to": "feature/y"}, nil); st != 200 || s["branch"] != "main" {
		t.Fatalf("rename %d %v", st, s)
	}
	if runGit(t, dir, "branch", "--list", "feature/y") == "" {
		t.Fatal("not renamed")
	}
	if st, s := h.do("POST", g+"/branches/nope/rename", map[string]any{"to": "x"}, nil); st != 404 || s["code"] != "not_found" {
		t.Fatalf("rename missing %d %v", st, s)
	}

	// force delete of an unmerged branch
	runGit(t, dir, "checkout", "-q", "feature/y")
	os.WriteFile(filepath.Join(dir, "y.txt"), []byte("y\n"), 0o644)
	runGit(t, dir, "add", "-A")
	runGit(t, dir, "commit", "-qm", "y")
	runGit(t, dir, "checkout", "-q", "main")
	if st, s := h.do("DELETE", g+"/branches/feature/y", nil, nil); st != 409 || s["code"] != "not_merged" {
		t.Fatalf("delete unmerged %d %v", st, s)
	}
	if st, s := h.do("DELETE", g+"/branches/feature/y?force=1", nil, nil); st != 200 || s["ok"] != true {
		t.Fatalf("force delete %d %v", st, s)
	}

	// upstream, tag push and delete on the remote as jobs
	if st, s := h.do("POST", g+"/upstream", map[string]any{"branch": "main", "upstream": "local/main"}, nil); st != 200 || s["upstream"] != "local/main" {
		t.Fatalf("upstream %d %v", st, s)
	}
	st, j := h.do("POST", g+"/tags/v1/push", map[string]any{"remote": "local"}, nil)
	if st != 202 {
		t.Fatalf("tag push %d %v", st, j)
	}
	if j = h.waitJob(j["id"].(string)); j["state"] != "done" {
		t.Fatalf("tag push job %v", j)
	}
	if runGit(t, bare, "tag", "--list", "v1") != "v1" {
		t.Fatal("tag not on the remote")
	}
	if st, s := h.do("DELETE", g+"/tags/v1", nil, nil); st != 200 || s["isRepo"] != true {
		t.Fatalf("tag delete %d %v", st, s)
	}
	runGit(t, dir, "push", "-q", "local", "main:refs/heads/gone")
	st, j = h.do("DELETE", g+"/branches/gone?remote=local", nil, nil)
	if st != 202 {
		t.Fatalf("remote delete %d %v", st, j)
	}
	if j = h.waitJob(j["id"].(string)); j["state"] != "done" {
		t.Fatalf("remote delete job %v", j)
	}

	// a merge conflict read and resolved; the log filters; compare and reflog
	runGit(t, dir, "checkout", "-q", "-b", "side")
	os.WriteFile(filepath.Join(dir, "a.txt"), []byte("side\n"), 0o644)
	runGit(t, dir, "commit", "-qam", "side edit")
	runGit(t, dir, "checkout", "-q", "main")
	os.WriteFile(filepath.Join(dir, "a.txt"), []byte("main\n"), 0o644)
	runGit(t, dir, "commit", "-qam", "main edit")
	if st, s := h.do("POST", g+"/commit-op", map[string]any{"op": "merge", "ref": "side"}, nil); st != 200 || s["operation"] != "merge" {
		t.Fatalf("merge %d %v", st, s)
	}
	if st, c := h.do("GET", g+"/conflict?path=a.txt", nil, nil); st != 200 || c["base"] != "base\n" || c["ours"] != "main\n" || c["theirs"] != "side\n" {
		t.Fatalf("conflict %d %v", st, c)
	}
	if st, s := h.do("POST", g+"/resolve", map[string]any{"path": "a.txt", "take": "text", "text": "both\n"}, nil); st != 200 || s["conflicts"] != 0.0 {
		t.Fatalf("resolve %d %v", st, s)
	}
	if st, s := h.do("POST", g+"/operation/continue", nil, nil); st != 200 || s["operation"] != nil {
		t.Fatalf("continue %d %v", st, s)
	}
	if st, l := h.do("GET", g+"/log?graph=1&q=EDIT&path=a.txt&limit=1&skip=1", nil, nil); st != 200 || len(l["items"].([]any)) != 1 {
		t.Fatalf("filtered log %d %v", st, l)
	}
	if st, s := h.do("GET", g+"/log?graph=1&sha=zz", nil, nil); st != 400 || s["code"] != "bad_ref" {
		t.Fatalf("bad sha %d %v", st, s)
	}
	if st, c := h.do("GET", g+"/compare?a=main&b=side", nil, nil); st != 200 || c["aCount"] != 2.0 || c["bCount"] != 0.0 {
		t.Fatalf("compare %d %v", st, c)
	}
	if st, l := h.do("GET", g+"/reflog?limit=2", nil, nil); st != 200 || len(l["items"].([]any)) != 2 {
		t.Fatalf("reflog %d %v", st, l)
	}
	// rebase: main's own edit conflicts again on side; skip it, then a bad ref
	if st, s := h.do("POST", g+"/rebase", map[string]any{"onto": "side"}, nil); st != 200 || s["operation"] != "rebase" || s["steps"] != 1.0 {
		t.Fatalf("rebase %d %v", st, s)
	}
	if st, s := h.do("POST", g+"/operation/skip", nil, nil); st != 200 || s["operation"] != nil || s["branch"] != "main" {
		t.Fatalf("skip %d %v", st, s)
	}
	if st, s := h.do("POST", g+"/rebase", map[string]any{"onto": "-i"}, nil); st != 400 || s["code"] != "bad_ref" {
		t.Fatalf("rebase option %d %v", st, s)
	}
	if st, s := h.do("POST", g+"/pull", map[string]any{"mode": "sideways"}, nil); st != 400 || s["code"] != "bad_mode" {
		t.Fatalf("pull mode %d %v", st, s)
	}
}
