package server

import (
	"net/http"
	"strconv"
)

// The parts of a full Git client (docs/API-studio.md §3.9): refs, branch and tag operations,
// rebase, compare, reflog and conflict resolution.

func (s *Server) routesGitFork(authed func(string, handler)) {
	authed("GET /api/projects/{id}/git/refs", s.handleGitRefs)
	authed("POST /api/projects/{id}/git/branches/{name}/rename", s.handleGitBranchRename)
	authed("POST /api/projects/{id}/git/upstream", s.handleGitUpstream)
	authed("DELETE /api/projects/{id}/git/tags/{name...}", s.handleGitTagDelete)
	authed("POST /api/projects/{id}/git/tags/{name}/push", s.handleGitTagPush)
	authed("POST /api/projects/{id}/git/rebase", s.handleGitRebase)
	authed("GET /api/projects/{id}/git/compare", s.handleGitCompare)
	authed("GET /api/projects/{id}/git/reflog", s.handleGitReflog)
	authed("GET /api/projects/{id}/git/conflict", s.handleGitConflict)
	authed("POST /api/projects/{id}/git/resolve", s.handleGitResolve)
}

func (s *Server) handleGitRefs(w http.ResponseWriter, r *http.Request, p *principal) {
	rp, ok := s.repo(w, r)
	if !ok {
		return
	}
	refs, err := s.gitPrev.git.Refs(r.Context(), rp)
	if err != nil {
		gitErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, refs)
}

func (s *Server) handleGitBranchRename(w http.ResponseWriter, r *http.Request, p *principal) {
	rp, ok := s.repo(w, r)
	if !ok {
		return
	}
	var req struct {
		To string `json:"to"`
	}
	if !decode(w, r, &req) {
		return
	}
	st, err := s.gitPrev.git.RenameBranch(r.Context(), rp, r.PathValue("name"), req.To)
	gitStatusReply(w, st, err)
}

func (s *Server) handleGitUpstream(w http.ResponseWriter, r *http.Request, p *principal) {
	rp, ok := s.repo(w, r)
	if !ok {
		return
	}
	var req struct {
		Branch   string `json:"branch"`
		Upstream string `json:"upstream"`
	}
	if !decode(w, r, &req) {
		return
	}
	st, err := s.gitPrev.git.SetUpstream(r.Context(), rp, req.Branch, req.Upstream)
	gitStatusReply(w, st, err)
}

func (s *Server) handleGitTagDelete(w http.ResponseWriter, r *http.Request, p *principal) {
	rp, ok := s.repo(w, r)
	if !ok {
		return
	}
	st, err := s.gitPrev.git.DeleteTag(r.Context(), rp, r.PathValue("name"))
	gitStatusReply(w, st, err)
}

func (s *Server) handleGitTagPush(w http.ResponseWriter, r *http.Request, p *principal) {
	rp, ok := s.repo(w, r)
	if !ok {
		return
	}
	var req struct {
		Remote string `json:"remote"`
	}
	if !optional(w, r, &req) {
		return
	}
	j, err := s.gitPrev.git.PushTag(r.Context(), rp, r.PathValue("name"), req.Remote, nil)
	if err != nil {
		gitErr(w, err)
		return
	}
	writeJSON(w, http.StatusAccepted, j)
}

func (s *Server) handleGitRebase(w http.ResponseWriter, r *http.Request, p *principal) {
	rp, ok := s.repo(w, r)
	if !ok {
		return
	}
	var req struct {
		Onto      string `json:"onto"`
		Autostash bool   `json:"autostash"`
	}
	if !decode(w, r, &req) {
		return
	}
	st, err := s.gitPrev.git.Rebase(r.Context(), rp, req.Onto, req.Autostash)
	gitStatusReply(w, st, err)
}

func (s *Server) handleGitCompare(w http.ResponseWriter, r *http.Request, p *principal) {
	rp, ok := s.repo(w, r)
	if !ok {
		return
	}
	q := r.URL.Query()
	c, err := s.gitPrev.git.Compare(r.Context(), rp, q.Get("a"), q.Get("b"))
	if err != nil {
		gitErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, c)
}

func (s *Server) handleGitReflog(w http.ResponseWriter, r *http.Request, p *principal) {
	rp, ok := s.repo(w, r)
	if !ok {
		return
	}
	limit, _ := strconv.Atoi(r.URL.Query().Get("limit"))
	items, err := s.gitPrev.git.Reflog(r.Context(), rp, limit)
	if err != nil {
		gitErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"items": items})
}

func (s *Server) handleGitConflict(w http.ResponseWriter, r *http.Request, p *principal) {
	rp, ok := s.repo(w, r)
	if !ok {
		return
	}
	c, err := s.gitPrev.git.Conflict(r.Context(), rp, r.URL.Query().Get("path"))
	if err != nil {
		gitErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, c)
}

func (s *Server) handleGitResolve(w http.ResponseWriter, r *http.Request, p *principal) {
	rp, ok := s.repo(w, r)
	if !ok {
		return
	}
	var req struct {
		Path string  `json:"path"`
		Take string  `json:"take"`
		Text *string `json:"text"`
	}
	if !decode(w, r, &req) {
		return
	}
	st, err := s.gitPrev.git.Resolve(r.Context(), rp, req.Path, req.Take, req.Text)
	gitStatusReply(w, st, err)
}
