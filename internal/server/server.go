// Package server is the hub's HTTPS front end: REST API, WebSockets and the
// embedded SPA.
package server

import (
	"bufio"
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"strings"
	"sync"
	"time"

	"github.com/azamrizki/nextboard/internal/agent"
	"github.com/azamrizki/nextboard/internal/agentstate"
	"github.com/azamrizki/nextboard/internal/auth"
	"github.com/azamrizki/nextboard/internal/board"
	"github.com/azamrizki/nextboard/internal/config"
	"github.com/azamrizki/nextboard/internal/connlog"
	"github.com/azamrizki/nextboard/internal/dbx"
	"github.com/azamrizki/nextboard/internal/delivery"
	"github.com/azamrizki/nextboard/internal/gui"
	"github.com/azamrizki/nextboard/internal/hostres"
	"github.com/azamrizki/nextboard/internal/idelink"
	"github.com/azamrizki/nextboard/internal/instance"
	"github.com/azamrizki/nextboard/internal/jobs"
	"github.com/azamrizki/nextboard/internal/machine"
	"github.com/azamrizki/nextboard/internal/mcpaccess"
	"github.com/azamrizki/nextboard/internal/mcpreg"
	"github.com/azamrizki/nextboard/internal/nextcode/kit"
	"github.com/azamrizki/nextboard/internal/orch"
	"github.com/azamrizki/nextboard/internal/preview"
	"github.com/azamrizki/nextboard/internal/profiles"
	"github.com/azamrizki/nextboard/internal/project"
	"github.com/azamrizki/nextboard/internal/providers"
	"github.com/azamrizki/nextboard/internal/review"
	"github.com/azamrizki/nextboard/internal/secret"
	"github.com/azamrizki/nextboard/internal/session"
	"github.com/azamrizki/nextboard/internal/settings"
	"github.com/azamrizki/nextboard/internal/store"
	"github.com/azamrizki/nextboard/internal/studio"
	"github.com/azamrizki/nextboard/internal/uptime"
	"github.com/azamrizki/nextboard/internal/vault"
	"github.com/azamrizki/nextboard/internal/version"
	voicelocal "github.com/azamrizki/nextboard/internal/voice/local"
)

// Options configure Run (command-line overrides of config.json).
type Options struct {
	DataDir string
	// Instance is the instance the CLI resolved for DataDir (instance.Resolve); "" keeps the
	// one config.json records, else instance.LegacyName. It must agree with config.json.
	Instance string
	Listen   string
	// StatusListen serves public status pages and nothing else; "" means no such address.
	StatusListen string
	// Dev accepts WebSocket Origin http://localhost:5173 (Vite dev server).
	Dev bool
	// DevWebPort is the Vite port accepted in Dev mode (default 5173).
	DevWebPort int
	// PrintSetup prints a fresh setup link to stdout when setup is needed.
	PrintSetup bool
	// DebugListen serves the Go profiles of the hub on this loopback address; "" means none.
	DebugListen string
}

// Server wires every component together.
type Server struct {
	attachRoot string // a server's paste folders; tests set a scratch one before connecting
	st         *store.Store
	// dataLock is the data folder's hub.lock, held from New until shutdown: one hub per folder.
	dataLock  *instance.Lock
	cfgMu     sync.Mutex
	cfg       *config.Config
	auth      *auth.Store
	machines  *machine.Registry
	sessions  *session.Manager
	uptime    *uptime.Service
	credVault *vault.Service
	// credReqs: commands agents asked to run with a credential (credrun.go)
	credReqs *credRequests
	passkeys *passkeyRelay
	// tests: how long a page waits for the owner
	passkeyWaitOverride time.Duration
	projects            *project.Store
	boards              *board.Manager
	agents              *agent.Store
	settings            *settings.Store
	extensions          *studio.Extensions
	ide                 *idelink.Hub
	profiles            *profiles.Store
	mcp                 *mcpreg.Store
	// mcpAccess: who may control NextBoard over /mcp (docs/API-mcp-access.md), with the state of
	// each connection's tools and the last calls (mcpaccess_tools.go)
	mcpAccess      *mcpaccess.Store
	accessSessions sync.Map // connection id → *voiceSession
	accessLog      accessCallLog
	// ncKit is NextCode's skills and memory (docs/API-agents.md §30, Clean NextCode).
	ncKit *kit.Kit
	// subTokens are the tokens of NextCode's sub-agents at work: token → their console's id
	// (nextcode_agents.go). A sub-agent reaches the hub's tools with one, with no sub-agents.
	subTokens sync.Map
	providers *providers.Store
	// dbs is the database browser (h_db.go, docs/API-db.md); dbReqs the agents' writes waiting
	// for the owner's approval
	dbs       *dbx.Service
	dbReqs    *dbRequests
	spend     spendCache
	jobs      *jobs.Manager
	hubUpdate hubUpdater
	deliver   *delivery.Engine
	orch      *orch.Service
	attn      *attentionRing
	events    *Broker
	conns     *connRegistry
	dev       bool
	devWeb    int // Vite port accepted in dev mode

	listen       string
	statusListen string

	// ident: this hub's instance and hubId; siblings: the other instances' ports (instance_hub.go)
	ident    instanceIdent
	siblings siblingPorts
	// insts: the info panel's view of the instances and New instance… (h_instances.go)
	insts instancesState

	limiter  *auth.RateLimiter
	mirror   inputMirror
	connLog  *connlog.Log
	stopBeat chan struct{}
	// remoteJobs: token of a running job → the server it may read (§21).
	remoteJobs sync.Map
	bg         bgCommands // background commands of consoles on servers (remotebg.go)
	mux        *http.ServeMux
	spa        http.Handler

	// running remembers each session's last running state, so project
	// events fire only when sessionCount/runningCount change.
	runMu   sync.Mutex
	running map[string]bool

	// hookLn is the loopback HTTP fallback of the hook channel on This PC.
	hookLn  net.Listener
	hookURL string

	// host reads This PC (host.go); hostAlerts says whether it was told it runs hot.
	host       *hostres.Sampler
	hostAlerts hostAlertState

	// gitPrev is the Phase 7 git service and preview proxy (gitpreview.go).
	gitPrev *gitPreview
	review  *review.Manager
	// studio holds the Phase 7 studios and usage (studio.go).
	studio *studioHub
	// voice is the voice assistant's open sessions (voice_core.go, docs/API-voice.md).
	voice voiceState
	// voiceLocal installs and runs Piper and whisper.cpp (h_voice_local.go).
	voiceLocal *voicelocal.Manager
	// voiceAuto installs those the assistant's settings use, once the hub runs (Run).
	voiceAuto voiceAutoState
	// gui runs desktop apps of This PC for board tiles (h_gui.go).
	gui *gui.Manager
	// art makes project covers and icons (h_art.go).
	art *artState
	// roots are the projects' root folders, where root consoles work (roots.go).
	roots *rootDirs
	// chats is the index of agent conversations per project (chats.go); nil when it could not open.
	chats *chatHub
}

// New loads all state from the data directory.
func New(opts Options) (_ *Server, err error) {
	st, err := store.Open(opts.DataDir)
	if err != nil {
		return nil, err
	}
	lock, err := instance.AcquireLock(st.Dir)
	if errors.Is(err, instance.ErrLockUnsupported) {
		log.Printf("warning: %v; nothing keeps a second hub off this data folder", err)
		err = nil
	}
	if err != nil {
		return nil, err
	}
	defer func() {
		if err != nil {
			lock.Release()
		}
	}()
	if _, err := instance.EnsureIdentity(st.Dir, opts.Instance); err != nil {
		return nil, err
	}
	cfg, err := config.Load(st)
	if err != nil {
		return nil, err
	}
	if opts.StatusListen != "" {
		cfg.StatusListen = opts.StatusListen
	}
	if opts.Listen != "" {
		cfg.Listen = opts.Listen
	}
	box, err := secret.Open(st.Path("secret.key"))
	if err != nil {
		return nil, err
	}
	as, err := auth.Open(st)
	if err != nil {
		return nil, err
	}
	reg, err := machine.OpenRegistry(st, box)
	if err != nil {
		return nil, err
	}
	sets, err := settings.Open(st)
	if err != nil {
		return nil, err
	}
	mcpServers, err := mcpreg.Open(st, box)
	if err != nil {
		return nil, err
	}
	access, err := mcpaccess.Open(st)
	if err != nil {
		return nil, err
	}
	profs, err := profiles.Open(st)
	if err != nil {
		return nil, err
	}
	provs, err := providers.Open(st, box)
	if err != nil {
		return nil, err
	}
	dbStore, err := dbx.Open(st, box)
	if err != nil {
		return nil, err
	}
	connLog, err := connlog.Open(st.Path("logs"))
	if err != nil {
		log.Printf("connection log not available: %v", err)
	}
	projects, err := project.Open(st)
	if err != nil {
		return nil, err
	}
	mgr := session.NewManager(st, reg)
	mgr.Settings, mgr.Profiles = sets.View, profs
	// NextCode's own engine runs as this program (`nextboard nextcode-agent`)
	if self, err := os.Executable(); err == nil {
		mgr.SelfPath = self
	} else {
		log.Printf("NextCode's own engine cannot start: %v", err)
	}
	mgr.Frozen = projects.IsArchived // an archived project's consoles stay as they are
	if err := mgr.Load(); err != nil {
		return nil, err
	}
	s := &Server{
		st: st, dataLock: lock, cfg: cfg, auth: as, machines: reg, sessions: mgr, connLog: connLog,
		projects: projects, boards: board.NewManager(st),
		mcp: mcpServers, mcpAccess: access, ncKit: kit.New(st.Path("nextcode")), providers: provs, dbs: dbx.NewService(dbStore), dbReqs: newDBRequests(), agents: mgr.Agents, settings: sets, extensions: studio.NewExtensions(st.Path("extensions")), profiles: profs, jobs: jobs.NewManager(st, reg.Host), attn: newAttentionRing(),
		events: NewBroker(), conns: newConnRegistry(), dev: opts.Dev, devWeb: cmp.Or(opts.DevWebPort, 5173),
		listen:       cfg.Listen,
		statusListen: cfg.StatusListen,
		limiter:      auth.NewRateLimiter(5, 10*time.Minute),
		running:      map[string]bool{},
		art:          newArtState(),
	}
	s.passkeys = newPasskeyRelay(s.st.Path("gui", "passkey.json"))
	s.setupInstance()
	if err := s.startHookListener(); err != nil {
		log.Printf("local hook listener failed: %v", err)
	}
	s.wire()
	s.setupOrchestration()
	s.setupGitPreview()
	s.setupHubSkills()
	// review is keyed <project>~<part> for every part (v0.9.0-beta.2): the first part's data
	// moves from review/<project> before review starts
	if n := migrateReviewKeys(s.st.Path("review"), s.projects.ListAll()); n > 0 {
		log.Printf("review: moved %d first parts to their part keys", n)
	}
	s.setupReview()
	s.setupStudio()
	s.setupGUI()
	s.voiceLocal = s.newVoiceLocal(voicelocal.Config{})
	s.setupAttachments()
	s.setupChats()
	s.roots.Prune()
	s.setupVault()
	s.passkeysAtStart()
	s.setupHost(opts.DataDir)
	if err := s.setupUptime(); err != nil {
		return nil, err
	}
	s.dbs.Machine = s.machines.Host
	if err := s.migrate(); err != nil {
		return nil, fmt.Errorf("migrating projects: %w", err)
	}
	s.routes()
	s.spa = spaHandler()
	if err := s.ensureAgentHomes(); err != nil {
		return nil, err
	}
	return s, nil
}

// wire connects component callbacks to the event broker.
func (s *Server) wire() {
	s.sessions.HubName = s.hubName
	s.sessions.OnContextLost = func(id string) {
		if s.orch != nil {
			s.orch.MemoryContextLost(id)
		}
	}
	s.sessions.OnChange = func(in session.Info) {
		s.events.Publish(map[string]any{"type": "session", "session": in})
		s.trackSession(in)
		if s.orch != nil {
			s.orch.SessionChanged(in)
		}
	}
	s.sessions.OnRemove = func(sp session.Spec) {
		_ = os.Remove(s.st.Path("agents", "prompts", sp.ID+".md"))
		s.events.Publish(map[string]any{"type": "removed", "id": sp.ID})
		if s.deliver != nil {
			s.deliver.SessionRemoved(sp.ID)
			s.orch.SessionRemoved(sp.ID)
		}
		s.untrackSession(sp.ID)
		if sp.WorkspaceID != "" {
			_ = s.boards.RemoveTerminal(sp.WorkspaceID, sp.ID)
		}
		s.emitProject(sp.ProjectID)
	}
	s.boards.SessionWorkspace = s.sessions.WorkspaceOf
	s.boards.Names = func(wid string) (string, string) {
		ws, p, _ := s.projects.Workspace(wid)
		return p.Name, ws.Name
	}
	s.boards.ProjectOf = func(wid string) string {
		_, p, _ := s.projects.Workspace(wid)
		return p.ID
	}
	s.boards.OnOps = func(wid string, rev int64, clientID string, ops []board.Op) {
		s.events.Publish(map[string]any{"type": "boardOps", "workspaceId": wid, "rev": rev, "clientId": clientID, "ops": ops})
	}
	s.machines.SessionCount = s.sessions.CountByMachine
	s.machines.PresetCommands = s.detectCommands
	s.machines.HookHandler = s.sessions.HookHandler()
	s.machines.WantForward = func() bool { return s.settings.View().Agents.HookChannel != "tty" }
	s.sessions.HookURL = s.hookURLFor
	s.machines.Log = s.connLog.Write
	s.sessions.OnChannelLost = func(sp session.Spec) {
		name := ""
		if h, ok := s.machines.Host(sp.MachineID); ok {
			name = h.Info().Name
		}
		s.connLog.Write(connlog.Event{Kind: connlog.ChannelLost, MachineID: sp.MachineID, Machine: name, SessionID: sp.ID})
	}
	// a console works without them, only its agent may sign its commits
	if dir := s.st.Path("agents", "git-hooks"); agent.WriteCommitHooks(dir) != nil {
		log.Printf("cannot write the agent commit hooks in %s", dir)
	} else {
		s.sessions.CommitHooks = dir
	}
	s.sessions.RemoteWorkDir, s.sessions.LaunchContext = s.remoteWorkDir, s.launchContext
	s.sessions.PartReadOnly = s.partReadOnly
	s.roots = newRootDirs(s)
	s.sessions.RootDir = s.roots.Sync
	s.sessions.Providers = providerHub{s}
	s.ide = idelink.New(idelink.Options{
		WorkspaceOf: func(id string) string { w, _ := s.sessions.WorkspaceOf(id); return w },
		NameOf:      s.ideConsoleName,
		Version:     version.Version,
	})
	s.sessions.IDELink = s.ideEnv
	if prev := s.sessions.OnRemove; prev != nil {
		s.sessions.OnRemove = func(sp session.Spec) {
			prev(sp)
			s.ide.Release(sp.ID)
		}
	}
	s.sessions.OnAttention = func(in session.Info, ev agentstate.Event) {
		s.onAttention(in, ev)
		s.orchAttention(in, ev)
	}
	s.jobs.Publish = s.events.Publish
	s.settings.OnChange = func(v settings.Settings) {
		s.events.Publish(map[string]any{"type": "settings", "settings": v})
		s.machines.RefreshForwards()
		s.voiceAutoInstall(v.Voice)
	}
	s.machines.OnChange = func(in machine.Info) {
		s.events.Publish(map[string]any{"type": "machine", "machine": in})
	}
	s.machines.OnRemoved = func(id string) {
		s.events.Publish(map[string]any{"type": "machineRemoved", "id": id})
	}
	s.machines.OnConnect = s.sessions.MachineConnected
	s.auth.OnDevice = func(d auth.Device, removed bool) {
		if removed {
			s.conns.kill(d.ID)
			s.events.Publish(map[string]any{"type": "deviceRemoved", "id": d.ID})
			return
		}
		s.events.Publish(map[string]any{"type": "device", "device": s.deviceView(d)})
	}
	s.conns.cookieAlive = s.auth.CookieAlive
	s.conns.onChange = func(deviceID string) {
		if d, ok := s.auth.Device(deviceID); ok {
			s.events.Publish(map[string]any{"type": "device", "device": s.deviceView(d)})
		}
	}
}

func (s *Server) hubName() string {
	s.cfgMu.Lock()
	defer s.cfgMu.Unlock()
	return s.cfg.HubName
}

func (s *Server) urls() []string {
	s.cfgMu.Lock()
	extra := append([]string{}, s.cfg.ExtraURLs...)
	s.cfgMu.Unlock()
	return HubURLs(s.listen, extra)
}

// urlsFor lists the addresses to give a client on request r: the origin of
// a client that came through the HTTPS reverse proxy first, then the rest
// of AdvertisedURLs.
func (s *Server) urlsFor(r *http.Request) []string {
	urls := AdvertisedURLs(s.urls())
	if preview.SchemeOf(r) != "https" {
		return urls
	}
	out := []string{"https://" + r.Host}
	for _, u := range urls {
		if strings.HasPrefix(u, "https://") && u != out[0] {
			out = append(out, u)
		}
	}
	return out
}

// Run serves until ctx is cancelled, then shuts down gracefully.
func (s *Server) Run(ctx context.Context, opts Options) error {
	stopDebug, err := s.serveDebug(opts.DebugListen)
	if err != nil {
		return err
	}
	defer stopDebug()
	ln, err := net.Listen("tcp", s.listen)
	if err != nil {
		return err
	}
	srv := &http.Server{
		Handler:           s,
		ReadHeaderTimeout: 10 * time.Second,
		IdleTimeout:       120 * time.Second,
	}
	s.noteHubStart()
	_ = os.RemoveAll(s.st.Path(uploadDir)) // what a hub that stopped mid-upload left
	s.machines.Start()
	s.sessions.Start()
	if s.settings.View().Agents.LazyStart {
		s.wakeLastProject()
	}
	s.startOrchestration()
	s.startStudio()
	s.uptime.Start()
	s.dbs.Start()
	s.voiceAuto.on.Store(true)
	s.voiceAutoInstall(s.settings.View().Voice)

	errCh := make(chan error, 1)
	go func() { errCh <- srv.Serve(ln) }()
	stopStatus := s.serveStatusOnly()
	defer stopStatus()
	go s.watchBudgets(ctx)
	go s.returnMemory(ctx)
	go s.runHost(ctx)

	b := version.Info()
	log.Printf("NextBoard %s (%s, commit %s, built %s) running at http://%s", b.Version, b.Channel, b.Commit, orUnknown(b.BuiltAt), s.listen)
	if !isLoopbackListen(s.listen) {
		log.Printf("WARNING: the hub serves unencrypted HTTP on %s. Passwords, tokens and terminal contents can be intercepted on this network. To deploy: listen on 127.0.0.1 and set up HTTPS in nginx (deploy/nginx.conf.example).", s.listen)
	}
	for _, u := range s.urls() {
		log.Printf("  %s", u)
	}
	s.announceSetup(opts.PrintSetup)

	select {
	case <-ctx.Done():
	case err := <-errCh:
		if !errors.Is(err, http.ErrServerClosed) {
			s.shutdown()
			return err
		}
	}
	log.Printf("shutting down the hub…")
	sctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_ = srv.Shutdown(sctx)
	s.shutdown()
	return nil
}

func (s *Server) shutdown() {
	s.uptime.Close()
	s.dbs.Close()
	s.stopOrchestration()
	s.closeGitPreview()
	s.closeStudio()
	s.gui.Close()
	s.voiceLocal.Close()
	s.jobs.Close()
	if s.hookLn != nil {
		s.hookLn.Close()
	}
	s.sessions.Shutdown()
	s.review.Close()
	s.ide.Close()
	s.boards.Close()
	s.machines.Close()
	s.auth.Flush()
	s.noteHubStop()
	s.dataLock.Release()
}

// hubMarker exists while the hub runs and is touched every minute. Finding one
// at start means the last run never stopped, and when it was last alive.
func (s *Server) hubMarker() string { return s.st.Path("logs", "hub.running") }

func (s *Server) noteHubStart() {
	marker := s.hubMarker()
	if fi, err := os.Stat(marker); err == nil {
		seen := fi.ModTime().UTC()
		s.connLog.Write(connlog.Event{Kind: connlog.HubUnclean, LastSeen: &seen})
	}
	_ = os.WriteFile(marker, nil, 0o600)
	s.connLog.Write(connlog.Event{Kind: connlog.HubStart, Version: version.Version, PID: os.Getpid()})
	s.stopBeat = make(chan struct{})
	go func(stop <-chan struct{}) {
		t := time.NewTicker(time.Minute)
		defer t.Stop()
		for {
			select {
			case <-stop:
				return
			case now := <-t.C:
				_ = os.Chtimes(marker, now, now)
			}
		}
	}(s.stopBeat)
}

func (s *Server) noteHubStop() {
	if s.stopBeat == nil {
		return
	}
	close(s.stopBeat)
	s.stopBeat = nil
	s.connLog.Write(connlog.Event{Kind: connlog.HubStop})
	_ = os.Remove(s.hubMarker())
}

// announceSetup prints (TTY) or logs how to complete first-time setup.
// Setup codes are never written to the log.
func (s *Server) announceSetup(print bool) {
	if !s.auth.NeedsSetup() {
		return
	}
	if print {
		code, _, err := s.auth.NewSetupCode()
		if err == nil {
			fmt.Fprintf(os.Stdout, "\nThe hub is not set up yet. Open this setup link (single use, valid for 30 minutes):\n  %s/setup?code=%s\n\n",
				PrimaryURL(s.listen, nil), code)
			return
		}
	}
	cmd := "nextboard setup-link"
	if n := s.instanceName(); n != "" {
		cmd += " --instance " + n
	}
	log.Printf("hub not set up yet: run `%s` to make a setup link", cmd)
}

// ServeHTTP applies global headers, CSRF and body limits.
func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if strings.HasPrefix(r.URL.Path, publicStatusPrefix) {
		s.handlePublicStatus(w, r)
		return
	}
	h := w.Header()
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("X-Frame-Options", "DENY")
	h.Set("Referrer-Policy", "no-referrer")
	if s.serveMCPAccess(w, r) {
		return
	}
	if !strings.HasPrefix(r.URL.Path, "/api/") {
		if r.URL.Path == guiViewerPath {
			h.Set("X-Frame-Options", "SAMEORIGIN")
			h.Set("Content-Security-Policy", guiViewerCSP)
			h.Set("Cache-Control", "no-cache")
		} else {
			h.Set("Content-Security-Policy", s.spaCSP(preview.SchemeOf(r), r.Host))
		}
		if r.URL.Path == "/manifest.json" {
			s.handleManifest(w, r) // named after the instance (h_instances.go)
			return
		}
		s.spa.ServeHTTP(w, r)
		return
	}
	h.Set("Cache-Control", "no-store")
	switch r.Method {
	case http.MethodGet, http.MethodHead, http.MethodOptions:
	default:
		if r.Header.Get("X-NextBoard") != "1" {
			writeErr(w, http.StatusForbidden, "header X-NextBoard: 1 is required")
			return
		}
		r.Body = http.MaxBytesReader(w, r.Body, bodyLimit(r.URL.Path))
	}
	start := time.Now()
	rec := &statusRecorder{ResponseWriter: w, status: 200}
	s.mux.ServeHTTP(rec, r)
	// Path only: queries may carry access tokens.
	if rec.status >= 400 && rec.status != http.StatusUnauthorized {
		log.Printf("%s %s %d %s", r.Method, r.URL.Path, rec.status, time.Since(start).Round(time.Millisecond))
	}
}

// startHookListener opens the loopback HTTP fallback for hooks on This PC
// (docs/API-agents.md §4.5): 127.0.0.1 only, POST /nb/hook, token checked.
func (s *Server) startHookListener() error {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return err
	}
	s.hookLn = ln
	s.hookURL = "http://" + ln.Addr().String() + "/nb/hook"
	mux := http.NewServeMux()
	mux.Handle("/nb/hook", s.sessions.HookHandler())
	mux.HandleFunc("/nb/mcp/{sid}", s.handleRemoteMCP)
	mux.HandleFunc("/nb/mcp-job", s.handleRemoteJobMCP)
	mux.HandleFunc("/nb/passkey", s.handlePasskeyAsk)
	mux.HandleFunc("/nb/passkey/hello", s.handlePasskeyHello)
	srv := &http.Server{Handler: mux, ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 10 * time.Second}
	go func() { _ = srv.Serve(ln) }()
	return nil
}

// hookURLFor is NB_HOOK_URL for consoles started on a machine now.
// ensureAgentHomes gives every built-in agent with a config folder its state
// folder in the NextBoard data folder and makes it the default once, so the
// agents share one login and memory and the user's own CLI setup stays apart.
// A default the user turned off later stays off. NextCode gets its own, apart from Claude
// Code's: its own login and memory (docs/API-agents.md §30). NextCode's own engine has no login,
// so no home.
func (s *Server) ensureAgentHomes() error {
	for _, a := range s.agents.All() {
		if a.Kind != agent.KindAgent || a.Source != agent.SourceBuiltin || !a.TakesProfiles() {
			continue
		}
		name := "NextBoard"
		if a.Engine != "" {
			name = a.Name // "NextCode": its own account, not Claude Code's
		}
		pf, created, err := s.profiles.EnsureHomeNamed(machine.LocalID, a.ID, name)
		if err != nil {
			return err
		}
		if !created || s.settings.View().Agents.Profiles[machine.LocalID][a.ID] != "" {
			continue
		}
		patch, _ := json.Marshal(map[string]any{"agents": map[string]any{"profiles": map[string]any{machine.LocalID: map[string]string{a.ID: pf.ID}}}})
		if _, err := s.settings.Patch(patch); err != nil {
			return err
		}
	}
	for _, pf := range s.profiles.List(machine.LocalID) {
		s.noLSPOffer(pf)
	}
	return nil
}

// noLSPOffer keeps the CLI's plugin offer out of a Claude Code folder the hub made.
func (s *Server) noLSPOffer(pf profiles.Profile) {
	if !pf.CreatedByHub || pf.MachineID != machine.LocalID {
		return
	}
	if a, ok := s.agents.Get(pf.Agent); !ok || a.CapBase() != "claude" {
		return
	}
	if err := profiles.NoLSPOffer(pf.Dir); err != nil {
		log.Printf("agent LSP plugin offer: %v", err)
	}
}

// defaultProfileEnv is the env of the default profile of an agent on This PC.
func (s *Server) defaultProfileEnv(agentID string) []string {
	id := s.settings.View().Agents.Profiles[machine.LocalID][agentID]
	pf, ok := s.profiles.Get(id)
	a, aok := s.agents.Get(agentID)
	if !ok || !aok || pf.MachineID != machine.LocalID || a.ProfileEnv == "" {
		return nil
	}
	return []string{a.ProfileEnv + "=" + pf.Dir}
}

func (s *Server) hookURLFor(machineID string) string {
	if machineID == machine.LocalID {
		return s.hookURL
	}
	if m, ok := s.machines.SSH(machineID); ok {
		return m.HookURL()
	}
	return ""
}

// detectCommands lists what the probe looks for: every agent's detect
// command plus path overrides from settings.
func (s *Server) detectCommands() []string {
	var over []string
	for _, per := range s.settings.View().Agents.Paths {
		for _, p := range per {
			over = append(over, p)
		}
	}
	return agent.DetectCommands(s.agents.All(), over)
}

// bodyLimit is 64 KB except for the few routes that carry content.
func bodyLimit(p string) int64 {
	switch {
	case strings.HasPrefix(p, "/api/workspaces/") && strings.HasSuffix(p, "/board/ops"):
		return 2 << 20
	case p == "/api/assets", strings.HasSuffix(p, "/attach") && (strings.HasPrefix(p, "/api/sessions/") || strings.HasPrefix(p, "/api/projects/")):
		return 20 << 20
	case strings.HasPrefix(p, "/api/machines/") && strings.HasSuffix(p, "/fs/write"):
		return 28 << 20 // 20 MB as base64, as JSON
	case strings.HasSuffix(p, "/deliveries"), strings.HasSuffix(p, "/memory"), strings.HasSuffix(p, "/memory/accept"),
		strings.HasPrefix(p, "/api/memory/docs/"), strings.HasSuffix(p, "/memory/init/apply"):
		return 512 << 10 // 32 000 / 64 KB of multi-byte text as JSON
	case strings.HasPrefix(p, "/api/machines/") && (strings.HasSuffix(p, "/skills") || strings.HasSuffix(p, "/skills/item") || strings.HasSuffix(p, "/skills/lint")):
		return 2 << 20 // skill content ≤ 512 KB as JSON
	case p == "/api/vault/batch":
		return 16 << 20 // an import, in chunks of at most this
	case strings.HasPrefix(p, "/api/dbs/") || strings.HasSuffix(p, "/db-queries") || strings.HasSuffix(p, "/dbs"):
		return 1 << 20 // SQL of up to 256 KB, an uploaded SSH key, as JSON
	case p == "/api/voice/stt":
		return 4<<20 + 64<<10 // up to 60 s of 16 kHz mono WAV, as a form
	case p == "/api/net/upload":
		return netUpMax // the speed test's upload, thrown away as it comes
	case strings.HasPrefix(p, "/api/vault/items/"):
		return 128 << 10 // one item, at most 64 KB as base64
	case strings.HasPrefix(p, "/api/projects/") && (strings.HasSuffix(p, "/eslint") || strings.HasSuffix(p, "/git/blame")):
		return 8 << 20 // an editor's unsaved text, up to the 1 MB it can edit, as JSON
	}
	return 64 << 10
}

type statusRecorder struct {
	http.ResponseWriter
	status int
}

func (r *statusRecorder) WriteHeader(code int) {
	r.status = code
	r.ResponseWriter.WriteHeader(code)
}

// Hijack/Flush pass through for WebSockets.
func (r *statusRecorder) Unwrap() http.ResponseWriter { return r.ResponseWriter }

func (r *statusRecorder) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	hj, ok := r.ResponseWriter.(http.Hijacker)
	if !ok {
		return nil, nil, errors.New("hijack not supported")
	}
	return hj.Hijack()
}
