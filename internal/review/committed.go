package review

import (
	"bytes"
	"context"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"github.com/azamrizki/nextboard/internal/machine"
)

// A commit keeps what it holds (docs/API-studio.md §7.10): a file whose committed content is what
// the review has now is kept, as Keep would; one committed in part goes on from the commit. Only
// HEAD moves that the reflog calls a commit count: a checkout, reset, pull or rebase keeps nothing.

// The values of the hub setting review.keepOnCommit.
const (
	KeepOff = "off" // a commit changes nothing in review
	KeepHub = "hub" // commits made through the hub
	KeepAll = "all" // also those an agent or a terminal makes
)

const (
	// keptFor is how long what a commit kept can be put back.
	keptFor = 24 * time.Hour
	// watchEvery spaces the looks at HEAD of a project nobody works in.
	watchEvery = 3 * time.Second
	// lsTreeBatch bounds the paths of one ls-tree.
	lsTreeBatch = 200
)

// Kept is a change a commit kept, with what it was before, so that it can be put back.
type Kept struct {
	SessionID string    `json:"sessionId"`
	Name      string    `json:"name"`
	Kind      string    `json:"kind"`
	Commit    string    `json:"commit"`
	At        time.Time `json:"at"`
	// Partial: the commit held part of the change, and the rest stays in review.
	Partial bool `json:"partial,omitempty"`
	// Hunks and Left count the change's hunks before the commit and those still in review.
	Hunks int    `json:"hunks,omitempty"`
	Left  int    `json:"left,omitempty"`
	Was   Change `json:"was"`
}

// KeptFile is a Kept as the API shows it.
type KeptFile struct {
	Path      string    `json:"path"`
	SessionID string    `json:"sessionId"`
	Name      string    `json:"name"`
	Commit    string    `json:"commit"`
	At        time.Time `json:"at"`
	Partial   bool      `json:"partial,omitempty"`
	Hunks     int       `json:"hunks,omitempty"`
	Left      int       `json:"left,omitempty"`
}

func (m *Manager) keepMode() string {
	if m.cfg.KeepOnCommit == nil {
		return KeepAll
	}
	switch v := m.cfg.KeepOnCommit(); v {
	case KeepOff, KeepHub:
		return v
	}
	return KeepAll
}

// gitDirEntry is where a work tree's repository keeps its HEAD, as last found.
type gitDirEntry struct {
	dir string
	at  time.Time
}

// projectGit runs git in the project's own repository on This PC, reading only.
func projectGit(ctx context.Context, dir string, args ...string) ([]byte, error) {
	cmd := exec.CommandContext(ctx, "git", append([]string{"-c", "core.fsmonitor=false", "-c", "log.showSignature=false", "--literal-pathspecs"}, args...)...)
	cmd.Dir = dir
	env := make([]string, 0, len(os.Environ())+2)
	for _, e := range os.Environ() {
		if !strings.HasPrefix(e, "GIT_") {
			env = append(env, e)
		}
	}
	cmd.Env = append(env, "GIT_OPTIONAL_LOCKS=0", "LC_ALL=C")
	var out bytes.Buffer
	cmd.Stdout = &out
	err := cmd.Run()
	return out.Bytes(), err
}

// gitDirOf finds the repository of a work tree on This PC; "" when it has none.
func (p *project) gitDirOf(ctx context.Context, r Root) string {
	p.mu.Lock()
	e, ok := p.gitDirs[r.Path]
	p.mu.Unlock()
	if ok && (e.dir != "" || p.m.cfg.Now().Sub(e.at) < time.Minute) {
		return e.dir
	}
	dir := ""
	if out, err := projectGit(ctx, r.Path, "rev-parse", "--absolute-git-dir"); err == nil {
		dir = strings.TrimSpace(string(out))
	}
	p.mu.Lock()
	p.gitDirs[r.Path] = gitDirEntry{dir: dir, at: p.m.cfg.Now()}
	p.mu.Unlock()
	return dir
}

// headOf reads where HEAD of a root's repository is and whether a commit put it there. ok is
// false for a folder without git, or a repository that keeps no reflog.
func (p *project) headOf(ctx context.Context, r Root) (head string, commit, ok bool) {
	if r.Mirror != nil {
		return r.Mirror.head(r.Rel)
	}
	dir := p.gitDirOf(ctx, r)
	if dir == "" {
		return "", false, false
	}
	return lastReflog(filepath.Join(dir, "logs", "HEAD"))
}

// lastReflog reads the last line of a reflog: "<old> <new> <who> <when>\t<subject>".
func lastReflog(file string) (head string, commit, ok bool) {
	f, err := os.Open(file)
	if err != nil {
		return "", false, false
	}
	defer f.Close()
	st, err := f.Stat()
	if err != nil {
		return "", false, false
	}
	const tail = 16 << 10
	off := max(st.Size()-tail, 0)
	b, err := io.ReadAll(io.NewSectionReader(f, off, st.Size()-off))
	if err != nil {
		return "", false, false
	}
	lines := strings.Split(strings.TrimRight(string(b), "\n"), "\n")
	line := lines[len(lines)-1]
	if off > 0 && len(lines) < 2 {
		return "", false, false // a line longer than the tail
	}
	left, subject, _ := strings.Cut(line, "\t")
	f2 := strings.Fields(left)
	if len(f2) < 2 || !isHash(f2[1]) {
		return "", false, false
	}
	return f2[1], isCommitSubject(subject), true
}

func isHash(s string) bool {
	return (len(s) == 40 || len(s) == 64) && strings.Trim(s, "0123456789abcdef") == "" && s != zeroHash
}

// isCommitSubject says a reflog subject is a commit's: "commit: …", "commit (amend): …",
// "commit (merge): …", "commit (initial): …".
func isCommitSubject(s string) bool {
	return strings.HasPrefix(s, "commit:") || strings.HasPrefix(s, "commit (")
}

// pendingInLocked says whether a root has pending changes. p.mu is held.
func (p *project) pendingInLocked(root string) bool {
	for _, a := range p.state.Agents {
		for _, ch := range a.Files {
			if ch.Root == root {
				return true
			}
		}
	}
	return false
}

// followHead notes where HEAD of a root is, and keeps what a commit there holds when commits
// made anywhere count. It says whether the state changed. p.snap is held.
func (p *project) followHead(ctx context.Context, sh shadow, r Root) bool {
	head, commit, ok := p.headOf(ctx, r)
	if !ok {
		return false
	}
	p.mu.Lock()
	last, seen := p.state.Heads[r.Path]
	if last == head {
		p.mu.Unlock()
		return false
	}
	if p.state.Heads == nil {
		p.state.Heads = map[string]string{}
	}
	p.state.Heads[r.Path] = head
	act := seen && commit && p.pendingInLocked(r.Path)
	p.mu.Unlock()
	if act && p.m.keepMode() == KeepAll {
		p.keepCommitted(ctx, sh, r, head)
	}
	return true
}

// Committed says that the hub made a commit in the repository at rel (relative to the project
// folder, "" = its own): what it holds is kept, unless review.keepOnCommit is off.
func (m *Manager) Committed(projectID, rel, commit string) {
	if m.keepMode() == KeepOff || !isHash(commit) {
		return
	}
	roots := m.cfg.Roots(projectID)
	if len(roots) == 0 || m.cfg.Paused != nil && m.cfg.Paused(projectID) {
		return
	}
	p := m.project(projectID)
	// what the files hold now; with commits from anywhere counting, this may keep it already
	_ = p.snapshot()
	for _, r := range roots {
		if r.Rel != rel {
			continue
		}
		p.snap.Lock()
		ctx, cancel := context.WithTimeout(context.Background(), snapshotLimit)
		if head, _, ok := p.headOf(ctx, r); ok {
			p.mu.Lock()
			if p.state.Heads == nil {
				p.state.Heads = map[string]string{}
			}
			p.state.Heads[r.Path] = head
			p.mu.Unlock()
		}
		p.keepCommitted(ctx, p.shadowOf(r.Path), r, commit)
		p.mu.Lock()
		p.saveLocked()
		p.mu.Unlock()
		cancel()
		p.snap.Unlock()
	}
}

// treeBlobs reads the blobs of paths (inside the root) in a commit of the root's repository:
// path → blob and mode; a path not in it is missing.
func (p *project) treeBlobs(ctx context.Context, r Root, commit string, paths []string) (map[string][2]string, error) {
	out := map[string][2]string{}
	for start := 0; start < len(paths); start += lsTreeBatch {
		batch := paths[start:min(start+lsTreeBatch, len(paths))]
		var b []byte
		var err error
		if r.Mirror != nil {
			b, err = r.Mirror.git(ctx, r.Rel, append([]string{"--literal-pathspecs", "ls-tree", "-z", commit, "--"}, batch...), 16<<20)
		} else {
			b, err = projectGit(ctx, r.Path, append([]string{"ls-tree", "-z", commit, "--"}, batch...)...)
		}
		if err != nil {
			return nil, err
		}
		parseLsTree(string(b), out)
	}
	return out, nil
}

// parseLsTree reads `ls-tree -z`: "<mode> blob <hash>\t<path>\0".
func parseLsTree(s string, into map[string][2]string) {
	for _, e := range strings.Split(s, "\x00") {
		left, name, ok := strings.Cut(e, "\t")
		f := strings.Fields(left)
		if !ok || len(f) < 3 || f[1] != "blob" {
			continue
		}
		into[name] = [2]string{f[2], f[0]}
	}
}

// blobInShadow makes sure the shadow has a blob of the project's repository.
func (p *project) blobInShadow(ctx context.Context, sh shadow, r Root, blob string) bool {
	if _, err := sh.git(ctx, nil, "cat-file", "-e", blob); err == nil {
		return true
	}
	var b []byte
	var err error
	if r.Mirror != nil {
		b, err = r.Mirror.git(ctx, r.Rel, []string{"cat-file", "blob", blob}, MaxFile+1)
	} else {
		b, err = projectGit(ctx, r.Path, "cat-file", "blob", blob)
	}
	if err != nil || len(b) > MaxFile {
		return false
	}
	out, err := sh.git(ctx, b, "hash-object", "-w", "--stdin")
	return err == nil && strings.TrimSpace(string(out)) == blob
}

// hunks counts the hunks of the diff between two blobs.
func (sh shadow) hunks(ctx context.Context, a, b string) int {
	if a == "" || a == zeroHash {
		a = emptyBlob
	}
	if b == "" || b == zeroHash {
		b = emptyBlob
	}
	_, _ = sh.git(ctx, []byte{}, "hash-object", "-w", "--stdin")
	out, err := sh.git(ctx, nil, "diff", "--no-color", "--no-ext-diff", a, b)
	if err != nil {
		return 0
	}
	n := 0
	for _, l := range strings.Split(string(out), "\n") {
		if strings.HasPrefix(l, "@@ ") {
			n++
		}
	}
	return n
}

// keepCommitted keeps what commit holds of the pending changes in root r. p.snap is held, and
// the shadow's last snapshot is what the files hold now.
func (p *project) keepCommitted(ctx context.Context, sh shadow, r Root, commit string) {
	type item struct {
		session string
		ch      *Change
		was     Change
		in      string
	}
	p.mu.Lock()
	var items []item
	seen := map[string]bool{}
	var paths []string
	for id, a := range p.state.Agents {
		for _, ch := range a.Files {
			if ch.Root != r.Path {
				continue
			}
			in := ch.Path
			if r.Rel != "" {
				in = strings.TrimPrefix(ch.Path, r.Rel+"/")
			}
			items = append(items, item{id, ch, *ch, in})
			if !seen[in] {
				seen[in] = true
				paths = append(paths, in)
			}
		}
	}
	p.mu.Unlock()
	if len(items) == 0 {
		return
	}
	sort.Strings(paths)
	inCommit, err := p.treeBlobs(ctx, r, commit, paths)
	if err != nil {
		return
	}
	now := map[string][2]string{}
	for start := 0; start < len(paths); start += lsTreeBatch {
		batch := paths[start:min(start+lsTreeBatch, len(paths))]
		out, err := sh.git(ctx, nil, append([]string{"--literal-pathspecs", "ls-tree", "-z", historyRef, "--"}, batch...)...)
		if err != nil {
			return
		}
		parseLsTree(string(out), now)
	}

	at := p.m.cfg.Now().UTC()
	var kept []*Kept
	var full, partial []string
	for _, it := range items {
		hb, cb := inCommit[it.in][0], now[it.in][0]
		switch {
		case hb == cb:
			if sameContent(it.was.Base, zeroIfNone(cb)) {
				continue // back where it began: the next snapshot lets it go
			}
			p.mu.Lock()
			a := p.state.Agents[it.session]
			if a == nil || a.Files[it.was.Path] != it.ch || it.ch.Base != it.was.Base {
				p.mu.Unlock()
				continue
			}
			delete(a.Files, it.was.Path)
			if len(a.Files) == 0 {
				delete(p.state.Agents, it.session)
			}
			// its base stays in the shadow while it can be put back
			k := &Kept{SessionID: it.session, Name: a.Name, Kind: a.Kind, Commit: commit, At: at, Was: it.was}
			p.state.Kept = append(p.state.Kept, k)
			p.mu.Unlock()
			kept = append(kept, k)
			full = append(full, it.was.Path)
		case sameContent(it.was.Base, zeroIfNone(hb)), hb == "", cb == "", it.was.Binary:
			// the commit has none of it, or took a whole file away while it still is here
		default:
			if !p.blobInShadow(ctx, sh, r, hb) {
				continue
			}
			sh.keep(ctx, hb)
			before := sh.hunks(ctx, it.was.Base, cb)
			left := sh.hunks(ctx, hb, cb)
			add, del, bin := sh.numstat(ctx, hb, cb)
			p.mu.Lock()
			a := p.state.Agents[it.session]
			if a == nil || a.Files[it.was.Path] != it.ch || it.ch.Base != it.was.Base {
				p.mu.Unlock()
				continue
			}
			it.ch.Base, it.ch.BaseMode, it.ch.Add, it.ch.Del, it.ch.Binary = hb, inCommit[it.in][1], add, del, bin
			if it.ch.Status == "added" {
				it.ch.Status = "modified"
			}
			k := &Kept{SessionID: it.session, Name: a.Name, Kind: a.Kind, Commit: commit, At: at, Partial: true, Hunks: before, Left: left, Was: it.was}
			p.state.Kept = append(p.state.Kept, k)
			p.mu.Unlock()
			kept = append(kept, k)
			partial = append(partial, it.was.Path)
		}
	}
	if len(kept) == 0 {
		return
	}
	p.mu.Lock()
	p.saveLocked()
	p.mu.Unlock()
	p.noticeOverlaps()
	p.publish()
	if p.m.cfg.Publish != nil {
		sort.Strings(full)
		sort.Strings(partial)
		p.m.cfg.Publish(map[string]any{"type": "reviewKept", "projectId": p.id, "commit": commit, "files": full, "partial": partial})
	}
}

// zeroIfNone turns a missing blob into the zero hash sameContent knows as no file.
func zeroIfNone(blob string) string {
	if blob == "" {
		return zeroHash
	}
	return blob
}

// expireKept lets go of what commits kept longer ago than keptFor. p.snap is held.
func (p *project) expireKept(ctx context.Context) {
	cut := p.m.cfg.Now().Add(-keptFor)
	p.mu.Lock()
	var gone []Kept
	still := p.state.Kept[:0]
	for _, k := range p.state.Kept {
		if k.At.Before(cut) {
			gone = append(gone, *k)
		} else {
			still = append(still, k)
		}
	}
	p.state.Kept = still
	if len(gone) > 0 {
		p.saveLocked()
	}
	p.mu.Unlock()
	for _, k := range gone {
		p.unkeepUnused(ctx, k.Was.Root, k.Was.Base)
	}
}

// unkeepUnused lets the shadow forget blobs no pending change or kept one starts from.
func (p *project) unkeepUnused(ctx context.Context, root string, blobs ...string) {
	p.mu.Lock()
	used := map[string]bool{}
	for _, a := range p.state.Agents {
		for _, ch := range a.Files {
			if ch.Root == root {
				used[ch.Base] = true
			}
		}
	}
	for _, k := range p.state.Kept {
		if k.Was.Root == root {
			used[k.Was.Base] = true
		}
	}
	p.mu.Unlock()
	sh := p.shadowOf(root)
	for _, b := range blobs {
		if !used[b] {
			sh.unkeep(ctx, b)
		}
	}
}

// keptLocked lists what commits kept lately, newest first. p.mu is held.
func (p *project) keptLocked() []KeptFile {
	cut := p.m.cfg.Now().Add(-keptFor)
	out := []KeptFile{}
	for _, k := range p.state.Kept {
		if k.At.Before(cut) {
			continue
		}
		out = append(out, KeptFile{Path: k.Was.Path, SessionID: k.SessionID, Name: k.Name, Commit: k.Commit, At: k.At, Partial: k.Partial, Hunks: k.Hunks, Left: k.Left})
	}
	sort.SliceStable(out, func(i, j int) bool {
		if !out[i].At.Equal(out[j].At) {
			return out[i].At.After(out[j].At)
		}
		return out[i].Path < out[j].Path
	})
	return out
}

// Unkeep puts back what a commit kept: the changes are pending again, from where they began.
// session and rel narrow it to one agent's or one file.
func (m *Manager) Unkeep(projectID, commit, sessionID, rel string) error {
	if len(m.cfg.Roots(projectID)) == 0 {
		return errUnsupported
	}
	p := m.project(projectID)
	// what the files hold now
	if err := p.snapshot(); err != nil {
		return err
	}
	p.snap.Lock()
	defer p.snap.Unlock()
	ctx, cancel := context.WithTimeout(context.Background(), readLimit)
	defer cancel()
	p.mu.Lock()
	var back []*Kept
	still := p.state.Kept[:0]
	for _, k := range p.state.Kept {
		if k.Commit == commit && (sessionID == "" || k.SessionID == sessionID) && (rel == "" || k.Was.Path == rel) {
			back = append(back, k)
		} else {
			still = append(still, k)
		}
	}
	p.state.Kept = still
	p.mu.Unlock()
	if len(back) == 0 {
		return errNoChange
	}
	for _, k := range back {
		sh := p.shadowOf(k.Was.Root)
		in := p.relInRoot(k.Was, k.Was.Path)
		now := map[string][2]string{}
		if out, err := sh.git(ctx, nil, "--literal-pathspecs", "ls-tree", "-z", historyRef, "--", in); err == nil {
			parseLsTree(string(out), now)
		}
		cur := zeroIfNone(now[in][0])
		if sameContent(k.Was.Base, cur) {
			p.unkeepUnused(ctx, k.Was.Root, k.Was.Base)
			continue
		}
		add, del, bin := sh.numstat(ctx, k.Was.Base, cur)
		status := "modified"
		switch {
		case k.Was.Base == "":
			status = "added"
		case cur == zeroHash:
			status = "deleted"
		}
		var old string
		p.mu.Lock()
		a := p.state.Agents[k.SessionID]
		if a == nil {
			a = &Agent{SessionID: k.SessionID, Name: k.Name, Kind: k.Kind, Files: map[string]*Change{}}
			p.state.Agents[k.SessionID] = a
		}
		ch := a.Files[k.Was.Path]
		if ch == nil {
			c := k.Was
			ch = &c
			a.Files[k.Was.Path] = ch
		} else {
			old = ch.Base
			ch.Base, ch.BaseMode = k.Was.Base, k.Was.BaseMode
		}
		ch.Add, ch.Del, ch.Binary, ch.Status = add, del, bin, status
		p.mu.Unlock()
		sh.keep(ctx, k.Was.Base)
		if old != "" && old != k.Was.Base {
			p.unkeepUnused(ctx, k.Was.Root, old)
		}
	}
	p.mu.Lock()
	p.saveLocked()
	p.mu.Unlock()
	p.noticeOverlaps()
	p.publish()
	return nil
}

// watch looks at HEAD of the projects on This PC that have pending changes and nobody at work in
// them, so that a commit made in a terminal keeps what it holds within seconds. While an agent
// works, each snapshot looks; a project on a server is looked at with its copy.
func (m *Manager) watch() {
	defer m.wg.Done()
	t := time.NewTicker(watchEvery)
	defer t.Stop()
	for {
		select {
		case <-m.done:
			return
		case <-t.C:
		}
		if m.keepMode() != KeepAll {
			continue
		}
		m.mu.Lock()
		all := make([]*project, 0, len(m.projects))
		for _, p := range m.projects {
			all = append(all, p)
		}
		m.mu.Unlock()
		for _, p := range all {
			if p.headMoved() {
				_ = p.snapshot()
			}
		}
	}
}

// headMoved says whether HEAD moved in a root with pending changes of a project nobody works in.
func (p *project) headMoved() bool {
	select {
	case <-p.stopped:
		return false
	default:
	}
	p.mu.Lock()
	idle := len(p.active) == 0
	roots := map[string]bool{}
	for _, a := range p.state.Agents {
		for _, ch := range a.Files {
			roots[ch.Root] = true
		}
	}
	p.mu.Unlock()
	if !idle || len(roots) == 0 || p.m.cfg.Paused != nil && p.m.cfg.Paused(p.id) {
		return false
	}
	ctx, cancel := context.WithTimeout(context.Background(), readLimit)
	defer cancel()
	for _, r := range p.m.cfg.Roots(p.id) {
		if r.Mirror != nil || !roots[r.Path] {
			continue
		}
		head, _, ok := p.headOf(ctx, r)
		if !ok {
			continue
		}
		p.mu.Lock()
		last := p.state.Heads[r.Path]
		p.mu.Unlock()
		if head != last {
			return true
		}
	}
	return false
}

// git runs git, reading only, in the repository at rel on the server.
func (m *Mirror) git(ctx context.Context, rel string, args []string, limit int64) ([]byte, error) {
	q := make([]string, len(args))
	for i, a := range args {
		q[i] = machine.Quote(a)
	}
	dir := "."
	if rel != "" {
		dir = rel
	}
	res, err := m.exec(ctx, machine.GitNoRepoCode+`export GIT_OPTIONAL_LOCKS=0; cd -- `+machine.Quote(dir)+` || exit 5; git `+strings.Join(q, " "), nil, limit)
	if err != nil {
		return nil, err
	}
	if res.ExitCode != 0 || res.Truncated {
		return nil, &Error{http.StatusBadGateway, "review_failed", "git on the server: " + firstOf(string(res.Stderr))}
	}
	return res.Stdout, nil
}

// mirrorHead is HEAD of a repository on the server, as the last listing found it.
type mirrorHead struct {
	head   string
	commit bool
}

func (m *Mirror) head(rel string) (string, bool, bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	h, ok := m.heads[rel]
	return h.head, h.commit, ok
}

// headScript prints HEAD of the repository the listing is in, and whether a commit put it there.
const headScript = `h=$(git rev-parse -q --verify HEAD 2>/dev/null) && { case "$(git reflog -1 --format=%gs 2>/dev/null)" in "commit:"*|"commit ("*) c=1;; *) c=0;; esac; printf 'H %s %s\n' "$h" "$c"; }; `

// parseMirrorHeads reads the HEAD lines of a listing: each right after the line of its root.
func parseMirrorHeads(out string) map[string]mirrorHead {
	heads := map[string]mirrorHead{}
	root, fresh := "", false
	for i, line := range strings.Split(out, "\n") {
		if i == 0 {
			continue
		}
		if line == listMarkerEnd {
			break
		}
		if r, ok := strings.CutPrefix(line, "R "); ok {
			root, fresh = r, true
			continue
		}
		if h, ok := strings.CutPrefix(line, "H "); ok && fresh {
			f := strings.Fields(h)
			if len(f) == 2 && isHash(f[0]) {
				heads[root] = mirrorHead{head: f[0], commit: f[1] == "1"}
			}
		}
		fresh = false
	}
	return heads
}
