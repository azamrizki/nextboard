package review

import (
	"os/exec"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// gitFixture is a fixture whose folder is a repository, with keepOnCommit to set.
type gitFixture struct {
	*fixture
	mode atomic.Value
}

func newGitFixture(t *testing.T, mode string) *gitFixture {
	t.Helper()
	g := &gitFixture{fixture: newFixture(t)}
	g.mode.Store(mode)
	g.m.cfg.KeepOnCommit = func() string { return g.mode.Load().(string) }
	g.git("init", "-q")
	return g
}

func (g *gitFixture) git(args ...string) {
	g.t.Helper()
	gitIn(g.t, g.root, args...)
}

func (g *gitFixture) head() string {
	g.t.Helper()
	out, err := exec.Command("git", "-C", g.root, "rev-parse", "HEAD").Output()
	if err != nil {
		g.t.Fatal(err)
	}
	return strings.TrimSpace(string(out))
}

func (g *gitFixture) kept() []KeptFile { return g.m.List("p").Kept }

func (g *gitFixture) keptEvents() []map[string]any {
	g.mu.Lock()
	defer g.mu.Unlock()
	var out []map[string]any
	for _, e := range g.events {
		if e["type"] == "reviewKept" {
			out = append(out, e)
		}
	}
	return out
}

// begin commits a.txt and b.txt, then has @a change both.
func (g *gitFixture) begin() {
	g.t.Helper()
	g.write("a.txt", "a\n")
	g.write("b.txt", "b\n")
	g.git("add", "-A")
	g.git("commit", "-q", "-m", "first")
	g.snap()
	g.start("s1", "@a", false)
	g.write("a.txt", "a changed\n")
	g.write("b.txt", "b changed\n")
	g.snap()
}

func TestCommitKeepsWhatItHolds(t *testing.T) {
	g := newGitFixture(t, KeepAll)
	g.begin()
	g.git("commit", "-q", "-m", "only a", "a.txt")
	g.snap()
	got := g.files("s1")
	if _, ok := got["a.txt"]; ok || len(got) != 1 {
		t.Fatalf("pending %+v", got)
	}
	k := g.kept()
	if len(k) != 1 || k[0].Path != "a.txt" || k[0].Commit != g.head() || k[0].SessionID != "s1" || k[0].Partial {
		t.Fatalf("kept %+v", k)
	}
	ev := g.keptEvents()
	if len(ev) != 1 || ev[0]["commit"] != g.head() || len(ev[0]["files"].([]string)) != 1 {
		t.Fatalf("events %+v", ev)
	}
	g.stop("s1")
}

func TestPartialCommitMovesTheBase(t *testing.T) {
	g := newGitFixture(t, KeepAll)
	lines := func(a, b, c string) string {
		return a + "\n2\n3\n4\n5\n6\n7\n8\n9\n10\n" + b + "\n12\n13\n14\n15\n16\n17\n18\n19\n20\n" + c + "\n"
	}
	g.write("f.txt", lines("1", "11", "21"))
	g.git("add", "-A")
	g.git("commit", "-q", "-m", "first")
	g.snap()
	g.start("s1", "@a", false)
	g.write("f.txt", lines("one", "eleven", "twenty-one"))
	g.snap()
	// two of the three changes are staged, as git add -p would
	g.write("f.txt", lines("one", "eleven", "21"))
	g.git("add", "f.txt")
	g.write("f.txt", lines("one", "eleven", "twenty-one"))
	g.git("commit", "-q", "-m", "part")
	g.snap()
	c, ok := g.files("s1")["f.txt"]
	if !ok || c.Add != 1 || c.Del != 1 || c.Status != "modified" {
		t.Fatalf("pending %+v", g.files("s1"))
	}
	v, err := g.m.File("p", "s1", "f.txt")
	if err != nil || v.Base != lines("one", "eleven", "21") {
		t.Fatalf("base %+v %v", v, err)
	}
	k := g.kept()
	if len(k) != 1 || !k[0].Partial || k[0].Hunks != 3 || k[0].Left != 1 {
		t.Fatalf("kept %+v", k)
	}
	// undo keep: the review starts from what the agent found again
	if err := g.m.Unkeep("p", k[0].Commit, "", ""); err != nil {
		t.Fatal(err)
	}
	v, err = g.m.File("p", "s1", "f.txt")
	if err != nil || v.Base != lines("1", "11", "21") {
		t.Fatalf("base after undo %+v %v", v, err)
	}
	if c := g.files("s1")["f.txt"]; c.Add != 3 || c.Del != 3 {
		t.Fatalf("numbers after undo %+v", c)
	}
	if len(g.kept()) != 0 {
		t.Fatalf("kept %+v", g.kept())
	}
	g.stop("s1")
}

func TestAmendCounts(t *testing.T) {
	g := newGitFixture(t, KeepAll)
	g.begin()
	g.git("commit", "-q", "--amend", "-a", "-m", "first, and more")
	g.snap()
	if len(g.files("s1")) != 0 || len(g.kept()) != 2 {
		t.Fatalf("pending %+v kept %+v", g.files("s1"), g.kept())
	}
	g.stop("s1")
}

func TestCheckoutAndResetKeepNothing(t *testing.T) {
	g := newGitFixture(t, KeepOff)
	g.begin()
	g.git("commit", "-q", "-a", "-m", "both")
	both := g.head()
	g.git("reset", "-q", "--soft", "HEAD~1")
	g.snap()
	g.mode.Store(KeepAll)
	// HEAD comes to a commit with the very content under review, but not by a commit
	g.git("reset", "-q", "--soft", both)
	g.snap()
	g.git("reset", "-q", "--soft", "HEAD~1")
	g.snap()
	g.git("checkout", "-q", "--detach", both)
	g.snap()
	if len(g.files("s1")) != 2 || len(g.kept()) != 0 {
		t.Fatalf("pending %+v kept %+v", g.files("s1"), g.kept())
	}
	g.stop("s1")
}

func TestKeepOnCommitOff(t *testing.T) {
	g := newGitFixture(t, KeepOff)
	g.begin()
	g.git("commit", "-q", "-a", "-m", "both")
	g.snap()
	g.m.Committed("p", "", g.head())
	if len(g.files("s1")) != 2 || len(g.kept()) != 0 {
		t.Fatalf("pending %+v kept %+v", g.files("s1"), g.kept())
	}
	g.stop("s1")
}

func TestKeepOnCommitHubOnly(t *testing.T) {
	g := newGitFixture(t, KeepHub)
	g.begin()
	g.git("commit", "-q", "-a", "-m", "both")
	g.snap()
	if len(g.files("s1")) != 2 {
		t.Fatalf("a terminal's commit kept %+v", g.kept())
	}
	g.m.Committed("p", "", g.head())
	if len(g.files("s1")) != 0 || len(g.kept()) != 2 {
		t.Fatalf("pending %+v kept %+v", g.files("s1"), g.kept())
	}
	g.stop("s1")
}

func TestUndoKeepAndExpiry(t *testing.T) {
	g := newGitFixture(t, KeepAll)
	g.begin()
	g.git("commit", "-q", "-a", "-m", "both")
	g.snap()
	commit := g.head()
	if len(g.kept()) != 2 {
		t.Fatalf("kept %+v", g.kept())
	}
	if err := g.m.Unkeep("p", commit, "s1", "b.txt"); err != nil {
		t.Fatal(err)
	}
	got := g.files("s1")
	if c, ok := got["b.txt"]; !ok || len(got) != 1 || c.Status != "modified" || c.Add != 1 || c.Del != 1 {
		t.Fatalf("pending %+v", got)
	}
	v, err := g.m.File("p", "s1", "b.txt")
	if err != nil || v.Base != "b\n" {
		t.Fatalf("base %+v %v", v, err)
	}
	if k := g.kept(); len(k) != 1 || k[0].Path != "a.txt" {
		t.Fatalf("kept %+v", k)
	}
	// a day later it can no longer be put back
	g.mu.Lock()
	g.now = g.now.Add(keptFor + time.Minute)
	g.mu.Unlock()
	g.snap()
	if len(g.kept()) != 0 {
		t.Fatalf("kept %+v", g.kept())
	}
	if err := g.m.Unkeep("p", commit, "", ""); err == nil {
		t.Fatal("an expired keep came back")
	}
	g.stop("s1")
}

// With nobody at work, a commit made in a terminal is noticed within seconds.
func TestCommitNoticedWhileNobodyWorks(t *testing.T) {
	g := newGitFixture(t, KeepAll)
	g.begin()
	g.stop("s1")
	g.git("commit", "-q", "-a", "-m", "both")
	deadline := time.Now().Add(3*watchEvery + 2*time.Second)
	for time.Now().Before(deadline) && len(g.kept()) != 2 {
		time.Sleep(100 * time.Millisecond)
	}
	if len(g.files("s1")) != 0 || len(g.kept()) != 2 {
		t.Fatalf("pending %+v kept %+v", g.files("s1"), g.kept())
	}
}

func TestServerCommitKeeps(t *testing.T) {
	s := newServerFixture(t)
	s.m.cfg.KeepOnCommit = func() string { return KeepAll }
	gitIn(t, s.root, "init", "-q")
	s.write("a.txt", "a\n")
	s.write("b.txt", "one\n2\n3\n4\n5\n6\n7\n8\n9\nten\n")
	gitIn(t, s.root, "add", "-A")
	gitIn(t, s.root, "commit", "-q", "-m", "first")
	s.snap()
	s.start("s1", "@a", false)
	s.write("a.txt", "a changed\n")
	s.write("b.txt", "ONE\n2\n3\n4\n5\n6\n7\n8\n9\nTEN\n")
	s.snap()
	s.write("b.txt", "ONE\n2\n3\n4\n5\n6\n7\n8\n9\nten\n")
	gitIn(t, s.root, "add", "-A")
	s.write("b.txt", "ONE\n2\n3\n4\n5\n6\n7\n8\n9\nTEN\n")
	gitIn(t, s.root, "commit", "-q", "-m", "a and part of b")
	s.snap()
	got := s.files("s1")
	if _, ok := got["a.txt"]; ok || got["b.txt"].Add != 1 {
		t.Fatalf("pending %+v", got)
	}
	v, err := s.m.File("p", "s1", "b.txt")
	if err != nil || v.Base != "ONE\n2\n3\n4\n5\n6\n7\n8\n9\nten\n" {
		t.Fatalf("base %+v %v", v, err)
	}
	if k := s.m.List("p").Kept; len(k) != 2 {
		t.Fatalf("kept %+v", k)
	}
	s.stop("s1")
}

func TestMirrorHeads(t *testing.T) {
	h := strings.Repeat("a", 40)
	out := "1000\nR \nH " + h + " 1\n5 3 644 regular file|a.txt\nH " + h + " 0\nR sub\nH nothash 1\nR other\nH " + h + " 0\n" + listMarkerEnd + "\n"
	heads := parseMirrorHeads(out)
	if len(heads) != 2 || heads[""] != (mirrorHead{h, true}) || heads["other"] != (mirrorHead{h, false}) {
		t.Fatalf("heads %+v", heads)
	}
	for _, c := range []struct {
		s  string
		ok bool
	}{{"commit: x", true}, {"commit (amend): x", true}, {"commit (initial): x", true}, {"commit (merge): x", true},
		{"checkout: moving from a to b", false}, {"reset: moving to HEAD~1", false}, {"pull: Fast-forward", false}, {"rebase (finish): returning", false}} {
		if isCommitSubject(c.s) != c.ok {
			t.Errorf("%q", c.s)
		}
	}
}
