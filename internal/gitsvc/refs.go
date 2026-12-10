package gitsvc

import (
	"context"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"

	"github.com/azamrizki/nextboard/internal/machine"
)

// Everything the sidebar of a full Git client lists (docs/API-studio.md §3.9): branches,
// remotes and their branches, tags, stashes, submodules and worktrees.

// MaxRefs bounds each kind of ref in Refs.
const MaxRefs = 5000

// RefBranch is a local branch.
type RefBranch struct {
	Name     string `json:"name"`
	SHA      string `json:"sha"`
	Current  bool   `json:"current"`
	Upstream string `json:"upstream,omitempty"`
	Ahead    int    `json:"ahead"`
	Behind   int    `json:"behind"`
	// Gone says the upstream no longer exists (deleted on the remote, then fetched with prune).
	Gone bool `json:"gone,omitempty"`
}

// RemoteBranch is a branch of a remote as the last fetch saw it.
type RemoteBranch struct {
	Name string `json:"name"` // without the remote: "feature/x"
	Ref  string `json:"ref"`  // with it: "origin/feature/x"
	SHA  string `json:"sha"`
}

// Remote is a configured remote, or a remote whose branches are still there after it was
// removed (no URLs then).
type Remote struct {
	Name     string `json:"name"`
	FetchURL string `json:"fetchUrl"`
	PushURL  string `json:"pushUrl"`
	// Head is the remote's default branch (refs/remotes/<name>/HEAD), when known.
	Head     string         `json:"head,omitempty"`
	Branches []RemoteBranch `json:"branches"`
}

// RefTag is a tag; SHA is the commit it points at.
type RefTag struct {
	Name      string `json:"name"`
	SHA       string `json:"sha"`
	Annotated bool   `json:"annotated"`
	// Message is the subject of an annotated tag's message.
	Message string `json:"message,omitempty"`
}

// RefStash is an entry of the stash.
type RefStash struct {
	Index   int    `json:"index"`
	Ref     string `json:"ref"` // stash@{index}
	SHA     string `json:"sha"`
	Message string `json:"message"`
}

// Submodule is a submodule of the repository. SHA is the commit the repository records;
// Status is "clean" (checked out at it), "modified" (at another commit), "uninitialized"
// or "conflict".
type Submodule struct {
	Path   string `json:"path"`
	SHA    string `json:"sha"`
	Status string `json:"status"`
}

// Worktree is a working tree of the repository; Branch is "" when detached.
type Worktree struct {
	Path    string `json:"path"`
	Branch  string `json:"branch"`
	SHA     string `json:"sha"`
	Current bool   `json:"current"`
}

// Refs is GET …/git/refs.
type Refs struct {
	// Head is the branch checked out ("" when detached or before the first commit's branch).
	Head       string      `json:"head"`
	Branches   []RefBranch `json:"branches"`
	Remotes    []Remote    `json:"remotes"`
	Tags       []RefTag    `json:"tags"`
	Stashes    []RefStash  `json:"stashes"`
	Submodules []Submodule `json:"submodules"`
	Worktrees  []Worktree  `json:"worktrees"`
	// Truncated says a kind stopped at MaxRefs.
	Truncated bool `json:"truncated"`
}

func refsScript(m string) string {
	sec := func(name string) string { return section(m, name) }
	n := strconv.Itoa(MaxRefs)
	subs := `while read -r nb_k nb_p; do [ -n "$nb_p" ] || continue; ` +
		`nb_s=$(git ls-files -s -- "$nb_p" | head -n 3 | cut -f1 | tr '\n' ' '); nb_h=; ` +
		`if [ -e "$nb_p/.git" ]; then nb_h=$(git -C "$nb_p" rev-parse -q --verify HEAD 2>/dev/null); fi; ` +
		`printf '%s\000%s\000%s\000' "$nb_p" "$nb_s" "$nb_h"; done`
	return prelude(true, true) +
		sec("top") + `printf '%s' "$top"; ` +
		sec("heads") + `git for-each-ref --count=` + n + ` --format='%(refname)%00%(objectname)%00%(HEAD)%00%(upstream:short)%00%(upstream:track)%00' refs/heads/; ` +
		sec("urls") + `git remote -v; ` +
		sec("remotes") + `git for-each-ref --count=` + n + ` --format='%(refname)%00%(objectname)%00%(symref)%00' refs/remotes/; ` +
		sec("tags") + `git for-each-ref --count=` + n + ` --sort=-v:refname --format='%(refname)%00%(objectname)%00%(objecttype)%00%(*objectname)%00%(contents:subject)%00' refs/tags/; ` +
		sec("stash") + `if git rev-parse -q --verify refs/stash >/dev/null 2>&1; then git stash list -n ` + n + ` --no-color --format='%gd%x00%H%x00%gs%x00'; fi; ` +
		sec("subs") + `if [ -f .gitmodules ]; then git config -f .gitmodules --get-regexp '^submodule\..*\.path$' 2>/dev/null | ` + subs + `; fi; ` +
		sec("worktrees") + `git worktree list --porcelain -z 2>/dev/null || git worktree list --porcelain 2>/dev/null; ` +
		sec("end") + `:`
}

// Refs lists the repository's branches, remotes, tags, stashes, submodules and worktrees.
func (s *Service) Refs(ctx context.Context, r Repo) (*Refs, error) {
	m := nonce()
	res, err := s.exec(ctx, r, refsScript(m), execOpts{timeout: ReadTimeout})
	if err != nil {
		return nil, err
	}
	secs := parseSections(res.Stdout, m)
	if _, ok := secs["end"]; !ok {
		return nil, failed(res, "git_failed", http.StatusBadGateway)
	}
	return parseRefsOutput(secs), nil
}

func parseRefsOutput(secs map[string][]byte) *Refs {
	out := &Refs{Branches: []RefBranch{}, Remotes: []Remote{}, Tags: []RefTag{}, Stashes: []RefStash{}, Submodules: []Submodule{}, Worktrees: []Worktree{}}
	// local branches
	f := strings.Split(string(secs["heads"]), "\x00")
	for i := 0; i+4 < len(f); i += 5 {
		name, ok := strings.CutPrefix(strings.TrimSpace(f[i]), "refs/heads/")
		if !ok || name == "" {
			continue
		}
		b := RefBranch{Name: name, SHA: f[i+1], Current: strings.TrimSpace(f[i+2]) == "*", Upstream: f[i+3]}
		b.Ahead, b.Behind, b.Gone = parseTrack(f[i+4])
		if b.Current {
			out.Head = name
		}
		out.Branches = append(out.Branches, b)
	}
	out.Truncated = out.Truncated || len(out.Branches) >= MaxRefs
	// remotes and their URLs
	byName := map[string]*Remote{}
	var order []string
	remote := func(name string) *Remote {
		if rm, ok := byName[name]; ok {
			return rm
		}
		rm := &Remote{Name: name, Branches: []RemoteBranch{}}
		byName[name] = rm
		order = append(order, name)
		return rm
	}
	for _, l := range strings.Split(string(secs["urls"]), "\n") {
		name, rest, ok := strings.Cut(strings.TrimSpace(l), "\t")
		if !ok || name == "" {
			continue
		}
		rm := remote(name)
		if u, ok := strings.CutSuffix(rest, " (fetch)"); ok {
			rm.FetchURL = CleanRemoteURL(u)
		} else if u, ok := strings.CutSuffix(rest, " (push)"); ok {
			rm.PushURL = CleanRemoteURL(u)
		}
	}
	configured := append([]string(nil), order...)
	// the remote of refs/remotes/<x>: the longest configured name x starts with
	owner := func(x string) (string, string) {
		best := ""
		for _, n := range configured {
			if strings.HasPrefix(x, n+"/") && len(n) > len(best) {
				best = n
			}
		}
		if best == "" {
			first, _, _ := strings.Cut(x, "/")
			best = first
		}
		return best, strings.TrimPrefix(x, best+"/")
	}
	f = strings.Split(string(secs["remotes"]), "\x00")
	n := 0
	for i := 0; i+2 < len(f); i += 3 {
		ref, ok := strings.CutPrefix(strings.TrimSpace(f[i]), "refs/remotes/")
		if !ok || ref == "" {
			continue
		}
		n++
		rname, branch := owner(ref)
		rm := remote(rname)
		if sym := f[i+2]; sym != "" {
			if branch == "HEAD" {
				rm.Head = strings.TrimPrefix(sym, "refs/remotes/"+rname+"/")
			}
			continue
		}
		rm.Branches = append(rm.Branches, RemoteBranch{Name: branch, Ref: ref, SHA: f[i+1]})
	}
	out.Truncated = out.Truncated || n >= MaxRefs
	for _, name := range order {
		out.Remotes = append(out.Remotes, *byName[name])
	}
	// tags
	f = strings.Split(string(secs["tags"]), "\x00")
	for i := 0; i+4 < len(f); i += 5 {
		name, ok := strings.CutPrefix(strings.TrimSpace(f[i]), "refs/tags/")
		if !ok || name == "" {
			continue
		}
		t := RefTag{Name: name, SHA: f[i+1]}
		if f[i+2] == "tag" {
			t.Annotated, t.Message = true, f[i+4]
			if f[i+3] != "" {
				t.SHA = f[i+3]
			}
		}
		out.Tags = append(out.Tags, t)
	}
	out.Truncated = out.Truncated || len(out.Tags) >= MaxRefs
	// stashes
	f = strings.Split(string(secs["stash"]), "\x00")
	for i := 0; i+2 < len(f); i += 3 {
		ref := strings.TrimSpace(f[i])
		idx, ok := strings.CutPrefix(ref, "stash@{")
		if !ok {
			continue
		}
		k, err := strconv.Atoi(strings.TrimSuffix(idx, "}"))
		if err != nil {
			continue
		}
		out.Stashes = append(out.Stashes, RefStash{Index: k, Ref: ref, SHA: f[i+1], Message: f[i+2]})
	}
	// submodules
	f = strings.Split(string(secs["subs"]), "\x00")
	for i := 0; i+2 < len(f); i += 3 {
		p := strings.TrimSpace(f[i])
		entries := strings.Fields(f[i+1]) // mode sha stage, per index entry
		if p == "" || len(entries) < 3 || entries[0] != "160000" {
			continue
		}
		sm := Submodule{Path: p, SHA: entries[1]}
		switch head := strings.TrimSpace(f[i+2]); {
		case entries[2] != "0":
			sm.Status = "conflict"
		case head == "":
			sm.Status = "uninitialized"
		case head != sm.SHA:
			sm.Status = "modified"
		default:
			sm.Status = "clean"
		}
		out.Submodules = append(out.Submodules, sm)
	}
	// worktrees
	top := string(secs["top"])
	wt := string(secs["worktrees"])
	sep := "\n"
	if strings.Contains(wt, "\x00") {
		sep = "\x00"
	}
	var cur *Worktree
	for _, l := range strings.Split(wt, sep) {
		switch {
		case strings.HasPrefix(l, "worktree "):
			out.Worktrees = append(out.Worktrees, Worktree{Path: strings.TrimPrefix(l, "worktree ")})
			cur = &out.Worktrees[len(out.Worktrees)-1]
			cur.Current = cur.Path == top
		case cur == nil:
		case strings.HasPrefix(l, "HEAD "):
			cur.SHA = strings.TrimPrefix(l, "HEAD ")
		case strings.HasPrefix(l, "branch "):
			cur.Branch = strings.TrimPrefix(strings.TrimPrefix(l, "branch "), "refs/heads/")
		}
	}
	return out
}

// parseTrack reads %(upstream:track): "[ahead 1, behind 2]", "[gone]" or "".
func parseTrack(track string) (ahead, behind int, gone bool) {
	track = strings.Trim(strings.TrimSpace(track), "[]")
	if track == "gone" {
		return 0, 0, true
	}
	for _, part := range strings.Split(track, ",") {
		w := strings.Fields(part)
		if len(w) == 2 {
			n, _ := strconv.Atoi(w[1])
			switch w[0] {
			case "ahead":
				ahead = n
			case "behind":
				behind = n
			}
		}
	}
	return ahead, behind, false
}

var credsInURL = regexp.MustCompile(`^([A-Za-z][A-Za-z0-9+.-]*://)[^/]*@`)

// CleanRemoteURL hides the credentials a remote URL may carry: all of the user part of an
// http(s) URL, the password of any other ("ssh://git@host" keeps its user name).
func CleanRemoteURL(raw string) string {
	u, err := url.Parse(raw)
	if err != nil || u.Scheme == "" || u.Opaque != "" {
		if strings.Contains(raw, "://") {
			return credsInURL.ReplaceAllString(raw, "$1")
		}
		return raw // a path or scp-like user@host:path, which has no password
	}
	if u.User == nil {
		return raw
	}
	if _, has := u.User.Password(); !has && u.Scheme != "http" && u.Scheme != "https" {
		return raw
	}
	if u.Scheme == "http" || u.Scheme == "https" {
		u.User = nil
	} else {
		u.User = url.User(u.User.Username())
	}
	return u.String()
}

var remoteNameRe = regexp.MustCompile(`^[A-Za-z0-9_][A-Za-z0-9._/-]*$`)

// checkRemoteName is a cheap check of a remote's name; the scripts make sure it exists.
func checkRemoteName(name string) error {
	if len(name) > 200 || !remoteNameRe.MatchString(name) || strings.Contains(name, "..") {
		return newErr(http.StatusBadRequest, "bad_remote", "invalid remote name: %q", name)
	}
	return nil
}

// pickRemote is a script piece that sets $r to the remote named q, or with q empty to
// origin, else the first remote; it exits 16 when there is none.
func pickRemote(name string) string {
	if name != "" {
		return `r=` + machine.Quote(name) + `; git remote get-url "$r" >/dev/null 2>&1 || exit 16; `
	}
	return `r=origin; git remote get-url "$r" >/dev/null 2>&1 || r=$(git remote | head -n 1); [ -n "$r" ] || exit 16; `
}
