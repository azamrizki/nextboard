package gitsvc

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/azamrizki/nextboard/internal/jobs"
	"github.com/azamrizki/nextboard/internal/machine"
)

// Branch and tag operations, rebase, compare, reflog and conflict resolution of a full Git
// client (docs/API-studio.md §3.9). As everywhere in the service, a name from a client never
// reaches git as an option: it is checked, then passed after -- or under refs/.

// Exit codes of these scripts (with exitBadRef, exitExists, exitNoBranch, exitBadFrom).
const (
	exitNoConflict = 13
	exitBadWrite   = 14
	exitNoRemote   = 16
	exitNoTag      = 17
)

// RenameBranch renames a local branch (`branch -m`); its upstream and reflog go along.
func (s *Service) RenameBranch(ctx context.Context, r Repo, from, to string) (*Status, error) {
	if err := checkBranchName(from); err != nil {
		return nil, err
	}
	if err := checkBranchName(to); err != nil {
		return nil, err
	}
	unlock, err := s.lock(r, "branch")
	if err != nil {
		return nil, err
	}
	defer unlock()
	qf, qt := machine.Quote(from), machine.Quote(to)
	script := prelude(true, false) +
		`n=$(git check-ref-format --branch ` + qt + ` 2>/dev/null) && [ "$n" = ` + qt + ` ] || exit 7; ` +
		`git show-ref --verify --quiet refs/heads/` + qf + ` || exit 10; ` +
		`git show-ref --verify --quiet refs/heads/` + qt + ` && exit 8; ` +
		`git branch -m -- ` + qf + ` ` + qt
	res, err := s.exec(ctx, r, script, execOpts{timeout: CommitTimeout})
	if err != nil {
		return nil, err
	}
	switch res.ExitCode {
	case 0:
	case exitBadRef:
		return nil, newErr(http.StatusBadRequest, "bad_ref", "invalid branch name: %q", to)
	case exitNoBranch:
		return nil, newErr(http.StatusNotFound, "not_found", "branch %s does not exist", from)
	case exitExists:
		return nil, newErr(http.StatusConflict, "exists", "branch %s already exists", to)
	default:
		return nil, failed(res, "git_refused", http.StatusConflict)
	}
	unlock()
	return s.refresh(r), nil
}

// SetUpstream makes upstream (a remote branch such as origin/main, or a local branch) the
// upstream of a local branch; an empty upstream removes it.
func (s *Service) SetUpstream(ctx context.Context, r Repo, branch, upstream string) (*Status, error) {
	if err := checkBranchName(branch); err != nil {
		return nil, err
	}
	if upstream != "" && (!showRef.MatchString(upstream) || len(upstream) > 256) {
		return nil, newErr(http.StatusBadRequest, "bad_ref", "invalid upstream")
	}
	unlock, err := s.lock(r, "branch")
	if err != nil {
		return nil, err
	}
	defer unlock()
	qb := machine.Quote(branch)
	script := prelude(true, false) + `git show-ref --verify --quiet refs/heads/` + qb + ` || exit 10; `
	if upstream == "" {
		// a branch without an upstream is already what was asked
		script += `git config --get "branch.$(printf '%s' ` + qb + `).merge" >/dev/null 2>&1 || exit 0; git branch --unset-upstream ` + qb
	} else {
		qu := machine.Quote(upstream)
		script += `{ git show-ref --verify --quiet "refs/remotes/"` + qu + ` || git show-ref --verify --quiet "refs/heads/"` + qu + `; } || exit 11; ` +
			`git branch ` + machine.Quote("--set-upstream-to="+upstream) + ` ` + qb
	}
	res, err := s.exec(ctx, r, script, execOpts{timeout: CommitTimeout})
	if err != nil {
		return nil, err
	}
	switch res.ExitCode {
	case 0:
	case exitNoBranch:
		return nil, newErr(http.StatusNotFound, "not_found", "branch %s does not exist", branch)
	case exitBadFrom:
		return nil, newErr(http.StatusNotFound, "not_found", "branch %s does not exist", upstream)
	default:
		return nil, failed(res, "git_refused", http.StatusConflict)
	}
	unlock()
	return s.refresh(r), nil
}

// checkPush makes sure, before a push job starts, that the remote (or, with remote "", a
// default one) exists, and the tag when one is named.
func (s *Service) checkPush(ctx context.Context, r Repo, remote, tag string) error {
	script := prelude(true, true) + pickRemote(remote)
	if tag != "" {
		script += `git show-ref --verify --quiet "refs/tags/"` + machine.Quote(tag) + ` || exit 17; `
	}
	res, err := s.exec(ctx, r, script+`:`, execOpts{timeout: ReadTimeout})
	if err != nil {
		return err
	}
	switch res.ExitCode {
	case 0:
		return nil
	case exitNoRemote:
		if remote == "" {
			return newErr(http.StatusConflict, "no_remote", "the repository has no remote yet")
		}
		return newErr(http.StatusNotFound, "remote_not_found", "remote %s does not exist", remote)
	case exitNoTag:
		return newErr(http.StatusNotFound, "not_found", "tag %s does not exist", tag)
	}
	return failed(res, "git_failed", http.StatusBadGateway)
}

// DeleteRemoteBranch starts a job that deletes a branch on a remote (`push --delete`); the
// remote-tracking branch goes with it.
func (s *Service) DeleteRemoteBranch(ctx context.Context, r Repo, remote, name string, onFinish func(jobs.Job)) (jobs.Job, error) {
	if err := checkRemoteName(remote); err != nil {
		return jobs.Job{}, err
	}
	if err := checkBranchName(name); err != nil {
		return jobs.Job{}, err
	}
	if err := s.checkPush(ctx, r, remote, ""); err != nil {
		return jobs.Job{}, err
	}
	qn := machine.Quote(name)
	script := prelude(true, false) + pickRemote(remote) +
		`git check-ref-format "refs/heads/"` + qn + ` || { echo 'invalid branch name'; exit 7; }; ` +
		`exec git push --progress --delete -- "$r" "refs/heads/"` + qn + ` 2>&1`
	return s.submit(r, jobs.KindGit, "push", func(ctx context.Context, rep *jobs.Reporter) (json.RawMessage, error) {
		rep.Progress("pushing", "Deleting "+remote+"/"+name+"…")
		pw, err := s.netRun(ctx, r, rep, "pushing", script)
		return netResult("push", pw), err
	}, onFinish)
}

// DeleteTag deletes a local tag.
func (s *Service) DeleteTag(ctx context.Context, r Repo, name string) (*Status, error) {
	if name == "" || len(name) > 256 {
		return nil, newErr(http.StatusBadRequest, "bad_ref", "invalid tag name")
	}
	unlock, err := s.lock(r, "tag")
	if err != nil {
		return nil, err
	}
	defer unlock()
	qn := machine.Quote(name)
	script := prelude(true, false) + `git check-ref-format "refs/tags/"` + qn + ` || exit 11; ` +
		`git show-ref --verify --quiet "refs/tags/"` + qn + ` || exit 17; git tag -d -- ` + qn
	res, err := s.exec(ctx, r, script, execOpts{timeout: CommitTimeout})
	if err != nil {
		return nil, err
	}
	switch res.ExitCode {
	case 0:
	case exitBadFrom:
		return nil, newErr(http.StatusBadRequest, "bad_ref", "invalid tag name")
	case exitNoTag:
		return nil, newErr(http.StatusNotFound, "not_found", "tag %s does not exist", name)
	default:
		return nil, failed(res, "git_refused", http.StatusConflict)
	}
	unlock()
	return s.refresh(r), nil
}

// PushTag starts a job that pushes one tag to a remote ("" = origin, else the first one).
func (s *Service) PushTag(ctx context.Context, r Repo, name, remote string, onFinish func(jobs.Job)) (jobs.Job, error) {
	if name == "" || len(name) > 256 || strings.ContainsAny(name, "\x00\n\r") {
		return jobs.Job{}, newErr(http.StatusBadRequest, "bad_ref", "invalid tag name")
	}
	if remote != "" {
		if err := checkRemoteName(remote); err != nil {
			return jobs.Job{}, err
		}
	}
	if err := s.checkPush(ctx, r, remote, name); err != nil {
		return jobs.Job{}, err
	}
	qn := machine.Quote(name)
	script := prelude(true, false) + pickRemote(remote) +
		`git check-ref-format "refs/tags/"` + qn + ` || { echo 'invalid tag name'; exit 7; }; ` +
		`exec git push --progress -- "$r" "refs/tags/"` + qn + `":refs/tags/"` + qn + ` 2>&1`
	return s.submit(r, jobs.KindGit, "push", func(ctx context.Context, rep *jobs.Reporter) (json.RawMessage, error) {
		rep.Progress("pushing", "Pushing tag "+name+"…")
		pw, err := s.netRun(ctx, r, rep, "pushing", script)
		return netResult("push", pw), err
	}, onFinish)
}

// Rebase rebases the checked-out branch onto a ref, not interactively. With autostash the
// changes not committed are stashed first and put back after. A conflict is no failure: the
// status then shows operation "rebase" with its step, and …/operation/{continue|skip|abort}
// goes on.
func (s *Service) Rebase(ctx context.Context, r Repo, onto string, autostash bool) (*Status, error) {
	if !showRef.MatchString(onto) || len(onto) > 256 {
		return nil, newErr(http.StatusBadRequest, "bad_ref", "invalid ref")
	}
	unlock, err := s.lock(r, "rebase")
	if err != nil {
		return nil, err
	}
	defer unlock()
	script := prelude(true, false) +
		`h=$(git rev-parse -q --verify ` + machine.Quote(onto+"^{commit}") + ` 2>/dev/null) || exit 11; git rebase`
	if autostash {
		script += ` --autostash`
	}
	res, err := s.exec(ctx, r, script+` "$h"`, execOpts{timeout: CommitTimeout})
	if err != nil {
		return nil, err
	}
	out := string(res.Stdout) + string(res.Stderr)
	switch {
	case res.ExitCode == 0:
	case res.ExitCode == exitBadFrom:
		return nil, newErr(http.StatusBadRequest, "bad_ref", "%s is not a commit", onto)
	case strings.Contains(out, "CONFLICT") || strings.Contains(out, "could not apply"):
	case identityMissing(string(res.Stderr)):
		return nil, newErr(http.StatusUnprocessableEntity, "git_identity", "git user.name / user.email is not set on this machine")
	default:
		return nil, failed(res, "git_refused", http.StatusConflict)
	}
	unlock()
	return s.refresh(r), nil
}

// Compare is GET …/git/compare: the commits on each side and the files that differ.
type Compare struct {
	A string `json:"a"`
	B string `json:"b"`
	// AOnly are the commits a has and b has not, newest first (≤ MaxGraph); ACount counts them
	// all. BOnly and BCount the other way round.
	AOnly  []Commit `json:"aOnly"`
	BOnly  []Commit `json:"bOnly"`
	ACount int      `json:"aCount"`
	BCount int      `json:"bCount"`
	// Files is what changes from a's tree to b's (≤ MaxCommitFiles).
	Files     []CommitFile `json:"files"`
	Truncated bool         `json:"truncated"`
}

// Compare compares two refs.
func (s *Service) Compare(ctx context.Context, r Repo, a, b string) (*Compare, error) {
	for _, ref := range []string{a, b} {
		if !showRef.MatchString(ref) || len(ref) > 256 {
			return nil, newErr(http.StatusBadRequest, "bad_ref", "invalid ref")
		}
	}
	m := nonce()
	sec := func(name string) string { return section(m, name) }
	n := strconv.Itoa(MaxGraph)
	const format = ` --no-color --format='%H%x00%h%x00%s%x00%an%x00%aI%x00'`
	script := prelude(true, true) +
		`ha=$(git rev-parse -q --verify ` + machine.Quote(a+"^{commit}") + ` 2>/dev/null) || exit 11; ` +
		`hb=$(git rev-parse -q --verify ` + machine.Quote(b+"^{commit}") + ` 2>/dev/null) || exit 12; ` +
		sec("count") + `git rev-list --left-right --count "$ha...$hb" --; ` +
		sec("a") + `git log -n ` + n + format + ` "$ha" "^$hb" --; ` +
		sec("b") + `git log -n ` + n + format + ` "$hb" "^$ha" --; ` +
		sec("unpushed") + `git rev-list -n ` + n + ` "$ha" "$hb" --not --remotes --; ` +
		sec("files") + `git diff-tree -r -M --name-status -z "$ha" "$hb"; ` +
		sec("stats") + `git diff-tree -r -M --numstat -z "$ha" "$hb"; ` +
		sec("end") + `:`
	res, err := s.exec(ctx, r, script, execOpts{timeout: ReadTimeout})
	if err != nil {
		return nil, err
	}
	switch res.ExitCode {
	case 0:
	case 11:
		return nil, newErr(http.StatusNotFound, "commit_not_found", "%s is not a commit", a)
	case 12:
		return nil, newErr(http.StatusNotFound, "commit_not_found", "%s is not a commit", b)
	default:
		return nil, failed(res, "git_failed", http.StatusBadGateway)
	}
	secs := parseSections(res.Stdout, m)
	if _, ok := secs["end"]; !ok {
		return nil, failed(res, "git_failed", http.StatusBadGateway)
	}
	unpushed := logMark + string(secs["unpushed"])
	c := &Compare{A: a, B: b, AOnly: parseLog(string(secs["a"]) + unpushed), BOnly: parseLog(string(secs["b"]) + unpushed)}
	if f := strings.Fields(string(secs["count"])); len(f) == 2 {
		c.ACount, _ = strconv.Atoi(f[0])
		c.BCount, _ = strconv.Atoi(f[1])
	}
	c.Files, c.Truncated = parseFiles(string(secs["files"]), string(secs["stats"]))
	return c, nil
}

// ReflogEntry is one move of HEAD.
type ReflogEntry struct {
	Selector string    `json:"selector"` // HEAD@{n}
	Hash     string    `json:"hash"`
	Short    string    `json:"short"`
	Action   string    `json:"action"`  // "commit: …", "checkout: moving from a to b", "rebase (finish): …"
	Subject  string    `json:"subject"` // of the commit HEAD moved to
	At       time.Time `json:"at"`
}

// Reflog lists the last moves of HEAD, newest first (limit ≤ MaxGraph, 100 by default).
func (s *Service) Reflog(ctx context.Context, r Repo, limit int) ([]ReflogEntry, error) {
	if limit <= 0 {
		limit = MaxLog
	}
	limit = min(limit, MaxGraph)
	script := prelude(true, true) +
		`git rev-parse -q --verify HEAD >/dev/null 2>&1 || exit 0; ` +
		`git rev-parse -q --verify HEAD@{0} >/dev/null 2>&1 || exit 0; ` +
		`git log -g -n ` + strconv.Itoa(limit) + ` --no-color --date=unix --format='%H%x00%h%x00%gd%x00%gs%x00%s%x00' HEAD --`
	res, err := s.exec(ctx, r, script, execOpts{timeout: ReadTimeout})
	if err != nil {
		return nil, err
	}
	if res.ExitCode != 0 {
		return nil, failed(res, "git_failed", http.StatusBadGateway)
	}
	items := []ReflogEntry{}
	f := strings.Split(string(res.Stdout), "\x00")
	for i := 0; i+4 < len(f); i += 5 {
		h := strings.TrimSpace(f[i])
		if h == "" {
			continue
		}
		e := ReflogEntry{Selector: "HEAD@{" + strconv.Itoa(len(items)) + "}", Hash: h, Short: f[i+1], Action: f[i+3], Subject: f[i+4]}
		if _, ts, ok := strings.Cut(f[i+2], "@{"); ok {
			if n, err := strconv.ParseInt(strings.TrimSuffix(ts, "}"), 10, 64); err == nil {
				e.At = time.Unix(n, 0).UTC()
			}
		}
		items = append(items, e)
	}
	return items, nil
}

// Conflict is GET …/git/conflict: the versions of a file in conflict. Base, Ours and Theirs
// are the index stages 1, 2 and 3, Current the file in the work tree (with git's markers);
// nil means that version does not exist (a file added on both sides has no base, one deleted
// on a side has no version there). A binary file has "" for the versions that exist.
type Conflict struct {
	Path    string  `json:"path"`
	Base    *string `json:"base"`
	Ours    *string `json:"ours"`
	Theirs  *string `json:"theirs"`
	Current *string `json:"current"`
	Binary  bool    `json:"binary"`
}

// Conflict reads the versions of a path in conflict; 409 no_conflict when it is not.
func (s *Service) Conflict(ctx context.Context, r Repo, p string) (*Conflict, error) {
	p, err := cleanPath(p)
	if err != nil {
		return nil, err
	}
	q := machine.Quote(p)
	m := nonce()
	script := prelude(true, true) + `[ -n "$(git ls-files -u -- ` + q + `)" ] || exit 13; `
	for _, n := range []string{"1", "2", "3"} {
		qs := machine.Quote(":" + n + ":" + p)
		script += section(m, n) + `if git cat-file -e ` + qs + ` 2>/dev/null; then printf y; git cat-file blob ` + qs + `; fi; `
	}
	script += section(m, "w") + `if [ -f ` + q + ` ] && [ ! -L ` + q + ` ]; then printf y; cat -- ` + q + `; fi; ` + section(m, "end") + `:`
	res, err := s.exec(ctx, r, script, execOpts{timeout: ReadTimeout, maxOutput: 4 * MaxShow})
	if err != nil {
		return nil, err
	}
	switch {
	case res.ExitCode == exitNoConflict:
		return nil, newErr(http.StatusConflict, "no_conflict", "%s is not in conflict", p)
	case res.ExitCode != 0:
		return nil, failed(res, "git_failed", http.StatusBadGateway)
	case res.Truncated:
		return nil, newErr(http.StatusRequestEntityTooLarge, "too_large", "the versions of %s are too large to show", p)
	}
	secs := parseSections(res.Stdout, m)
	if _, ok := secs["end"]; !ok {
		return nil, failed(res, "git_failed", http.StatusBadGateway)
	}
	c := &Conflict{Path: p}
	slots := []**string{&c.Base, &c.Ours, &c.Theirs, &c.Current}
	for i, name := range []string{"1", "2", "3", "w"} {
		body, ok := bytes.CutPrefix(secs[name], []byte("y"))
		if !ok {
			continue
		}
		if bytes.IndexByte(body[:min(len(body), 8<<10)], 0) >= 0 || !utf8.Valid(body) {
			c.Binary = true
		}
		t := string(body)
		*slots[i] = &t
	}
	if c.Binary {
		for _, v := range slots {
			if *v != nil {
				**v = ""
			}
		}
	}
	return c, nil
}

// Resolve settles a path in conflict and stages the result: "ours" or "theirs" takes that
// side's version (`checkout --ours/--theirs`; a side that deleted the file deletes it), "text"
// writes text to the file.
func (s *Service) Resolve(ctx context.Context, r Repo, p, take string, text *string) (*Status, error) {
	p, err := cleanPath(p)
	if err != nil {
		return nil, err
	}
	q := machine.Quote(p)
	o := execOpts{timeout: CommitTimeout}
	var do string
	switch take {
	case "ours", "theirs":
		stage := map[string]string{"ours": "2", "theirs": "3"}[take]
		do = `if git cat-file -e ` + machine.Quote(":"+stage+":"+p) + ` 2>/dev/null; then git checkout --` + take + ` -- ` + q + ` && git add -- ` + q +
			`; else git rm -q -f -- ` + q + `; fi`
	case "text":
		if text == nil {
			return nil, newErr(http.StatusBadRequest, "no_text", "text is missing")
		}
		if len(*text) > MaxShow {
			return nil, newErr(http.StatusRequestEntityTooLarge, "too_large", "the text is too large")
		}
		o.stdin = []byte(*text)
		// written only inside the work tree: not through a symlink, not into a folder that
		// leads elsewhere
		do = `[ -L ` + q + ` ] && exit 14; nb_d=$(cd -- "$(dirname -- ` + q + `)" 2>/dev/null && pwd -P) || exit 14; ` +
			`case "$nb_d/" in "$(pwd -P)/"*) ;; *) exit 14;; esac; ` +
			`cat > ` + q + ` || exit 14; git add -- ` + q
	default:
		return nil, newErr(http.StatusBadRequest, "bad_action", "take is ours, theirs or text")
	}
	unlock, err := s.lock(r, "resolve")
	if err != nil {
		return nil, err
	}
	defer unlock()
	script := prelude(true, false) + `[ -n "$(git ls-files -u -- ` + q + `)" ] || exit 13; ` + do
	res, err := s.exec(ctx, r, script, o)
	if err != nil {
		return nil, err
	}
	switch res.ExitCode {
	case 0:
	case exitNoConflict:
		return nil, newErr(http.StatusConflict, "no_conflict", "%s is not in conflict", p)
	case exitBadWrite:
		return nil, newErr(http.StatusConflict, "bad_path", "%s cannot be written", p)
	default:
		return nil, failed(res, "git_refused", http.StatusConflict)
	}
	unlock()
	return s.refresh(r), nil
}
