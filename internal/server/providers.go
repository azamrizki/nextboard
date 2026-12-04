package server

// API providers (docs/API-agents.md §10.2): the store, consoles that run on one, the test of a
// connection, and what a provider costs this month. The key leaves the store only into the
// environment of a process that uses it.

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/azamrizki/nextboard/internal/agent"
	"github.com/azamrizki/nextboard/internal/jobs"
	"github.com/azamrizki/nextboard/internal/machine"
	"github.com/azamrizki/nextboard/internal/orch"
	"github.com/azamrizki/nextboard/internal/providers"
	"github.com/azamrizki/nextboard/internal/session"
	"github.com/azamrizki/nextboard/internal/usage"
)

// ---- consoles on a provider (session.ProviderHub)

type providerHub struct{ s *Server }

func (h providerHub) Check(id string, a agent.Agent) error {
	p, ok := h.s.providers.Get(id)
	if !ok {
		return fmt.Errorf("%w: it was removed", session.ErrProviderNotFound)
	}
	if !providers.Compatible(a.CapBase(), p) {
		return fmt.Errorf("%w: %s", session.ErrProviderMismatch, compatHint(a, p))
	}
	if p.Budget > 0 {
		if sp := h.s.providerSpend(p, monthOf(time.Now())); sp.Cost >= p.Budget {
			return fmt.Errorf("%w: %s has spent $%.2f of its $%.2f for %s", session.ErrProviderBudget, p.Name, sp.Cost, p.Budget, sp.Month)
		}
	}
	return nil
}

func compatHint(a agent.Agent, p providers.Provider) string {
	switch a.CapBase() {
	case "claude":
		return a.Name + " needs an Anthropic-compatible provider"
	case "codex":
		return a.Name + " needs an OpenAI provider with the Responses API"
	}
	return a.Name + " cannot use API providers; Claude Code, Codex, OpenCode and NextCode can"
}

func (h providerHub) Launch(id string, a agent.Agent) (*agent.ProviderLaunch, error) {
	if err := h.Check(id, a); err != nil {
		return nil, err
	}
	p, ok := h.s.providers.Get(id)
	if !ok {
		return nil, session.ErrProviderNotFound
	}
	key, err := h.s.providers.Key(id)
	if err != nil {
		return nil, fmt.Errorf("the key of %s cannot be read: %w", p.Name, err)
	}
	dir, err := h.s.providerConfigDir(p, a.CapBase(), key)
	if err != nil {
		return nil, err
	}
	_, bwrap := exec.LookPath("bwrap")
	return &agent.ProviderLaunch{ID: p.ID, Name: p.Name, Kind: p.Kind, BaseURL: p.BaseURL, API: p.API, Auth: p.Auth,
		Model: p.Model, FastModel: p.FastModel, Key: key, ConfigDir: dir, Scrub: bwrap == nil}, nil
}

func (h providerHub) Name(id string) string {
	if p, ok := h.s.providers.Get(id); ok {
		return p.Name
	}
	return ""
}

func (h providerHub) ConfigDir(id string, a agent.Agent) string {
	if f := providerFolder(a.CapBase()); f != "" {
		return h.s.st.Path("providers", id, f)
	}
	return ""
}

// providerFolder names the folder of a CLI in a provider's (<data>/providers/<id>/<folder>): Claude
// Code's and Codex's config, NextCode's own agent's usage ledger. "" = the CLI has none.
func providerFolder(base string) string {
	switch base {
	case "claude", "codex":
		return base
	case "nextcode-api":
		return "nextcode"
	}
	return ""
}

// providerConfigDir makes the CLI's own folder for a provider: apart from every login, so the
// subscription is neither used nor overwritten, and with Claude Code's first-run questions answered.
// NextCode's own agent gets an empty one for its usage ledger (NEXTCODE_HOME).
func (s *Server) providerConfigDir(p providers.Provider, base, key string) (string, error) {
	folder := providerFolder(base)
	if folder == "" {
		return "", nil
	}
	dir := s.st.Path("providers", p.ID, folder)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return "", err
	}
	if base == "claude" {
		if err := seedClaudeConfig(dir, p, key, s.loginTrusted()); err != nil {
			return "", err
		}
	}
	return dir, nil
}

// seedClaudeConfig answers what Claude Code asks on its first start in a new folder: the theme
// and the onboarding, and for an x-api-key provider whether to use the key it found.
func seedClaudeConfig(dir string, p providers.Provider, key string, trusted []string) error {
	path := filepath.Join(dir, ".claude.json")
	doc := map[string]any{}
	if b, err := os.ReadFile(path); err == nil {
		_ = json.Unmarshal(b, &doc)
	}
	doc["hasCompletedOnboarding"] = true
	// the folders the owner already trusted in a login: no second "trust this folder?" per provider
	if len(trusted) > 0 {
		projects, _ := doc["projects"].(map[string]any)
		if projects == nil {
			projects = map[string]any{}
			doc["projects"] = projects
		}
		for _, f := range trusted {
			entry, _ := projects[f].(map[string]any)
			if entry == nil {
				entry = map[string]any{}
				projects[f] = entry
			}
			entry["hasTrustDialogAccepted"] = true
		}
	}
	doc["lspRecommendationDisabled"] = true
	if _, ok := doc["theme"]; !ok {
		doc["theme"] = "dark"
	}
	if p.Auth == providers.AuthAPIKey && key != "" {
		// Claude Code remembers a key it was told to use by its last 20 characters
		suffix := key[max(0, len(key)-20):]
		approved := []any{}
		if r, ok := doc["customApiKeyResponses"].(map[string]any); ok {
			if a, ok := r["approved"].([]any); ok {
				approved = a
			}
		}
		if !slices.Contains(approved, any(suffix)) {
			approved = append(approved, suffix)
		}
		doc["customApiKeyResponses"] = map[string]any{"approved": approved, "rejected": []any{}}
	}
	b, err := json.MarshalIndent(doc, "", "  ")
	if err != nil {
		return err
	}
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, b, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, path)
}

// loginTrusted lists the folders trusted in the Claude Code logins on This PC: the default login
// profile's config and the owner's own (~/.claude.json). Only the trust is taken, nothing else.
func (s *Server) loginTrusted() []string {
	var files []string
	if id := s.settings.View().Agents.Profiles[machine.LocalID]["claude"]; id != "" {
		if pf, ok := s.profiles.Get(id); ok && pf.Dir != "" {
			files = append(files, filepath.Join(pf.Dir, ".claude.json"))
		}
	}
	if home, err := os.UserHomeDir(); err == nil {
		files = append(files, filepath.Join(home, ".claude.json"))
	}
	seen := map[string]bool{}
	var out []string
	for _, f := range files {
		b, err := os.ReadFile(f)
		if err != nil {
			continue
		}
		var doc struct {
			Projects map[string]struct {
				Trusted bool `json:"hasTrustDialogAccepted"`
			} `json:"projects"`
		}
		if json.Unmarshal(b, &doc) != nil {
			continue
		}
		for dir, pr := range doc.Projects {
			if pr.Trusted && filepath.IsAbs(dir) && !seen[dir] {
				seen[dir] = true
				out = append(out, dir)
			}
		}
	}
	sort.Strings(out)
	return out
}

// ---- what a provider costs

// ProviderSpend is GET /api/providers/{id}/spend.
type ProviderSpend struct {
	Month    string       `json:"month"`
	Cost     float64      `json:"cost"`
	Budget   float64      `json:"budget,omitempty"`
	Tokens   usage.Tokens `json:"tokens"`
	ByModel  []ModelSpend `json:"byModel"`
	Unpriced []string     `json:"unpriced,omitempty"`
}

// ModelSpend is one model's share.
type ModelSpend struct {
	Model string `json:"model"`
	usage.Tokens
	Cost   float64 `json:"cost"`
	Priced bool    `json:"priced"`
}

// spendCache keeps the turns of transcripts that did not change.
type spendCache struct {
	mu    sync.Mutex
	files map[string]cachedTurns
}

type cachedTurns struct {
	size  int64
	mtime time.Time
	turns []usage.Turn
}

func monthOf(t time.Time) string { return t.Local().Format("2006-01") }

// providerTurns are the turns of a provider's consoles (their transcripts in its folders, the
// usage ledger of NextCode's own agent) and of the hidden runs made through it (its ledger).
func (s *Server) providerTurns(id string) []usage.Turn {
	var out []usage.Turn
	c := &s.spend
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.files == nil {
		c.files = map[string]cachedTurns{}
	}
	dir := s.st.Path("providers", id) + string(os.PathSeparator)
	listed := map[string]bool{}
	defer func() {
		// transcripts gone from the provider's folders leave the cache
		for path := range c.files {
			if strings.HasPrefix(path, dir) && !listed[path] {
				delete(c.files, path)
			}
		}
	}()
	for _, base := range []string{"claude", "codex"} {
		for _, fi := range usage.TranscriptFiles(s.st.Path("providers", id, base), base) {
			path := usage.PathOf(fi)
			listed[path] = true
			if ct, ok := c.files[path]; ok && ct.size == fi.Size() && ct.mtime.Equal(fi.ModTime()) {
				out = append(out, ct.turns...)
				continue
			}
			turns, err := usage.FileTurns(path, base)
			if err != nil {
				continue
			}
			c.files[path] = cachedTurns{size: fi.Size(), mtime: fi.ModTime(), turns: turns}
			out = append(out, turns...)
		}
	}
	out = append(out, ledgerFileTurns(filepath.Join(s.st.Path("providers", id, providerFolder("nextcode-api")), "usage.jsonl"))...)
	return append(out, s.ledgerTurns(id)...)
}

// priceOf finds a model's price; OpenCode names models provider/model.
func priceOf(p providers.Provider, model string) (providers.Price, bool) {
	if pr, ok := p.Prices[model]; ok {
		return pr, true
	}
	// A transcript may name the model otherwise than the price list: OpenCode as nextboard/<model>,
	// a router without its own prefix (cx/gpt-x answers as gpt-x), Claude Code without [1m].
	want := bareModel(model)
	keys := make([]string, 0, len(p.Prices))
	for k := range p.Prices {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	for _, k := range keys {
		if bareModel(k) == want {
			return p.Prices[k], true
		}
	}
	return providers.Price{}, false
}

// bareModel is a model name without a provider prefix or a [1m]-style suffix.
func bareModel(m string) string {
	if i := strings.LastIndex(m, "/"); i >= 0 {
		m = m[i+1:]
	}
	if i := strings.Index(m, "["); i > 0 {
		m = m[:i]
	}
	return strings.ToLower(strings.TrimSpace(m))
}

// costOf sums turns into a spend.
func costOf(p providers.Provider, month string, turns []usage.Turn) ProviderSpend {
	return costOfPriced(p, month, turns, nil)
}

// costOfPriced is costOf with ledger entries that carry their own cost (voice): their tokens
// are counted but not priced again.
func costOfPriced(p providers.Provider, month string, turns []usage.Turn, priced []ledgerEntry) ProviderSpend {
	sp := ProviderSpend{Month: month, Budget: p.Budget, ByModel: []ModelSpend{}}
	by := map[string]*ModelSpend{}
	open := map[string]*usage.Tokens{} // each model's tokens without a cost of their own
	fixed := map[string]float64{}      // each model's costs already known
	model := func(name string) *ModelSpend {
		m := by[name]
		if m == nil {
			_, ok := priceOf(p, name)
			m = &ModelSpend{Model: name, Priced: ok}
			by[name] = m
			open[name] = &usage.Tokens{}
		}
		return m
	}
	add := func(t *usage.Tokens, o usage.Tokens) {
		t.Input += o.Input
		t.Output += o.Output
		t.CacheRead += o.CacheRead
		t.CacheWrite += o.CacheWrite
	}
	for _, t := range turns {
		if month != "" && monthOf(t.At) != month {
			continue
		}
		m := model(t.Model)
		add(&m.Tokens, t.Tokens)
		add(open[t.Model], t.Tokens)
	}
	for _, e := range priced {
		if month != "" && monthOf(e.At) != month {
			continue
		}
		m := model(e.Model)
		add(&m.Tokens, e.Tokens)
		fixed[e.Model] += e.Cost
	}
	for _, m := range by {
		o := open[m.Model]
		m.Cost = fixed[m.Model]
		if pr, ok := priceOf(p, m.Model); ok {
			m.Cost += pr.Cost(o.Input, o.Output, o.CacheRead, o.CacheWrite)
		} else if o.Input+o.Output > 0 {
			sp.Unpriced = append(sp.Unpriced, m.Model)
		} else if fixed[m.Model] > 0 {
			m.Priced = true
		}
		sp.Cost += m.Cost
		sp.Tokens.Input += m.Input
		sp.Tokens.Output += m.Output
		sp.Tokens.CacheRead += m.CacheRead
		sp.Tokens.CacheWrite += m.CacheWrite
		sp.ByModel = append(sp.ByModel, *m)
	}
	sort.Slice(sp.ByModel, func(i, j int) bool {
		return sp.ByModel[i].Cost > sp.ByModel[j].Cost || (sp.ByModel[i].Cost == sp.ByModel[j].Cost && sp.ByModel[i].Model < sp.ByModel[j].Model)
	})
	sort.Strings(sp.Unpriced)
	return sp
}

func (s *Server) providerSpend(p providers.Provider, month string) ProviderSpend {
	return costOfPriced(p, month, s.providerTurns(p.ID), s.ledgerCosts(p.ID))
}

// ---- budget warnings

// budgetWarnAt is the share of a monthly budget at which the owner hears about it first.
const budgetWarnAt = 0.8

const budgetNotesFile = "provider-budget-notes.json"

// watchBudgets checks the budgets every five minutes: the consoles' turns are read from their
// transcripts, so nothing else says when they spend.
func (s *Server) watchBudgets(ctx context.Context) {
	t := time.NewTicker(5 * time.Minute)
	defer t.Stop()
	s.checkBudgets(time.Now())
	for {
		select {
		case <-ctx.Done():
			return
		case now := <-t.C:
			s.checkBudgets(now)
		}
	}
}

// checkBudgets tells the owner, once a month each, when a provider has spent 80% of its budget and
// when it has spent it all: from then on its new consoles, restarts and hidden runs are refused.
func (s *Server) checkBudgets(now time.Time) {
	month := monthOf(now)
	for _, p := range s.providers.List() {
		if p.Budget <= 0 {
			continue
		}
		sp := s.providerSpend(p, month)
		level := 0
		switch {
		case sp.Cost >= p.Budget:
			level = 100
		case sp.Cost >= p.Budget*budgetWarnAt:
			level = 80
		}
		if level == 0 || !s.budgetNoted(p.ID, month, level) {
			continue
		}
		a := Attention{Kind: "providerBudget", Title: fmt.Sprintf("%s: %d%% of its budget spent", p.Name, int(sp.Cost/p.Budget*100)),
			Body: fmt.Sprintf("$%.2f of $%.2f in %s. At the budget, its new consoles and hidden runs are refused.", sp.Cost, p.Budget, month)}
		if level == 100 {
			a.Kind, a.Title = "providerSpent", p.Name+": monthly budget spent"
			a.Body = fmt.Sprintf("$%.2f of $%.2f in %s. New consoles, restarts and hidden runs on it are refused until next month or a higher budget; running consoles go on.", sp.Cost, p.Budget, month)
		}
		a = s.attn.add(a)
		s.events.Publish(map[string]any{"type": "attention", "attention": a})
	}
}

// budgetNoted records that the owner was told of level for month, and reports whether that is
// new: a level once told, or a lower one after it, is not told again that month.
func (s *Server) budgetNoted(id, month string, level int) bool {
	s.spend.mu.Lock()
	defer s.spend.mu.Unlock()
	notes := map[string]struct {
		Month string `json:"month"`
		Level int    `json:"level"`
	}{}
	_, _ = s.st.Load(budgetNotesFile, &notes)
	if n, ok := notes[id]; ok && n.Month == month && n.Level >= level {
		return false
	}
	notes[id] = struct {
		Month string `json:"month"`
		Level int    `json:"level"`
	}{month, level}
	_ = s.st.Save(budgetNotesFile, notes)
	return true
}

// ---- the ledger of hidden runs

type ledgerEntry struct {
	At      time.Time `json:"at"`
	Model   string    `json:"model"`
	Purpose string    `json:"purpose,omitempty"`
	usage.Tokens
	// Cost is what the use cost in US dollars, when the hub priced it itself (voice: minutes,
	// characters, audio tokens); its tokens are then not priced again. 0 = priced from its tokens.
	Cost float64 `json:"cost,omitempty"`
}

// noteProviderRun adds a hidden run's tokens to the provider's ledger: those runs keep no
// transcript, so this is the only record of what they cost.
func (s *Server) noteProviderRun(id, model, purpose string, t usage.Tokens) {
	s.noteProviderCost(id, model, purpose, t, 0)
}

// noteProviderCost adds a use to the provider's ledger with its cost (0 = price its tokens).
func (s *Server) noteProviderCost(id, model, purpose string, t usage.Tokens, cost float64) {
	if cost < 0 || math.IsNaN(cost) || math.IsInf(cost, 0) {
		cost = 0
	}
	if id == "" || (cost == 0 && t.Input+t.Output+t.CacheRead+t.CacheWrite == 0) {
		return
	}
	b, _ := json.Marshal(ledgerEntry{At: time.Now().UTC(), Model: model, Purpose: purpose, Tokens: t, Cost: cost})
	dir := s.st.Path("providers", id)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return
	}
	s.spend.mu.Lock()
	f, err := os.OpenFile(filepath.Join(dir, "ledger.jsonl"), os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600)
	if err == nil {
		_, _ = f.Write(append(b, '\n'))
		_ = f.Close()
	}
	s.spend.mu.Unlock()
	if err == nil {
		s.checkBudgets(time.Now()) // a run's OnFinish, already off the request path
	}
}

func (s *Server) ledgerTurns(id string) []usage.Turn {
	return ledgerFileTurns(filepath.Join(s.st.Path("providers", id), "ledger.jsonl"))
}

// ledgerFileTurns reads a file of ledgerEntry lines: the hub's ledger of hidden runs, or the one
// NextCode's own agent keeps of its calls (<NEXTCODE_HOME>/usage.jsonl). A line it cannot read
// (cut short by a crash) is left out.
// Entries with a cost of their own are left to ledgerCosts.
func ledgerFileTurns(path string) []usage.Turn {
	var out []usage.Turn
	for _, e := range ledgerFile(path) {
		if e.Cost == 0 {
			out = append(out, usage.Turn{At: e.At, Model: e.Model, Tokens: e.Tokens})
		}
	}
	return out
}

// ledgerCosts are the entries of the provider's ledger that carry their own cost.
func (s *Server) ledgerCosts(id string) []ledgerEntry {
	var out []ledgerEntry
	for _, e := range ledgerFile(filepath.Join(s.st.Path("providers", id), "ledger.jsonl")) {
		if e.Cost > 0 {
			out = append(out, e)
		}
	}
	return out
}

func ledgerFile(path string) []ledgerEntry {
	b, err := os.ReadFile(path)
	if err != nil {
		return nil
	}
	var out []ledgerEntry
	for _, l := range bytes.Split(b, []byte("\n")) {
		var e ledgerEntry
		if json.Unmarshal(l, &e) == nil && !e.At.IsZero() {
			out = append(out, e)
		}
	}
	return out
}

// ---- API

type providerView struct {
	providers.Provider
	MonthCost float64 `json:"monthCost"`
	InUse     int     `json:"inUse"`
}

func (s *Server) providerViews() []providerView {
	month := monthOf(time.Now())
	use := map[string]int{}
	for _, in := range s.sessions.List() {
		if in.ProviderID != "" && in.Status == session.StatusRunning {
			use[in.ProviderID]++
		}
	}
	out := []providerView{}
	for _, p := range s.providers.List() {
		out = append(out, providerView{Provider: p, MonthCost: s.providerSpend(p, month).Cost, InUse: use[p.ID]})
	}
	return out
}

func (s *Server) publishProvider(id string) {
	for _, v := range s.providerViews() {
		if v.ID == id {
			s.events.Publish(map[string]any{"type": "provider", "provider": v})
			return
		}
	}
}

func (s *Server) handleProviders(w http.ResponseWriter, r *http.Request, p *principal) {
	writeJSON(w, http.StatusOK, map[string]any{"items": s.providerViews()})
}

func providerErr(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, providers.ErrNotFound):
		writeErrCode(w, http.StatusNotFound, "provider_not_found", err.Error())
	case errors.Is(err, providers.ErrInvalid):
		writeErrCode(w, http.StatusBadRequest, "bad_provider", strings.TrimPrefix(err.Error(), providers.ErrInvalid.Error()+": "))
	default:
		writeErr(w, http.StatusInternalServerError, err.Error())
	}
}

func (s *Server) handleProviderCreate(w http.ResponseWriter, r *http.Request, p *principal) {
	var in providers.Input
	if !decode(w, r, &in) {
		return
	}
	pv, err := s.providers.Add(in)
	if err != nil {
		providerErr(w, err)
		return
	}
	s.publishProvider(pv.ID)
	writeJSON(w, http.StatusCreated, pv)
}

func (s *Server) handleProviderUpdate(w http.ResponseWriter, r *http.Request, p *principal) {
	var in providers.Input
	if !decode(w, r, &in) {
		return
	}
	pv, err := s.providers.Update(r.PathValue("id"), in)
	if err != nil {
		providerErr(w, err)
		return
	}
	s.publishProvider(pv.ID)
	writeJSON(w, http.StatusOK, pv)
}

func (s *Server) handleProviderDelete(w http.ResponseWriter, r *http.Request, p *principal) {
	id := r.PathValue("id")
	for _, in := range s.sessions.List() {
		if in.ProviderID == id && in.Status == session.StatusRunning {
			writeErrCode(w, http.StatusConflict, "provider_in_use", "consoles still run on this provider: close or restart them first")
			return
		}
	}
	if err := s.providers.Delete(id); err != nil {
		providerErr(w, err)
		return
	}
	// nothing may keep naming it: the hidden runs, NextCode's own engine, the lead, the lead's
	// consoles (broadcast by the store)
	set := s.settings.View()
	patch := map[string]any{}
	if set.Runner.Provider == id {
		patch["runner"] = map[string]any{"provider": nil}
	}
	if nc, changed := set.NextCode.WithoutAccount(id); changed {
		patch["nextcode"] = nextcodeAccountsPatch(nc)
	}
	lead := map[string]any{}
	if set.Lead.Runner == id {
		lead["runner"] = nil
	}
	gone := map[string]any{}
	for ag, pid := range set.Lead.Providers {
		if pid == id {
			gone[ag] = nil
		}
	}
	if len(gone) > 0 {
		lead["providers"] = gone
	}
	if len(lead) > 0 {
		patch["lead"] = lead
	}
	if len(patch) > 0 {
		b, _ := json.Marshal(patch)
		_, _ = s.settings.Patch(b)
	}
	if r.URL.Query().Get("purge") == "1" {
		_ = os.RemoveAll(s.st.Path("providers", id))
	}
	s.events.Publish(map[string]any{"type": "providerRemoved", "id": id})
	writeJSON(w, http.StatusOK, okBody)
}

func (s *Server) handleProviderSpend(w http.ResponseWriter, r *http.Request, p *principal) {
	pv, ok := s.providers.Get(r.PathValue("id"))
	if !ok {
		writeErrCode(w, http.StatusNotFound, "provider_not_found", "provider not found")
		return
	}
	month := r.URL.Query().Get("month")
	if month == "" {
		month = monthOf(time.Now())
	} else if _, err := time.Parse("2006-01", month); err != nil {
		writeErr(w, http.StatusBadRequest, "month: YYYY-MM")
		return
	}
	writeJSON(w, http.StatusOK, s.providerSpend(pv, month))
}

// handleSessionCost is what a console on a provider has cost: every turn of its conversation.
func (s *Server) handleSessionCost(w http.ResponseWriter, r *http.Request, p *principal) {
	sess, ok := s.sessionByPath(w, r)
	if !ok {
		return
	}
	sp := sess.Spec()
	pv, ok := s.providers.Get(sp.ProviderID)
	if sp.ProviderID == "" || !ok {
		writeErrCode(w, http.StatusConflict, "not_on_provider", "this console runs on a login, not an API provider")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 10*time.Second)
	defer cancel()
	out := costOf(pv, "", nil)
	if _, kind, path, err := sess.TranscriptLocation(ctx); err == nil && path != "" {
		if turns, ok := s.spend.turnsOf(path, kind); ok {
			out = costOf(pv, "", turns)
		}
	}
	writeJSON(w, http.StatusOK, out)
}

// turnsOf reads a transcript's turns once per change of it: the tile of each console on a
// provider asks every minute, and a conversation's transcript can be tens of MB.
func (c *spendCache) turnsOf(path, kind string) ([]usage.Turn, bool) {
	st, err := os.Stat(path)
	if err != nil {
		return nil, false
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.files == nil {
		c.files = map[string]cachedTurns{}
	}
	if ct, ok := c.files[path]; ok && ct.size == st.Size() && ct.mtime.Equal(st.ModTime()) {
		return ct.turns, true
	}
	turns, err := usage.FileTurns(path, kind)
	if err != nil {
		return nil, false
	}
	c.files[path] = cachedTurns{size: st.Size(), mtime: st.ModTime(), turns: turns}
	return turns, true
}

// ---- testing a connection

// providerTest is POST /api/providers/test: a provider as typed in the form, or a saved one (id),
// with the key typed or else the saved one.
type providerTest struct {
	ID string `json:"id"`
	providers.Input
}

type testResult struct {
	OK     bool     `json:"ok"`
	Models []string `json:"models,omitempty"`
	// Checked says how: by its list of models, or by a one-token message when it has no list.
	Checked string `json:"checked,omitempty"`
	Status  int    `json:"status,omitempty"`
	Error   string `json:"error,omitempty"`
}

func (s *Server) handleProviderTest(w http.ResponseWriter, r *http.Request, p *principal) {
	var req providerTest
	if !decode(w, r, &req) {
		return
	}
	var base providers.Provider
	key := ""
	if req.ID != "" {
		pv, ok := s.providers.Get(req.ID)
		if !ok {
			writeErrCode(w, http.StatusNotFound, "provider_not_found", "provider not found")
			return
		}
		base = pv
		key, _ = s.providers.Key(req.ID)
	}
	// the draft over the saved one
	pick := func(v *string, cur string) string {
		if v != nil {
			return strings.TrimSpace(*v)
		}
		return cur
	}
	base.Kind, base.BaseURL = pick(req.Kind, base.Kind), strings.TrimRight(pick(req.BaseURL, base.BaseURL), "/")
	base.API, base.Auth, base.Model = pick(req.API, base.API), pick(req.Auth, base.Auth), pick(req.Model, base.Model)
	if req.Key != nil && strings.TrimSpace(*req.Key) != "" {
		key = strings.TrimSpace(*req.Key)
	}
	if err := providers.CheckDraft(base); err != nil {
		providerErr(w, err)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 25*time.Second)
	defer cancel()
	res := testProvider(ctx, base, key)
	if res.OK && req.ID != "" && len(res.Models) > 0 {
		if _, err := s.providers.NoteModels(req.ID, res.Models); err == nil {
			s.publishProvider(req.ID)
		}
	}
	writeJSON(w, http.StatusOK, res)
}

// testProvider asks for the list of models, and when there is none, sends one message of one
// token. Neither says the key in what it answers.
func testProvider(ctx context.Context, p providers.Provider, key string) testResult {
	client := &http.Client{Timeout: 20 * time.Second}
	headers := func(req *http.Request) {
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("User-Agent", "NextBoard")
		if p.Kind == providers.KindAnthropic {
			req.Header.Set("anthropic-version", "2023-06-01")
			if p.Auth == providers.AuthAPIKey {
				req.Header.Set("x-api-key", key)
			} else if key != "" {
				req.Header.Set("Authorization", "Bearer "+key)
			}
		} else if key != "" {
			req.Header.Set("Authorization", "Bearer "+key)
		}
	}
	do := func(method, url string, body any) (int, []byte, error) {
		var rd io.Reader
		if body != nil {
			b, _ := json.Marshal(body)
			rd = bytes.NewReader(b)
		}
		req, err := http.NewRequestWithContext(ctx, method, url, rd)
		if err != nil {
			return 0, nil, err
		}
		headers(req)
		resp, err := client.Do(req)
		if err != nil {
			return 0, nil, err
		}
		defer resp.Body.Close()
		b, _ := io.ReadAll(io.LimitReader(resp.Body, 2<<20))
		return resp.StatusCode, b, nil
	}
	clean := func(b []byte) string {
		t := strings.Join(strings.Fields(string(b)), " ")
		if key != "" {
			t = strings.ReplaceAll(t, key, "…")
		}
		if r := []rune(t); len(r) > 240 {
			t = string(r[:240]) + "…"
		}
		return t
	}
	fail := func(status int, b []byte, err error) testResult {
		switch {
		case err != nil:
			msg := err.Error()
			if key != "" {
				msg = strings.ReplaceAll(msg, key, "…")
			}
			return testResult{Error: "could not reach it: " + msg}
		case status == http.StatusUnauthorized || status == http.StatusForbidden:
			return testResult{Status: status, Error: "the key was refused: " + clean(b)}
		}
		return testResult{Status: status, Error: fmt.Sprintf("it answered %d: %s", status, clean(b))}
	}

	modelsURL := p.BaseURL + "/models"
	if p.Kind == providers.KindAnthropic {
		modelsURL = p.BaseURL + "/v1/models"
	}
	status, b, err := do(http.MethodGet, modelsURL, nil)
	if err == nil && status == http.StatusOK {
		var list struct {
			Data []struct {
				ID string `json:"id"`
			} `json:"data"`
			Models []struct {
				Name string `json:"name"`
				ID   string `json:"id"`
			} `json:"models"`
		}
		if json.Unmarshal(b, &list) == nil {
			var models []string
			for _, m := range list.Data {
				models = append(models, m.ID)
			}
			for _, m := range list.Models {
				models = append(models, cmpOrStr(m.ID, m.Name))
			}
			if len(models) > 0 {
				return testResult{OK: true, Models: models, Checked: "models"}
			}
		}
	}
	if err == nil && (status == http.StatusUnauthorized || status == http.StatusForbidden) {
		return fail(status, b, nil)
	}
	// no list: one message of one token
	switch {
	case p.Kind == providers.KindAnthropic:
		status, b, err = do(http.MethodPost, p.BaseURL+"/v1/messages", map[string]any{
			"model": p.Model, "max_tokens": 1, "messages": []any{map[string]string{"role": "user", "content": "ping"}}})
	case p.API == providers.APIResponses:
		status, b, err = do(http.MethodPost, p.BaseURL+"/responses", map[string]any{"model": p.Model, "input": "ping", "max_output_tokens": 16})
	default:
		status, b, err = do(http.MethodPost, p.BaseURL+"/chat/completions", map[string]any{
			"model": p.Model, "max_tokens": 1, "messages": []any{map[string]string{"role": "user", "content": "ping"}}})
	}
	if err != nil || status/100 != 2 {
		return fail(status, b, err)
	}
	return testResult{OK: true, Checked: "message"}
}

func cmpOrStr(a, b string) string {
	if a != "" {
		return a
	}
	return b
}

// ---- hidden runs (settings.runner.provider, lead.runner)

// providerRunner is the CLI that runs hidden runs on provider id: Claude Code on an Anthropic API,
// Codex on the Responses API. The runner has no OpenCode, so a Chat Completions provider has none.
func (s *Server) providerRunner(id string) (string, string, error) {
	p, ok := s.providers.Get(id)
	if !ok {
		return "", "", fmt.Errorf("%w: it was removed", session.ErrProviderNotFound)
	}
	for _, base := range []string{"claude", "codex"} {
		if providers.Compatible(base, p) {
			return base, p.Name, nil
		}
	}
	return "", "", fmt.Errorf("%w: hidden runs need an Anthropic-compatible API (Claude Code) or the Responses API (Codex), and %s has neither", session.ErrProviderMismatch, p.Name)
}

// providerInfos lists the providers with the agents that are on and can run on each, for the lead.
func (s *Server) providerInfos() []orch.ProviderInfo {
	off := s.settings.View().Agents.Disabled
	out := []orch.ProviderInfo{}
	for _, p := range s.providers.List() {
		pi := orch.ProviderInfo{ID: p.ID, Name: p.Name, Agents: []string{}}
		for _, a := range s.agents.All() {
			if a.Kind == agent.KindAgent && !off[a.ID] && providers.Compatible(a.CapBase(), p) {
				pi.Agents = append(pi.Agents, a.ID)
			}
		}
		out = append(out, pi)
	}
	return out
}

// withRunnerProvider runs a hidden job through the API provider of settings.runner.provider when
// that provider can run the job's CLI, and notes what it used in the provider's ledger. A spent
// budget refuses the job: it never moves to the subscription by itself. A provider that cannot
// run that CLI leaves the job on the login.
//
// req.Provider overrides the setting: jobs.ProviderLogin keeps the login, an id uses that provider,
// and then a provider that cannot run the CLI is an error instead of the login.
func (s *Server) withRunnerProvider(req *jobs.RunnerRequest) error {
	id, named := req.Provider, req.Provider != ""
	switch id {
	case jobs.ProviderLogin:
		return nil
	case "":
		id = s.settings.View().Runner.Provider
	}
	if id == "" {
		return nil
	}
	a, ok := s.agents.Get(req.Agent)
	if !ok {
		if named {
			return fmt.Errorf("%w: %s is not an agent", session.ErrProviderMismatch, req.Agent)
		}
		return nil
	}
	pl, err := providerHub{s}.Launch(id, a)
	switch {
	case errors.Is(err, session.ErrProviderBudget):
		return err
	case err != nil && named:
		return err
	case err != nil:
		return nil
	}
	// a model the provider lists is its own; the CLI's aliases map to its models; any other
	// name is the login's, which the provider would not know
	pv, _ := s.providers.Get(id)
	own := req.Model != "" && (req.Model == pv.Model || req.Model == pv.FastModel || slices.Contains(pv.Models, req.Model))
	model, envModel := "", ""
	switch a.CapBase() {
	case "claude":
		if m := req.Model; m == "haiku" || m == "sonnet" || m == "opus" {
			model = m
		}
		if own {
			envModel = req.Model
		}
	case "codex":
		model = pl.Model
		if own {
			model = req.Model
		}
	}
	req.Model = model
	env := []string{}
	if a.ProfileEnv != "" && pl.ConfigDir != "" {
		env = append(env, a.ProfileEnv+"="+pl.ConfigDir)
	}
	req.Env = append(env, agent.ProviderEnv(a, pl, agent.ProviderModel(a, pl, cmpOrStr(envModel, model)))...)
	req.Extra = append(req.Extra, agent.ProviderRunnerArgs(a, pl)...)
	purpose, done, fallback := req.Purpose, req.OnFinish, cmpOrStr(cmpOrStr(envModel, model), pl.Model)
	req.OnFinish = func(j jobs.Job) {
		if u := j.Usage; u != nil {
			s.noteProviderRun(id, cmpOrStr(u.Model, fallback), purpose, usage.Tokens{Input: u.Input, Output: u.Output, CacheRead: u.CacheRead, CacheWrite: u.CacheWrite})
		}
		if done != nil {
			done(j)
		}
	}
	return nil
}
