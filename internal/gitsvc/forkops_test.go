package gitsvc

import (
	"context"
	"os"
	osexec "os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/azamrizki/nextboard/internal/jobs"
)

func commitFile(t *testing.T, dir, rel, content, msg string) string {
	t.Helper()
	write(t, dir, rel, content)
	git(t, dir, "add", "-A")
	git(t, dir, "commit", "-qm", msg)
	return git(t, dir, "rev-parse", "HEAD")
}

// pushedFixture is a repository with main pushed to a bare origin, and a clone of it.
func pushedFixture(t *testing.T) (*fixture, string, string) {
	f, bare, other := remoteFixture(t)
	git(t, f.dir, "push", "-q", "-u", "origin", "main")
	git(t, filepath.Dir(other), "clone", "-q", bare, other)
	git(t, other, "config", "user.name", "O")
	git(t, other, "config", "user.email", "o@example.invalid")
	return f, bare, other
}

func TestRefsListing(t *testing.T) {
	f, bare, _ := pushedFixture(t)
	c := context.Background()
	git(t, f.dir, "checkout", "-q", "-b", "feature/x")
	commitFile(t, f.dir, "x.txt", "x\n", "x")
	git(t, f.dir, "push", "-q", "-u", "origin", "feature/x")
	commitFile(t, f.dir, "x2.txt", "x\n", "x2")
	git(t, f.dir, "checkout", "-q", "main")
	git(t, f.dir, "branch", "gone")
	git(t, f.dir, "push", "-q", "-u", "origin", "gone")
	git(t, bare, "branch", "-D", "gone")
	git(t, f.dir, "fetch", "-q", "--prune")
	git(t, f.dir, "remote", "set-head", "origin", "main")
	git(t, f.dir, "tag", "v1.0")
	git(t, f.dir, "tag", "-a", "-m", "Release two\n\nbody", "v2.0", "feature/x")
	write(t, f.dir, "README.md", "stashed\n")
	git(t, f.dir, "stash", "push", "-q", "-m", "wip one")
	git(t, f.dir, "remote", "add", "creds", "https://user:s3cret@example.invalid/app.git")
	git(t, f.dir, "remote", "set-url", "--push", "creds", "ssh://git:pw@example.invalid/app.git")
	// a submodule and a second worktree
	subSrc := filepath.Join(t.TempDir(), "lib")
	os.MkdirAll(subSrc, 0o755)
	git(t, subSrc, "init", "-q", "-b", "main")
	commitFile(t, subSrc, "lib.txt", "lib\n", "lib")
	git(t, f.dir, "-c", "protocol.file.allow=always", "submodule", "add", "-q", subSrc, "vendor/lib")
	git(t, f.dir, "commit", "-qm", "add submodule")
	wt := filepath.Join(t.TempDir(), "wt")
	git(t, f.dir, "worktree", "add", "-q", wt, "feature/x")

	refs, err := f.svc.Refs(c, f.repo)
	if err != nil {
		t.Fatal(err)
	}
	if refs.Head != "main" || refs.Truncated {
		t.Fatalf("head %+v", refs)
	}
	br := map[string]RefBranch{}
	for _, b := range refs.Branches {
		br[b.Name] = b
	}
	if b := br["main"]; !b.Current || b.Upstream != "origin/main" || b.Ahead != 1 || b.SHA != git(t, f.dir, "rev-parse", "main") {
		t.Fatalf("main %+v", b)
	}
	if b := br["feature/x"]; b.Current || b.Upstream != "origin/feature/x" || b.Ahead != 1 || b.Behind != 0 {
		t.Fatalf("feature %+v", b)
	}
	if b := br["gone"]; !b.Gone {
		t.Fatalf("gone %+v", b)
	}
	rm := map[string]Remote{}
	for _, r := range refs.Remotes {
		rm[r.Name] = r
	}
	o := rm["origin"]
	if o.FetchURL != bare || o.PushURL != bare || o.Head != "main" || len(o.Branches) != 2 {
		t.Fatalf("origin %+v", o)
	}
	if o.Branches[0].Name != "feature/x" || o.Branches[0].Ref != "origin/feature/x" || o.Branches[1].Name != "main" {
		t.Fatalf("origin branches %+v", o.Branches)
	}
	if cr := rm["creds"]; cr.FetchURL != "https://example.invalid/app.git" || cr.PushURL != "ssh://git@example.invalid/app.git" {
		t.Fatalf("credentials kept %+v", cr)
	}
	if len(refs.Tags) != 2 || refs.Tags[0].Name != "v2.0" || !refs.Tags[0].Annotated || refs.Tags[0].Message != "Release two" ||
		refs.Tags[0].SHA != git(t, f.dir, "rev-parse", "feature/x") || refs.Tags[1].Annotated || refs.Tags[1].Message != "" {
		t.Fatalf("tags %+v", refs.Tags)
	}
	if len(refs.Stashes) != 1 || refs.Stashes[0].Index != 0 || refs.Stashes[0].Ref != "stash@{0}" || !strings.Contains(refs.Stashes[0].Message, "wip one") ||
		refs.Stashes[0].SHA != git(t, f.dir, "rev-parse", "stash@{0}") {
		t.Fatalf("stashes %+v", refs.Stashes)
	}
	if len(refs.Submodules) != 1 || refs.Submodules[0].Path != "vendor/lib" || refs.Submodules[0].Status != "clean" ||
		refs.Submodules[0].SHA != git(t, subSrc, "rev-parse", "HEAD") {
		t.Fatalf("submodules %+v", refs.Submodules)
	}
	if len(refs.Worktrees) != 2 || !refs.Worktrees[0].Current || refs.Worktrees[0].Branch != "main" ||
		refs.Worktrees[1].Branch != "feature/x" || refs.Worktrees[1].Current || refs.Worktrees[1].SHA == "" {
		t.Fatalf("worktrees %+v", refs.Worktrees)
	}
	// a submodule at another commit
	commitFile(t, filepath.Join(f.dir, "vendor/lib"), "more.txt", "m\n", "more")
	refs, _ = f.svc.Refs(c, f.repo)
	if refs.Submodules[0].Status != "modified" {
		t.Fatalf("modified submodule %+v", refs.Submodules)
	}
	// an empty repository has nothing, and no error
	e := newFixture(t, true)
	git(t, e.dir, "init", "-q", "-b", "main")
	if refs, err := e.svc.Refs(c, e.repo); err != nil || len(refs.Branches)+len(refs.Tags)+len(refs.Remotes) != 0 || len(refs.Worktrees) != 1 {
		t.Fatalf("empty %+v %v", refs, err)
	}
}

func TestCleanRemoteURL(t *testing.T) {
	for in, want := range map[string]string{
		"https://user:tok@github.com/me/app.git": "https://github.com/me/app.git",
		"https://tok@github.com/me/app.git":      "https://github.com/me/app.git",
		"ssh://git@host/x.git":                   "ssh://git@host/x.git",
		"ssh://git:pw@host/x.git":                "ssh://git@host/x.git",
		"git@github.com:me/app.git":              "git@github.com:me/app.git",
		"/home/me/remote.git":                    "/home/me/remote.git",
		"https://u:p%zz@host/x":                  "https://host/x",
	} {
		if got := CleanRemoteURL(in); got != want {
			t.Errorf("%s → %s, want %s", in, got, want)
		}
	}
}

func TestBranchOps(t *testing.T) {
	f, bare, _ := pushedFixture(t)
	c := context.Background()
	git(t, f.dir, "branch", "old")
	// rename
	if _, err := f.svc.RenameBranch(c, f.repo, "old", "feature/new"); err != nil {
		t.Fatal(err)
	}
	if git(t, f.dir, "branch", "--list", "feature/new") == "" || git(t, f.dir, "branch", "--list", "old") != "" {
		t.Fatal("not renamed")
	}
	if _, err := f.svc.RenameBranch(c, f.repo, "nope", "x"); code(err) != "not_found" {
		t.Fatalf("rename missing %v", err)
	}
	if _, err := f.svc.RenameBranch(c, f.repo, "feature/new", "main"); code(err) != "exists" {
		t.Fatalf("rename onto existing %v", err)
	}
	for _, bad := range []string{"-x", "a..b", "a b", "x.lock"} {
		if _, err := f.svc.RenameBranch(c, f.repo, "feature/new", bad); code(err) != "bad_ref" {
			t.Fatalf("rename to %q: %v", bad, err)
		}
	}
	// delete: unmerged refused, then forced
	git(t, f.dir, "checkout", "-q", "feature/new")
	commitFile(t, f.dir, "n.txt", "n\n", "n")
	git(t, f.dir, "checkout", "-q", "main")
	if err := f.svc.DeleteBranchWith(c, f.repo, "feature/new", false); code(err) != "not_merged" {
		t.Fatalf("delete unmerged %v", err)
	}
	if err := f.svc.DeleteBranchWith(c, f.repo, "feature/new", true); err != nil {
		t.Fatal(err)
	}
	// upstream set and unset
	git(t, f.dir, "branch", "up")
	git(t, f.dir, "push", "-q", "origin", "up")
	if _, err := f.svc.SetUpstream(c, f.repo, "up", "origin/up"); err != nil {
		t.Fatal(err)
	}
	if got := git(t, f.dir, "rev-parse", "--abbrev-ref", "up@{u}"); got != "origin/up" {
		t.Fatalf("upstream %q", got)
	}
	if _, err := f.svc.SetUpstream(c, f.repo, "up", "origin/nope"); code(err) != "not_found" {
		t.Fatalf("missing upstream %v", err)
	}
	if _, err := f.svc.SetUpstream(c, f.repo, "up", "--all"); code(err) != "bad_ref" {
		t.Fatalf("option as upstream %v", err)
	}
	for i := 0; i < 2; i++ { // unsetting twice is fine
		if _, err := f.svc.SetUpstream(c, f.repo, "up", ""); err != nil {
			t.Fatal(err)
		}
	}
	if out, err := tryGit(f.dir, "rev-parse", "--abbrev-ref", "up@{u}"); err == nil {
		t.Fatalf("upstream still set %q", out)
	}
	// delete on the remote
	j, err := f.svc.DeleteRemoteBranch(c, f.repo, "origin", "up", nil)
	if err != nil {
		t.Fatal(err)
	}
	if j = f.wait(j); j.State != jobs.StateDone {
		t.Fatalf("remote delete %+v", j)
	}
	if out, err := tryGit(bare, "rev-parse", "--verify", "-q", "refs/heads/up"); err == nil {
		t.Fatalf("branch still on the remote %q", out)
	}
	if out, err := tryGit(f.dir, "rev-parse", "--verify", "-q", "refs/remotes/origin/up"); err == nil {
		t.Fatalf("remote-tracking branch left %q", out)
	}
	if _, err := f.svc.DeleteRemoteBranch(c, f.repo, "nope", "up", nil); code(err) != "remote_not_found" {
		t.Fatalf("missing remote %v", err)
	}
	if _, err := f.svc.DeleteRemoteBranch(c, f.repo, "-origin", "up", nil); code(err) != "bad_remote" {
		t.Fatalf("option as remote %v", err)
	}
	// check out a remote branch as a tracking local one
	git(t, f.dir, "push", "-q", "origin", "main:refs/heads/remote-only")
	git(t, f.dir, "fetch", "-q")
	if _, err := f.svc.CreateBranchWith(c, f.repo, BranchCreate{Name: "remote-only", From: "origin/remote-only", Switch: true, Track: true}); err != nil {
		t.Fatal(err)
	}
	if got := git(t, f.dir, "rev-parse", "--abbrev-ref", "HEAD@{u}"); got != "origin/remote-only" {
		t.Fatalf("tracking %q", got)
	}
	if _, err := f.svc.CreateBranchWith(c, f.repo, BranchCreate{Name: "t2", From: "HEAD~0", Track: true}); code(err) != "bad_ref" {
		t.Fatalf("track a commit %v", err)
	}
}

// tryGit runs git and returns its error instead of failing the test.
func tryGit(dir string, args ...string) (string, error) {
	cmd := osexec.Command("git", args...)
	cmd.Dir = dir
	out, err := cmd.CombinedOutput()
	return strings.TrimSpace(string(out)), err
}

func TestTagOps(t *testing.T) {
	f, bare, _ := pushedFixture(t)
	c := context.Background()
	git(t, f.dir, "tag", "v1")
	git(t, f.dir, "tag", "-a", "-m", "two", "v2")
	j, err := f.svc.PushTag(c, f.repo, "v2", "", nil)
	if err != nil {
		t.Fatal(err)
	}
	if j = f.wait(j); j.State != jobs.StateDone {
		t.Fatalf("push tag %+v", j)
	}
	if git(t, bare, "cat-file", "-t", "refs/tags/v2") != "tag" {
		t.Fatal("tag not pushed")
	}
	if _, err := tryGit(bare, "rev-parse", "-q", "--verify", "refs/tags/v1"); err == nil {
		t.Fatal("pushed another tag too")
	}
	if _, err := f.svc.PushTag(c, f.repo, "nope", "origin", nil); code(err) != "not_found" {
		t.Fatalf("missing tag %v", err)
	}
	if _, err := f.svc.PushTag(c, f.repo, "v1", "nope", nil); code(err) != "remote_not_found" {
		t.Fatalf("missing remote %v", err)
	}
	if _, err := f.svc.DeleteTag(c, f.repo, "v1"); err != nil {
		t.Fatal(err)
	}
	if _, err := tryGit(f.dir, "rev-parse", "-q", "--verify", "refs/tags/v1"); err == nil {
		t.Fatal("tag not deleted")
	}
	if _, err := f.svc.DeleteTag(c, f.repo, "v1"); code(err) != "not_found" {
		t.Fatalf("delete twice %v", err)
	}
	if _, err := f.svc.DeleteTag(c, f.repo, "a..b"); code(err) != "bad_ref" {
		t.Fatalf("bad tag %v", err)
	}
	// a tag whose name looks like an option is a name, not an option
	git(t, f.dir, "update-ref", "refs/tags/-d", "HEAD")
	if _, err := f.svc.DeleteTag(c, f.repo, "-d"); err != nil {
		t.Fatal(err)
	}
	if _, err := tryGit(f.dir, "rev-parse", "-q", "--verify", "refs/tags/v2"); err != nil {
		t.Fatal("v2 was deleted")
	}
}

// divergedFixture: main and side both changed a.txt since base; side has two commits.
func divergedFixture(t *testing.T) *fixture {
	f := newFixture(t, true)
	f.initRepo()
	commitFile(t, f.dir, "a.txt", "base\n", "base")
	git(t, f.dir, "checkout", "-q", "-b", "side")
	commitFile(t, f.dir, "a.txt", "side\n", "side edit")
	commitFile(t, f.dir, "s.txt", "s\n", "side file")
	git(t, f.dir, "checkout", "-q", "main")
	commitFile(t, f.dir, "a.txt", "main\n", "main edit")
	git(t, f.dir, "checkout", "-q", "side")
	return f
}

func TestRebase(t *testing.T) {
	c := context.Background()
	// clean rebase
	f := newFixture(t, true)
	f.initRepo()
	git(t, f.dir, "checkout", "-q", "-b", "side")
	commitFile(t, f.dir, "s.txt", "s\n", "side")
	git(t, f.dir, "checkout", "-q", "main")
	commitFile(t, f.dir, "m.txt", "m\n", "main")
	git(t, f.dir, "checkout", "-q", "side")
	write(t, f.dir, "dirty.txt", "d\n")
	git(t, f.dir, "add", "dirty.txt")
	if _, err := f.svc.Rebase(c, f.repo, "main", false); code(err) != "git_refused" {
		t.Fatalf("dirty rebase %v", err)
	}
	st, err := f.svc.Rebase(c, f.repo, "main", true)
	if err != nil || st.Operation != "" {
		t.Fatalf("rebase %+v %v", st, err)
	}
	if got := git(t, f.dir, "log", "--format=%s", "-3"); got != "side\nmain\ninit" {
		t.Fatalf("history %q", got)
	}
	if _, err := os.Stat(filepath.Join(f.dir, "dirty.txt")); err != nil {
		t.Fatal("autostash lost the change")
	}
	if _, err := f.svc.Rebase(c, f.repo, "nope", false); code(err) != "bad_ref" {
		t.Fatalf("missing onto %v", err)
	}
	if _, err := f.svc.Rebase(c, f.repo, "--root", false); code(err) != "bad_ref" {
		t.Fatalf("option as onto %v", err)
	}

	// conflict, then abort
	f = divergedFixture(t)
	head := git(t, f.dir, "rev-parse", "HEAD")
	st, err = f.svc.Rebase(c, f.repo, "main", false)
	if err != nil || st.Operation != "rebase" || st.Step != 1 || st.Steps != 2 || st.Conflicts != 1 {
		t.Fatalf("conflict %+v %v", st, err)
	}
	if st, err = f.svc.Operation(c, f.repo, "abort"); err != nil || st.Operation != "" || git(t, f.dir, "rev-parse", "HEAD") != head {
		t.Fatalf("abort %+v %v", st, err)
	}
	// conflict, then skip the commit
	f.svc.Rebase(c, f.repo, "main", false)
	if st, err = f.svc.Operation(c, f.repo, "skip"); err != nil || st.Operation != "" {
		t.Fatalf("skip %+v %v", st, err)
	}
	if got := git(t, f.dir, "log", "--format=%s", "-2"); got != "side file\nmain edit" {
		t.Fatalf("after skip %q", got)
	}
	// conflict, resolve, continue
	f = divergedFixture(t)
	f.svc.Rebase(c, f.repo, "main", false)
	if _, err := f.svc.Operation(c, f.repo, "continue"); code(err) != "git_refused" {
		t.Fatalf("continue with conflicts %v", err)
	}
	if _, err := f.svc.Resolve(c, f.repo, "a.txt", "text", ptr("both\n")); err != nil {
		t.Fatal(err)
	}
	if st, err = f.svc.Operation(c, f.repo, "continue"); err != nil || st.Operation != "" {
		t.Fatalf("continue %+v %v", st, err)
	}
	if got := git(t, f.dir, "log", "--format=%s", "-3"); got != "side file\nside edit\nmain edit" {
		t.Fatalf("after continue %q", got)
	}
	if b, _ := os.ReadFile(filepath.Join(f.dir, "a.txt")); string(b) != "both\n" {
		t.Fatalf("resolved text %q", b)
	}
	// skip is for a rebase only
	f = divergedFixture(t)
	git(t, f.dir, "checkout", "-q", "main")
	f.svc.DoCommitOp(c, f.repo, CommitOp{Op: "merge", Ref: "side"})
	if _, err := f.svc.Operation(c, f.repo, "skip"); code(err) != "git_refused" {
		t.Fatalf("skip a merge %v", err)
	}
}

func ptr(s string) *string { return &s }

func TestMergeOptions(t *testing.T) {
	c := context.Background()
	f := newFixture(t, true)
	f.initRepo()
	git(t, f.dir, "checkout", "-q", "-b", "side")
	commitFile(t, f.dir, "s.txt", "s\n", "side")
	git(t, f.dir, "checkout", "-q", "main")
	if _, err := f.svc.DoCommitOp(c, f.repo, CommitOp{Op: "merge", Ref: "side", NoFF: true, Squash: true}); code(err) != "bad_mode" {
		t.Fatalf("both %v", err)
	}
	// squash: the changes are staged, nothing committed
	head := git(t, f.dir, "rev-parse", "HEAD")
	st, err := f.svc.DoCommitOp(c, f.repo, CommitOp{Op: "merge", Ref: "side", Squash: true})
	if err != nil || git(t, f.dir, "rev-parse", "HEAD") != head || st.file("s.txt") == nil || st.file("s.txt").Index != "A" {
		t.Fatalf("squash %+v %v", st, err)
	}
	git(t, f.dir, "reset", "-q", "--hard")
	// no-ff: a merge commit although a fast-forward was possible
	if _, err := f.svc.DoCommitOp(c, f.repo, CommitOp{Op: "merge", Ref: "side", NoFF: true}); err != nil {
		t.Fatal(err)
	}
	if parents := strings.Fields(git(t, f.dir, "log", "-1", "--format=%P")); len(parents) != 2 {
		t.Fatalf("no merge commit: %v", parents)
	}
}

func TestPullModesAndFetchPrune(t *testing.T) {
	f, bare, other := pushedFixture(t)
	diverge := func(n string) {
		commitFile(t, other, "o"+n+".txt", n+"\n", "other "+n)
		git(t, other, "push", "-q")
		commitFile(t, f.dir, "f"+n+".txt", n+"\n", "mine "+n)
	}
	if _, err := f.svc.PullWith(f.repo, "sideways", nil); code(err) != "bad_mode" {
		t.Fatalf("bad mode %v", err)
	}
	diverge("1")
	if j := f.wait(must(f.svc.PullWith(f.repo, "", nil))); j.State != jobs.StateFailed || j.Code != "diverged" {
		t.Fatalf("ff-only %+v", j)
	}
	if j := f.wait(must(f.svc.PullWith(f.repo, "merge", nil))); j.State != jobs.StateDone {
		t.Fatalf("merge %+v", j)
	}
	if parents := strings.Fields(git(t, f.dir, "log", "-1", "--format=%P")); len(parents) != 2 {
		t.Fatalf("pull merge made no merge commit: %v", parents)
	}
	git(t, f.dir, "push", "-q")
	git(t, other, "pull", "-q")
	diverge("2")
	if j := f.wait(must(f.svc.PullWith(f.repo, "rebase", nil))); j.State != jobs.StateDone {
		t.Fatalf("rebase %+v", j)
	}
	if got := git(t, f.dir, "log", "-2", "--format=%s"); got != "mine 2\nother 2" {
		t.Fatalf("pull rebase history %q", got)
	}
	if parents := strings.Fields(git(t, f.dir, "log", "-1", "--format=%P")); len(parents) != 1 {
		t.Fatal("pull rebase made a merge")
	}
	// a pull that stops on a conflict says so and leaves the operation
	git(t, f.dir, "push", "-q")
	git(t, other, "pull", "-q")
	commitFile(t, other, "README.md", "theirs\n", "other readme")
	git(t, other, "push", "-q")
	commitFile(t, f.dir, "README.md", "mine\n", "my readme")
	if j := f.wait(must(f.svc.PullWith(f.repo, "rebase", nil))); j.State != jobs.StateFailed || j.Code != "conflicts" {
		t.Fatalf("conflicting pull %+v", j)
	}
	if st := f.status(); st.Operation != "rebase" || st.Conflicts != 1 {
		t.Fatalf("status after conflicting pull %+v", st)
	}
	f.svc.Operation(context.Background(), f.repo, "abort")

	// fetch --prune drops a branch deleted on the remote; without prune it stays
	git(t, other, "push", "-q", "origin", "HEAD:refs/heads/temp")
	f.wait(must(f.svc.Fetch(f.repo, nil)))
	git(t, bare, "branch", "-D", "temp")
	f.wait(must(f.svc.FetchWith(f.repo, FetchOptions{}, nil)))
	if _, err := tryGit(f.dir, "rev-parse", "-q", "--verify", "refs/remotes/origin/temp"); err != nil {
		t.Fatal("fetch without prune dropped the branch")
	}
	if j := f.wait(must(f.svc.FetchWith(f.repo, FetchOptions{Prune: true, All: true}, nil))); j.State != jobs.StateDone {
		t.Fatalf("fetch prune %+v", j)
	}
	if _, err := tryGit(f.dir, "rev-parse", "-q", "--verify", "refs/remotes/origin/temp"); err == nil {
		t.Fatal("prune kept the branch")
	}
}

func TestAmendAndSignoff(t *testing.T) {
	f := newFixture(t, true)
	f.initRepo()
	c := context.Background()
	commitFile(t, f.dir, "a.txt", "a\n", "first message")
	// amend with an empty message keeps the old one and takes what is staged
	write(t, f.dir, "b.txt", "b\n")
	git(t, f.dir, "add", "b.txt")
	res, err := f.svc.Commit(c, f.repo, CommitRequest{Amend: true})
	if err != nil {
		t.Fatal(err)
	}
	if res.Commit.Subject != "first message" || git(t, f.dir, "rev-list", "--count", "HEAD") != "2" ||
		!strings.Contains(git(t, f.dir, "show", "--name-only", "--format=", "HEAD"), "b.txt") {
		t.Fatalf("amend %+v", res.Commit)
	}
	// amend with nothing staged changes only the message; signoff adds the trailer
	res, err = f.svc.Commit(c, f.repo, CommitRequest{Amend: true, Signoff: true, Message: "better message"})
	if err != nil || res.Commit.Subject != "better message" {
		t.Fatalf("reword %+v %v", res, err)
	}
	if body := git(t, f.dir, "log", "-1", "--format=%B"); !strings.Contains(body, "Signed-off-by: Tester <tester@example.invalid>") {
		t.Fatalf("signoff %q", body)
	}
	// an empty message still needs amend
	if _, err := f.svc.Commit(c, f.repo, CommitRequest{All: true}); code(err) != "empty_message" {
		t.Fatalf("empty message %v", err)
	}
	// signoff on a new commit
	write(t, f.dir, "c.txt", "c\n")
	if _, err := f.svc.Commit(c, f.repo, CommitRequest{Message: "c", All: true, Signoff: true}); err != nil {
		t.Fatal(err)
	}
	if got := git(t, f.dir, "rev-list", "--count", "HEAD"); got != "3" {
		t.Fatalf("commits %s", got)
	}
	if body := git(t, f.dir, "log", "-1", "--format=%B"); !strings.Contains(body, "Signed-off-by:") {
		t.Fatalf("signoff %q", body)
	}
}

func TestLogFilters(t *testing.T) {
	f := newFixture(t, true)
	f.initRepo()
	c := context.Background()
	commitFile(t, f.dir, "a.txt", "needle here\n", "Fix login bug")
	git(t, f.dir, "-c", "user.name=Bob Builder", "-c", "user.email=bob@example.invalid", "commit", "-q", "--allow-empty", "-m", "fix by bob")
	commitFile(t, f.dir, "docs/b.md", "docs\n", "Docs [draft] (x)")
	commitFile(t, f.dir, "a.txt", "gone\n", "remove it")
	subjects := func(o GraphOptions) string {
		t.Helper()
		items, err := f.svc.LogGraph(c, f.repo, o)
		if err != nil {
			t.Fatal(err)
		}
		var s []string
		for _, it := range items {
			s = append(s, it.Subject)
		}
		return strings.Join(s, "|")
	}
	if got := subjects(GraphOptions{Query: "FIX"}); got != "fix by bob|Fix login bug" {
		t.Fatalf("query %q", got)
	}
	if got := subjects(GraphOptions{Query: "[draft] (x"}); got != "Docs [draft] (x)" {
		t.Fatalf("literal query %q", got)
	}
	if got := subjects(GraphOptions{Query: "fix", Author: "bob"}); got != "fix by bob" {
		t.Fatalf("query and author %q", got)
	}
	if got := subjects(GraphOptions{Author: "BOB@example"}); got != "fix by bob" {
		t.Fatalf("author email %q", got)
	}
	if got := subjects(GraphOptions{Path: "a.txt"}); got != "remove it|Fix login bug" {
		t.Fatalf("path %q", got)
	}
	items, _ := f.svc.LogGraph(c, f.repo, GraphOptions{Path: "a.txt"})
	if len(items) != 2 || len(items[0].Parents) != 1 || items[0].Parents[0] != items[1].Hash {
		t.Fatalf("path parents not rewritten %+v", items)
	}
	if got := subjects(GraphOptions{Pickaxe: "needle"}); got != "remove it|Fix login bug" {
		t.Fatalf("pickaxe %q", got)
	}
	if got := subjects(GraphOptions{Pickaxe: "needle", Skip: 1, Limit: 1}); got != "Fix login bug" {
		t.Fatalf("pickaxe page %q", got)
	}
	if got := subjects(GraphOptions{Query: "fix", Limit: 1, Skip: 1}); got != "Fix login bug" {
		t.Fatalf("query page %q", got)
	}
	sha := git(t, f.dir, "rev-parse", "HEAD~2")
	if got := subjects(GraphOptions{SHA: strings.ToUpper(sha[:7])}); got != "fix by bob" {
		t.Fatalf("sha %q", got)
	}
	if got := subjects(GraphOptions{SHA: "0000000"}); got != "" {
		t.Fatalf("unknown sha %q", got)
	}
	if got := subjects(GraphOptions{Query: "--all"}); got != "" {
		t.Fatalf("option as query %q", got)
	}
	for _, o := range []GraphOptions{{SHA: "xyz1"}, {SHA: "abc"}, {Path: "../x"}, {Query: "a\nb"}} {
		if _, err := f.svc.LogGraph(c, f.repo, o); err == nil {
			t.Fatalf("accepted %+v", o)
		}
	}
	// pages larger than 100
	for i := 0; i < 120; i++ {
		git(t, f.dir, "commit", "-q", "--allow-empty", "-m", "e")
	}
	if items, _ := f.svc.LogGraph(c, f.repo, GraphOptions{Limit: 500}); len(items) != 125 {
		t.Fatalf("big page %d", len(items))
	}
	if items, _ := f.svc.LogGraph(c, f.repo, GraphOptions{}); len(items) != MaxLog {
		t.Fatalf("default page %d", len(items))
	}
}

func TestCompareAndReflog(t *testing.T) {
	f := newFixture(t, true)
	f.initRepo()
	c := context.Background()
	git(t, f.dir, "checkout", "-q", "-b", "side")
	commitFile(t, f.dir, "s.txt", "one\ntwo\n", "side 1")
	commitFile(t, f.dir, "src/a.go", "package a\n\nfunc A() {}\n", "side 2")
	git(t, f.dir, "checkout", "-q", "main")
	commitFile(t, f.dir, "m.txt", "m\n", "main 1")
	cmp, err := f.svc.Compare(c, f.repo, "main", "side")
	if err != nil {
		t.Fatal(err)
	}
	if cmp.ACount != 1 || cmp.BCount != 2 || len(cmp.AOnly) != 1 || cmp.AOnly[0].Subject != "main 1" || len(cmp.BOnly) != 2 || cmp.BOnly[0].Subject != "side 2" {
		t.Fatalf("compare commits %+v", cmp)
	}
	files := map[string]CommitFile{}
	for _, fl := range cmp.Files {
		files[fl.Path] = fl
	}
	if len(files) != 3 || files["m.txt"].Status != "deleted" || files["s.txt"].Status != "added" || files["s.txt"].Add != 2 ||
		files["src/a.go"].Status != "modified" || files["src/a.go"].Add != 2 {
		t.Fatalf("compare files %+v", cmp.Files)
	}
	if _, err := f.svc.Compare(c, f.repo, "main", "nope"); code(err) != "commit_not_found" {
		t.Fatalf("missing ref %v", err)
	}
	if _, err := f.svc.Compare(c, f.repo, "-p", "main"); code(err) != "bad_ref" {
		t.Fatalf("option as ref %v", err)
	}
	// reflog
	git(t, f.dir, "checkout", "-q", "side")
	items, err := f.svc.Reflog(c, f.repo, 3)
	if err != nil {
		t.Fatal(err)
	}
	if len(items) != 3 || items[0].Selector != "HEAD@{0}" || !strings.HasPrefix(items[0].Action, "checkout: moving from main to side") ||
		items[0].Subject != "side 2" || items[0].At.IsZero() || items[1].Action != "commit: main 1" || items[2].Selector != "HEAD@{2}" {
		t.Fatalf("reflog %+v", items)
	}
	e := newFixture(t, true)
	git(t, e.dir, "init", "-q", "-b", "main")
	if items, err := e.svc.Reflog(c, e.repo, 0); err != nil || len(items) != 0 {
		t.Fatalf("empty reflog %+v %v", items, err)
	}
}

func TestConflictAndResolve(t *testing.T) {
	c := context.Background()
	setup := func() *fixture {
		f := divergedFixture(t)
		git(t, f.dir, "checkout", "-q", "main")
		// side also adds new.txt, main too: an add/add conflict without a base
		git(t, f.dir, "checkout", "-q", "side")
		commitFile(t, f.dir, "new.txt", "side new\n", "side new")
		git(t, f.dir, "checkout", "-q", "main")
		commitFile(t, f.dir, "new.txt", "main new\n", "main new")
		st, err := f.svc.DoCommitOp(c, f.repo, CommitOp{Op: "merge", Ref: "side"})
		if err != nil || st.Conflicts != 2 {
			t.Fatalf("merge %+v %v", st, err)
		}
		return f
	}
	f := setup()
	cf, err := f.svc.Conflict(c, f.repo, "a.txt")
	if err != nil {
		t.Fatal(err)
	}
	if cf.Base == nil || *cf.Base != "base\n" || *cf.Ours != "main\n" || *cf.Theirs != "side\n" || cf.Current == nil ||
		!strings.Contains(*cf.Current, "<<<<<<<") || cf.Binary {
		t.Fatalf("conflict %+v", cf)
	}
	cf, _ = f.svc.Conflict(c, f.repo, "new.txt")
	if cf.Base != nil || *cf.Ours != "main new\n" || *cf.Theirs != "side new\n" {
		t.Fatalf("add/add %+v", cf)
	}
	if _, err := f.svc.Conflict(c, f.repo, "README.md"); code(err) != "no_conflict" {
		t.Fatalf("not in conflict %v", err)
	}
	if _, err := f.svc.Conflict(c, f.repo, "../x"); code(err) != "bad_path" {
		t.Fatalf("bad path %v", err)
	}
	if _, err := f.svc.Resolve(c, f.repo, "a.txt", "mine", nil); code(err) != "bad_action" {
		t.Fatalf("bad take %v", err)
	}
	if _, err := f.svc.Resolve(c, f.repo, "a.txt", "text", nil); code(err) != "no_text" {
		t.Fatalf("no text %v", err)
	}
	st, err := f.svc.Resolve(c, f.repo, "a.txt", "ours", nil)
	if err != nil || st.Conflicts != 1 {
		t.Fatalf("ours %+v %v", st, err)
	}
	if b, _ := os.ReadFile(filepath.Join(f.dir, "a.txt")); string(b) != "main\n" {
		t.Fatalf("ours wrote %q", b)
	}
	if st, err = f.svc.Resolve(c, f.repo, "new.txt", "theirs", nil); err != nil || st.Conflicts != 0 || st.Operation != "merge" {
		t.Fatalf("theirs %+v %v", st, err)
	}
	if b, _ := os.ReadFile(filepath.Join(f.dir, "new.txt")); string(b) != "side new\n" {
		t.Fatalf("theirs wrote %q", b)
	}
	if got := git(t, f.dir, "diff", "--cached", "--name-only"); !strings.Contains(got, "new.txt") {
		t.Fatalf("not staged: %q", got)
	}
	if _, err := f.svc.Resolve(c, f.repo, "a.txt", "theirs", nil); code(err) != "no_conflict" {
		t.Fatalf("resolve twice %v", err)
	}
	if st, err := f.svc.Operation(c, f.repo, "continue"); err != nil || st.Operation != "" {
		t.Fatalf("continue %+v %v", st, err)
	}

	// a side that deleted the file: taking it deletes the file
	f = newFixture(t, true)
	f.initRepo()
	commitFile(t, f.dir, "d.txt", "d\n", "d")
	git(t, f.dir, "checkout", "-q", "-b", "side")
	git(t, f.dir, "rm", "-q", "d.txt")
	git(t, f.dir, "commit", "-qm", "rm d")
	git(t, f.dir, "checkout", "-q", "main")
	commitFile(t, f.dir, "d.txt", "changed\n", "change d")
	f.svc.DoCommitOp(c, f.repo, CommitOp{Op: "merge", Ref: "side"})
	cf, err = f.svc.Conflict(c, f.repo, "d.txt")
	if err != nil || cf.Theirs != nil || cf.Ours == nil || cf.Base == nil {
		t.Fatalf("modify/delete %+v %v", cf, err)
	}
	if st, err := f.svc.Resolve(c, f.repo, "d.txt", "theirs", nil); err != nil || st.Conflicts != 0 {
		t.Fatalf("take the deletion %+v %v", st, err)
	}
	if _, err := os.Stat(filepath.Join(f.dir, "d.txt")); !os.IsNotExist(err) {
		t.Fatal("file left")
	}

	// a binary conflict
	f = newFixture(t, true)
	f.initRepo()
	commitFile(t, f.dir, "b.bin", "a\x00b", "bin")
	git(t, f.dir, "checkout", "-q", "-b", "side")
	commitFile(t, f.dir, "b.bin", "s\x00s", "bin side")
	git(t, f.dir, "checkout", "-q", "main")
	commitFile(t, f.dir, "b.bin", "m\x00m", "bin main")
	f.svc.DoCommitOp(c, f.repo, CommitOp{Op: "merge", Ref: "side"})
	cf, err = f.svc.Conflict(c, f.repo, "b.bin")
	if err != nil || !cf.Binary || cf.Ours == nil || *cf.Ours != "" || cf.Theirs == nil {
		t.Fatalf("binary %+v %v", cf, err)
	}
	// text is never written through a symlink
	os.Remove(filepath.Join(f.dir, "b.bin"))
	outside := filepath.Join(t.TempDir(), "outside")
	os.Symlink(outside, filepath.Join(f.dir, "b.bin"))
	if _, err := f.svc.Resolve(c, f.repo, "b.bin", "text", ptr("x")); code(err) != "bad_path" {
		t.Fatalf("symlink %v", err)
	}
	if _, err := os.Stat(outside); !os.IsNotExist(err) {
		t.Fatal("wrote through the symlink")
	}
}
