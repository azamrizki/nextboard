// Package mcpaccess keeps who may control NextBoard over its MCP endpoint (/mcp,
// docs/API-mcp-access.md): connections made from a key or from an OAuth 2.1 sign-in, the
// clients that registered, and the hub's OAuth authorization server. Secrets are kept as
// hashes only, access tokens too, so a hub restart keeps clients signed in; codes and pending
// sign-ins (minutes long) live in memory.
package mcpaccess

import (
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"slices"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/azamrizki/nextboard/internal/store"
)

const (
	storeName = "mcp-access.json"

	KindKey   = "key"
	KindOAuth = "oauth"

	GroupAgents   = "agents"
	GroupLead     = "lead"
	GroupGit      = "git"
	GroupCommands = "commands"

	ConfirmRisky   = "risky"
	ConfirmChanges = "changes"
	ConfirmAll     = "all"

	maxConnections = 100
	maxProjects    = 200
	maxName        = 80
	// a revoked connection stays listed this long
	revokedKept = 30 * 24 * time.Hour
	// lastUsed is written to disk at most this often per connection
	touchSaveEvery = time.Minute
)

// Groups are what a connection may do besides reading, in their order.
var Groups = []string{GroupAgents, GroupLead, GroupGit, GroupCommands}

var (
	ErrNotFound = errors.New("MCP connection not found")
	ErrTooMany  = errors.New("there are already too many MCP connections (at most 100)")
	// ErrUnauthorized: no such key or token, or it was revoked or expired.
	ErrUnauthorized = errors.New("invalid or expired token")
	// ErrWrongResource: an OAuth token issued for another resource (RFC 8707).
	ErrWrongResource = errors.New("the token was issued for another resource")
)

// BadError is an invalid request: the message says what to fix.
type BadError struct{ Msg string }

func (e *BadError) Error() string { return e.Msg }

func bad(format string, a ...any) error { return &BadError{Msg: fmt.Sprintf(format, a...)} }

// Access is what a connection may do.
type Access struct {
	Name     string   `json:"name"`
	Groups   []string `json:"groups"`
	Projects []string `json:"projects"`
	Confirm  string   `json:"confirm"`
}

// ClientRef names the OAuth client of a connection.
type ClientRef struct {
	ID   string `json:"id"`
	Name string `json:"name"`
	Host string `json:"host,omitempty"`
}

// Connection is one client's access, as the API shows it.
type Connection struct {
	ID           string     `json:"id"`
	Kind         string     `json:"kind"`
	Name         string     `json:"name"`
	Hint         string     `json:"hint,omitempty"`
	Client       *ClientRef `json:"client,omitempty"`
	RedirectHost string     `json:"redirectHost,omitempty"`
	Groups       []string   `json:"groups"`
	Projects     []string   `json:"projects"`
	Confirm      string     `json:"confirm"`
	CreatedAt    time.Time  `json:"createdAt"`
	LastUsedAt   *time.Time `json:"lastUsedAt"`
	LastIP       string     `json:"lastIp,omitempty"`
	RevokedAt    *time.Time `json:"revokedAt"`
}

// Has says whether the connection may use a group ("" = reading, always).
func (c Connection) Has(group string) bool {
	return group == "" || slices.Contains(c.Groups, group)
}

// Sees says whether the connection may see a project.
func (c Connection) Sees(projectID string) bool {
	return len(c.Projects) == 0 || slices.Contains(c.Projects, projectID)
}

// conn is a connection as stored.
type conn struct {
	ID           string     `json:"id"`
	Kind         string     `json:"kind"`
	Name         string     `json:"name"`
	Hint         string     `json:"hint,omitempty"`
	KeyHash      string     `json:"keyHash,omitempty"`
	ClientID     string     `json:"clientId,omitempty"`
	ClientName   string     `json:"clientName,omitempty"`
	ClientHost   string     `json:"clientHost,omitempty"`
	RedirectHost string     `json:"redirectHost,omitempty"`
	Resource     string     `json:"resource,omitempty"`
	Groups       []string   `json:"groups"`
	Projects     []string   `json:"projects"`
	Confirm      string     `json:"confirm"`
	CreatedAt    time.Time  `json:"createdAt"`
	LastUsedAt   *time.Time `json:"lastUsedAt,omitempty"`
	LastIP       string     `json:"lastIp,omitempty"`
	RevokedAt    *time.Time `json:"revokedAt,omitempty"`

	// OAuth: the live refresh token, the one it replaced (good until RefreshPrevUntil), and when
	// the live one expires.
	RefreshHash      string    `json:"refreshHash,omitempty"`
	RefreshUntil     time.Time `json:"refreshUntil,omitzero"`
	RefreshPrev      string    `json:"refreshPrev,omitempty"`
	RefreshPrevUntil time.Time `json:"refreshPrevUntil,omitzero"`

	savedUse time.Time // when LastUsedAt was last written
}

func (c *conn) view() Connection {
	v := Connection{ID: c.ID, Kind: c.Kind, Name: c.Name, Hint: c.Hint, RedirectHost: c.RedirectHost,
		Groups: append([]string{}, c.Groups...), Projects: append([]string{}, c.Projects...), Confirm: c.Confirm,
		CreatedAt: c.CreatedAt, LastUsedAt: c.LastUsedAt, LastIP: c.LastIP, RevokedAt: c.RevokedAt}
	if c.Kind == KindOAuth {
		v.Client = &ClientRef{ID: c.ClientID, Name: c.ClientName, Host: c.ClientHost}
	}
	return v
}

type file struct {
	Enabled     bool      `json:"enabled"`
	Connections []*conn   `json:"connections"`
	Clients     []*client `json:"clients"`
	// Tokens are the live OAuth access tokens, by hash, written from Store.tokens at each save.
	Tokens []storedToken `json:"tokens,omitempty"`
}

type storedToken struct {
	Hash     string    `json:"hash"`
	ConnID   string    `json:"connId"`
	Resource string    `json:"resource,omitempty"`
	Expires  time.Time `json:"expires"`
}

// Store is the registry of connections and the OAuth server's state.
type Store struct {
	mu  sync.Mutex
	st  *store.Store
	f   file
	now func() time.Time

	tokens   map[string]accessToken // hash → access token
	codes    map[string]*authCode   // hash → authorization code
	requests map[string]*authRequest
	cimd     map[string]cimdEntry

	// Fetch reads a client ID metadata document (tests replace it).
	Fetch func(url string) ([]byte, error)
	// OnChange is called after a change the web should see (not after a use).
	OnChange func()
}

// Open loads the registry.
func Open(st *store.Store) (*Store, error) {
	s := &Store{st: st, now: time.Now, tokens: map[string]accessToken{}, codes: map[string]*authCode{},
		requests: map[string]*authRequest{}, cimd: map[string]cimdEntry{}, Fetch: safeFetch}
	if _, err := st.Load(storeName, &s.f); err != nil {
		return nil, err
	}
	s.mu.Lock()
	now := s.now()
	for _, t := range s.f.Tokens {
		if t.Hash != "" && now.Before(t.Expires) {
			s.tokens[t.Hash] = accessToken{connID: t.ConnID, resource: t.Resource, expires: t.Expires}
		}
	}
	s.f.Tokens = nil
	s.pruneLocked()
	s.mu.Unlock()
	return s, nil
}

// saveLocked writes the registry with the access tokens that have not expired.
func (s *Store) saveLocked() error {
	now := s.now()
	s.f.Tokens = make([]storedToken, 0, len(s.tokens))
	for h, t := range s.tokens {
		if now.Before(t.expires) {
			s.f.Tokens = append(s.f.Tokens, storedToken{Hash: h, ConnID: t.connID, Resource: t.resource, Expires: t.expires})
		}
	}
	sort.Slice(s.f.Tokens, func(i, j int) bool { return s.f.Tokens[i].Hash < s.f.Tokens[j].Hash })
	err := s.st.Save(storeName, s.f)
	s.f.Tokens = nil
	return err
}

func (s *Store) changed() {
	if s.OnChange != nil {
		s.OnChange()
	}
}

// pruneLocked drops connections revoked long ago and clients nobody uses.
func (s *Store) pruneLocked() {
	now := s.now()
	s.f.Connections = slices.DeleteFunc(s.f.Connections, func(c *conn) bool {
		return c.RevokedAt != nil && now.Sub(*c.RevokedAt) > revokedKept
	})
	s.f.Clients = slices.DeleteFunc(s.f.Clients, func(cl *client) bool {
		return now.Sub(cl.CreatedAt) > clientIdleKept && !s.clientUsedLocked(cl.ID)
	})
}

func (s *Store) clientUsedLocked(id string) bool {
	for _, c := range s.f.Connections {
		if c.ClientID == id && c.RevokedAt == nil {
			return true
		}
	}
	return false
}

// Enabled reports whether MCP access is on.
func (s *Store) Enabled() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.f.Enabled
}

// SetEnabled turns MCP access on or off.
func (s *Store) SetEnabled(on bool) error {
	s.mu.Lock()
	s.f.Enabled = on
	err := s.saveLocked()
	s.mu.Unlock()
	s.changed()
	return err
}

// List gives every connection, the newest first.
func (s *Store) List() []Connection {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make([]Connection, 0, len(s.f.Connections))
	for _, c := range s.f.Connections {
		out = append(out, c.view())
	}
	sort.SliceStable(out, func(i, j int) bool {
		if (out[i].RevokedAt == nil) != (out[j].RevokedAt == nil) {
			return out[i].RevokedAt == nil
		}
		return out[i].CreatedAt.After(out[j].CreatedAt)
	})
	return out
}

// Get gives one connection.
func (s *Store) Get(id string) (Connection, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if c := s.findLocked(id); c != nil {
		return c.view(), true
	}
	return Connection{}, false
}

func (s *Store) findLocked(id string) *conn {
	for _, c := range s.f.Connections {
		if c.ID == id {
			return c
		}
	}
	return nil
}

func (s *Store) liveCountLocked() int {
	n := 0
	for _, c := range s.f.Connections {
		if c.RevokedAt == nil {
			n++
		}
	}
	return n
}

// clean checks and normalizes an Access.
func clean(a Access) (Access, error) {
	a.Name = strings.TrimSpace(a.Name)
	if a.Name == "" {
		return a, bad("give the connection a name")
	}
	if len([]rune(a.Name)) > maxName {
		return a, bad("the name is longer than %d characters", maxName)
	}
	groups := []string{}
	for _, g := range Groups {
		if slices.Contains(a.Groups, g) {
			groups = append(groups, g)
		}
	}
	for _, g := range a.Groups {
		if !slices.Contains(Groups, g) {
			return a, bad("unknown group %q (agents, lead, git, commands)", g)
		}
	}
	a.Groups = groups
	projects := []string{}
	for _, p := range a.Projects {
		if p = strings.TrimSpace(p); p != "" && !slices.Contains(projects, p) {
			projects = append(projects, p)
		}
	}
	if len(projects) > maxProjects {
		return a, bad("too many projects")
	}
	a.Projects = projects
	switch a.Confirm {
	case "":
		a.Confirm = ConfirmChanges
	case ConfirmRisky, ConfirmChanges, ConfirmAll:
	default:
		return a, bad("confirm must be risky, changes or all")
	}
	return a, nil
}

// CreateKey makes a key connection; the key is returned once.
func (s *Store) CreateKey(a Access) (Connection, string, error) {
	a, err := clean(a)
	if err != nil {
		return Connection{}, "", err
	}
	key := "nbk_" + randomToken()
	s.mu.Lock()
	if s.liveCountLocked() >= maxConnections {
		s.mu.Unlock()
		return Connection{}, "", ErrTooMany
	}
	c := &conn{ID: randomID("mc_"), Kind: KindKey, Name: a.Name, Hint: hint(key), KeyHash: hashSecret(key),
		Groups: a.Groups, Projects: a.Projects, Confirm: a.Confirm, CreatedAt: s.now().UTC()}
	s.f.Connections = append(s.f.Connections, c)
	err = s.saveLocked()
	v := c.view()
	s.mu.Unlock()
	if err != nil {
		return Connection{}, "", err
	}
	s.changed()
	return v, key, nil
}

// Patch changes what a connection may do; nil fields stay.
type Patch struct {
	Name     *string   `json:"name"`
	Groups   *[]string `json:"groups"`
	Projects *[]string `json:"projects"`
	Confirm  *string   `json:"confirm"`
}

// Update applies a patch to a live connection.
func (s *Store) Update(id string, p Patch) (Connection, error) {
	s.mu.Lock()
	c := s.findLocked(id)
	if c == nil || c.RevokedAt != nil {
		s.mu.Unlock()
		return Connection{}, ErrNotFound
	}
	a := Access{Name: c.Name, Groups: c.Groups, Projects: c.Projects, Confirm: c.Confirm}
	if p.Name != nil {
		a.Name = *p.Name
	}
	if p.Groups != nil {
		a.Groups = *p.Groups
	}
	if p.Projects != nil {
		a.Projects = *p.Projects
	}
	if p.Confirm != nil {
		a.Confirm = *p.Confirm
	}
	a, err := clean(a)
	if err != nil {
		s.mu.Unlock()
		return Connection{}, err
	}
	c.Name, c.Groups, c.Projects, c.Confirm = a.Name, a.Groups, a.Projects, a.Confirm
	err = s.saveLocked()
	v := c.view()
	s.mu.Unlock()
	if err != nil {
		return Connection{}, err
	}
	s.changed()
	return v, nil
}

// Revoke ends a connection at once: its key, refresh token and access tokens stop working.
func (s *Store) Revoke(id string) error {
	s.mu.Lock()
	c := s.findLocked(id)
	if c == nil {
		s.mu.Unlock()
		return ErrNotFound
	}
	if c.RevokedAt == nil {
		s.revokeLocked(c)
	}
	err := s.saveLocked()
	s.mu.Unlock()
	s.changed()
	return err
}

func (s *Store) revokeLocked(c *conn) {
	now := s.now().UTC()
	c.RevokedAt = &now
	c.KeyHash, c.RefreshHash, c.RefreshPrev = "", "", ""
	for k, t := range s.tokens {
		if t.connID == c.ID {
			delete(s.tokens, k)
		}
	}
}

// Authenticate finds the live connection of a key or an access token. resource is the MCP
// endpoint's canonical URL as the request reached it, which an OAuth token must have been issued
// for. ip is recorded as its last use.
func (s *Store) Authenticate(token, resource, ip string) (Connection, error) {
	if token == "" {
		return Connection{}, ErrUnauthorized
	}
	h := hashSecret(token)
	now := s.now()
	s.mu.Lock()
	defer s.mu.Unlock()
	var c *conn
	switch {
	case strings.HasPrefix(token, "nbk_"):
		for _, x := range s.f.Connections {
			if x.KeyHash != "" && subtle.ConstantTimeCompare([]byte(x.KeyHash), []byte(h)) == 1 {
				c = x
				break
			}
		}
	case strings.HasPrefix(token, "nbo_"):
		t, ok := s.tokens[h]
		if !ok || now.After(t.expires) {
			delete(s.tokens, h)
			return Connection{}, ErrUnauthorized
		}
		if !resourceFits(t.resource, resource) {
			return Connection{}, ErrWrongResource
		}
		c = s.findLocked(t.connID)
	}
	if c == nil || c.RevokedAt != nil {
		return Connection{}, ErrUnauthorized
	}
	at := now.UTC()
	c.LastUsedAt = &at
	ipChanged := c.LastIP != ip
	c.LastIP = ip
	if ipChanged || now.Sub(c.savedUse) > touchSaveEvery {
		c.savedUse = now
		_ = s.saveLocked()
	}
	return c.view(), nil
}

// resourceFits: an access token issued for `issued` is used at `at` (both canonical). A token
// for the hub's origin also fits its /mcp.
func resourceFits(issued, at string) bool {
	if issued == "" || issued == at {
		return true
	}
	return strings.TrimSuffix(at, "/mcp") == issued
}

// ---- helpers ------------------------------------------------------------------------------

func hashSecret(s string) string {
	sum := sha256.Sum256([]byte(s))
	return hex.EncodeToString(sum[:])
}

func randomToken() string {
	b := make([]byte, 32)
	if _, err := rand.Read(b); err != nil {
		panic(err)
	}
	return base64.RawURLEncoding.EncodeToString(b)
}

func randomID(prefix string) string {
	const alpha = "abcdefghijkmnpqrstuvwxyz23456789"
	b := make([]byte, 12)
	if _, err := rand.Read(b); err != nil {
		panic(err)
	}
	for i := range b {
		b[i] = alpha[int(b[i])%len(alpha)]
	}
	return prefix + string(b)
}

// hint is how a key is recognised later: its start and end.
func hint(key string) string {
	if len(key) < 12 {
		return ""
	}
	return key[:7] + "…" + key[len(key)-2:]
}
