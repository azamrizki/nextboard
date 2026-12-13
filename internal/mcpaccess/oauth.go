package mcpaccess

// The hub's OAuth 2.1 authorization server for /mcp (docs/API-mcp-access.md §3): discovery,
// client ID metadata documents and dynamic registration, authorization with PKCE S256 and a
// consent page in the web app, codes, access and refresh tokens with rotation, revocation.

import (
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/json"
	"net"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"time"
)

const (
	ScopeRead   = "nextboard:read"
	scopePrefix = "nextboard:"

	AccessTTL       = time.Hour
	RefreshTTL      = 30 * 24 * time.Hour
	refreshGrace    = 60 * time.Second
	codeTTL         = 5 * time.Minute
	requestTTL      = 10 * time.Minute
	cimdTTL         = 10 * time.Minute
	clientIdleKept  = 7 * 24 * time.Hour
	maxClients      = 200
	maxRedirectURIs = 10
	maxURL          = 2000
	maxRequests     = 100
)

// Scopes are every scope the hub knows, read first.
func Scopes() []string {
	out := []string{ScopeRead}
	for _, g := range Groups {
		out = append(out, scopePrefix+g)
	}
	return out
}

// GroupsOfScope reads the groups a scope string asks for.
func GroupsOfScope(scope string) []string {
	out := []string{}
	for _, f := range strings.Fields(scope) {
		if g, ok := strings.CutPrefix(f, scopePrefix); ok && slices.Contains(Groups, g) && !slices.Contains(out, g) {
			out = append(out, g)
		}
	}
	return out
}

// ScopeOf is the scope string of a set of groups.
func ScopeOf(groups []string) string {
	parts := []string{ScopeRead}
	for _, g := range Groups {
		if slices.Contains(groups, g) {
			parts = append(parts, scopePrefix+g)
		}
	}
	return strings.Join(parts, " ")
}

// Error is an OAuth error (RFC 6749 §5.2 and RFC 7591 §3.2.2).
type Error struct {
	Status int    `json:"-"`
	Code   string `json:"error"`
	Desc   string `json:"error_description,omitempty"`
}

func (e *Error) Error() string { return e.Code + ": " + e.Desc }

func oerr(status int, code, desc string) *Error {
	return &Error{Status: status, Code: code, Desc: desc}
}

// ---- clients --------------------------------------------------------------------------------

// client is a registered client (RFC 7591).
type client struct {
	ID           string    `json:"id"`
	SecretHash   string    `json:"secretHash,omitempty"`
	Name         string    `json:"name"`
	URI          string    `json:"uri,omitempty"`
	LogoURI      string    `json:"logoUri,omitempty"`
	RedirectURIs []string  `json:"redirectUris"`
	AuthMethod   string    `json:"authMethod"`
	CreatedAt    time.Time `json:"createdAt"`
}

// ClientInfo is a client as the authorization needs it, registered or by metadata document.
type ClientInfo struct {
	ID           string   `json:"id"`
	Name         string   `json:"name"`
	URI          string   `json:"uri,omitempty"`
	LogoURI      string   `json:"logoUri,omitempty"`
	How          string   `json:"how"` // "metadata" | "registered"
	Host         string   `json:"host,omitempty"`
	RedirectURIs []string `json:"-"`
	AuthMethod   string   `json:"-"`
	secretHash   string
}

type cimdEntry struct {
	info  ClientInfo
	until time.Time
}

// Registration is the body of POST /oauth/register.
type Registration struct {
	RedirectURIs            []string `json:"redirect_uris"`
	ClientName              string   `json:"client_name,omitempty"`
	ClientURI               string   `json:"client_uri,omitempty"`
	LogoURI                 string   `json:"logo_uri,omitempty"`
	TokenEndpointAuthMethod string   `json:"token_endpoint_auth_method,omitempty"`
	GrantTypes              []string `json:"grant_types,omitempty"`
	ResponseTypes           []string `json:"response_types,omitempty"`
	Scope                   string   `json:"scope,omitempty"`
}

// Registered is the answer of POST /oauth/register.
type Registered struct {
	ClientID              string `json:"client_id"`
	ClientSecret          string `json:"client_secret,omitempty"`
	ClientIDIssuedAt      int64  `json:"client_id_issued_at"`
	ClientSecretExpiresAt int64  `json:"client_secret_expires_at"`
	Registration
}

func authMethodOK(m string) bool {
	return m == "none" || m == "client_secret_post" || m == "client_secret_basic"
}

// Register adds a client (RFC 7591).
func (s *Store) Register(r Registration) (Registered, *Error) {
	if len(r.RedirectURIs) == 0 || len(r.RedirectURIs) > maxRedirectURIs {
		return Registered{}, oerr(400, "invalid_redirect_uri", "give one to ten redirect_uris")
	}
	for _, u := range r.RedirectURIs {
		if err := validRedirect(u); err != "" {
			return Registered{}, oerr(400, "invalid_redirect_uri", err)
		}
	}
	if r.TokenEndpointAuthMethod == "" {
		r.TokenEndpointAuthMethod = "none"
	}
	if !authMethodOK(r.TokenEndpointAuthMethod) {
		return Registered{}, oerr(400, "invalid_client_metadata", "token_endpoint_auth_method must be none, client_secret_post or client_secret_basic")
	}
	for _, g := range r.GrantTypes {
		if g != "authorization_code" && g != "refresh_token" {
			return Registered{}, oerr(400, "invalid_client_metadata", "grant_types may only hold authorization_code and refresh_token")
		}
	}
	for _, t := range r.ResponseTypes {
		if t != "code" {
			return Registered{}, oerr(400, "invalid_client_metadata", "response_types may only hold code")
		}
	}
	if len(r.GrantTypes) == 0 {
		r.GrantTypes = []string{"authorization_code", "refresh_token"}
	}
	if len(r.ResponseTypes) == 0 {
		r.ResponseTypes = []string{"code"}
	}
	r.ClientName = clip(strings.TrimSpace(r.ClientName), maxName)
	if r.ClientName == "" {
		r.ClientName = "MCP client"
	}
	for _, p := range []*string{&r.ClientURI, &r.LogoURI} {
		if *p != "" && !httpsURL(*p) {
			*p = ""
		}
	}
	now := s.now().UTC()
	cl := &client{ID: randomID("nbc_"), Name: r.ClientName, URI: r.ClientURI, LogoURI: r.LogoURI,
		RedirectURIs: append([]string{}, r.RedirectURIs...), AuthMethod: r.TokenEndpointAuthMethod, CreatedAt: now}
	out := Registered{ClientID: cl.ID, ClientIDIssuedAt: now.Unix(), Registration: r}
	if cl.AuthMethod != "none" {
		out.ClientSecret = "nbs_" + randomToken()
		cl.SecretHash = hashSecret(out.ClientSecret)
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.pruneLocked()
	if len(s.f.Clients) >= maxClients {
		// the oldest client nobody uses makes room
		idx := -1
		for i, c := range s.f.Clients {
			if !s.clientUsedLocked(c.ID) && (idx < 0 || c.CreatedAt.Before(s.f.Clients[idx].CreatedAt)) {
				idx = i
			}
		}
		if idx < 0 {
			return Registered{}, oerr(400, "invalid_client_metadata", "too many clients are registered")
		}
		s.f.Clients = slices.Delete(s.f.Clients, idx, idx+1)
	}
	s.f.Clients = append(s.f.Clients, cl)
	if err := s.saveLocked(); err != nil {
		return Registered{}, oerr(500, "server_error", err.Error())
	}
	return out, nil
}

// isMetadataID: a client_id that is a metadata document URL (https with a path).
func isMetadataID(id string) bool {
	u, err := url.Parse(id)
	return err == nil && u.Scheme == "https" && u.Host != "" && u.Path != "" && u.Path != "/" && u.Fragment == "" && u.User == nil
}

// clientInfo finds a client: registered, or by its metadata document (fetched and cached).
func (s *Store) clientInfo(id string) (ClientInfo, string) {
	if id == "" {
		return ClientInfo{}, "client_id is missing"
	}
	s.mu.Lock()
	for _, c := range s.f.Clients {
		if c.ID == id {
			info := ClientInfo{ID: c.ID, Name: c.Name, URI: c.URI, LogoURI: c.LogoURI, How: "registered",
				RedirectURIs: c.RedirectURIs, AuthMethod: c.AuthMethod, secretHash: c.SecretHash}
			if u, err := url.Parse(c.URI); err == nil {
				info.Host = u.Hostname()
			}
			s.mu.Unlock()
			return info, ""
		}
	}
	if e, ok := s.cimd[id]; ok && s.now().Before(e.until) {
		s.mu.Unlock()
		return e.info, ""
	}
	s.mu.Unlock()
	if !isMetadataID(id) {
		return ClientInfo{}, "unknown client_id"
	}
	if len(id) > maxURL {
		return ClientInfo{}, "client_id is too long"
	}
	body, err := s.Fetch(id)
	if err != nil {
		return ClientInfo{}, "the client's metadata document cannot be read: " + err.Error()
	}
	var doc struct {
		ClientID                string   `json:"client_id"`
		ClientName              string   `json:"client_name"`
		ClientURI               string   `json:"client_uri"`
		LogoURI                 string   `json:"logo_uri"`
		RedirectURIs            []string `json:"redirect_uris"`
		TokenEndpointAuthMethod string   `json:"token_endpoint_auth_method"`
	}
	if json.Unmarshal(body, &doc) != nil {
		return ClientInfo{}, "the client's metadata document is not JSON"
	}
	if doc.ClientID != id {
		return ClientInfo{}, "the client's metadata document names another client_id"
	}
	if strings.TrimSpace(doc.ClientName) == "" || len(doc.RedirectURIs) == 0 {
		return ClientInfo{}, "the client's metadata document lacks client_name or redirect_uris"
	}
	if doc.TokenEndpointAuthMethod != "" && doc.TokenEndpointAuthMethod != "none" {
		return ClientInfo{}, "only public clients (token_endpoint_auth_method none) are supported by metadata document"
	}
	u, _ := url.Parse(id)
	info := ClientInfo{ID: id, Name: clip(strings.TrimSpace(doc.ClientName), maxName), How: "metadata", Host: u.Hostname(),
		RedirectURIs: doc.RedirectURIs, AuthMethod: "none"}
	if httpsURL(doc.ClientURI) {
		info.URI = doc.ClientURI
	}
	if httpsURL(doc.LogoURI) {
		info.LogoURI = doc.LogoURI
	}
	s.mu.Lock()
	s.cimd[id] = cimdEntry{info: info, until: s.now().Add(cimdTTL)}
	s.mu.Unlock()
	return info, ""
}

// ---- redirect URIs --------------------------------------------------------------------------

func loopbackHost(h string) bool {
	if h == "localhost" {
		return true
	}
	ip := net.ParseIP(h)
	return ip != nil && ip.IsLoopback()
}

// validRedirect says what is wrong with a redirect URI ("" = fine): https, http on a loopback
// host, or a native app's private-use scheme; no fragment.
func validRedirect(raw string) string {
	if len(raw) > maxURL {
		return "a redirect URI is too long"
	}
	u, err := url.Parse(raw)
	if err != nil || u.Scheme == "" {
		return "a redirect URI is not an absolute URI: " + raw
	}
	if u.Fragment != "" || strings.Contains(raw, "#") {
		return "a redirect URI may not have a fragment"
	}
	switch strings.ToLower(u.Scheme) {
	case "https":
		if u.Host == "" {
			return "a redirect URI has no host: " + raw
		}
	case "http":
		if !loopbackHost(u.Hostname()) {
			return "http redirect URIs must be on localhost or a loopback address; use https: " + raw
		}
	case "javascript", "data", "file", "vbscript", "about", "blob":
		return "this redirect URI scheme is not allowed: " + raw
	}
	return ""
}

// redirectMatches: got is one of the client's redirect URIs; a loopback IP literal may come on
// another port (RFC 8252 §7.3).
func redirectMatches(registered []string, got string) bool {
	if slices.Contains(registered, got) {
		return true
	}
	g, err := url.Parse(got)
	if err != nil || g.Scheme != "http" || net.ParseIP(g.Hostname()) == nil || !loopbackHost(g.Hostname()) {
		return false
	}
	for _, r := range registered {
		u, err := url.Parse(r)
		if err == nil && u.Scheme == "http" && u.Hostname() == g.Hostname() && u.Path == g.Path && u.RawQuery == g.RawQuery {
			return true
		}
	}
	return false
}

// ---- resources ------------------------------------------------------------------------------

// Canonical lowercases scheme and host and drops a trailing slash.
func Canonical(raw string) (string, bool) {
	u, err := url.Parse(raw)
	if err != nil || u.Scheme == "" || u.Host == "" || u.Fragment != "" {
		return "", false
	}
	u.Scheme, u.Host = strings.ToLower(u.Scheme), strings.ToLower(u.Host)
	u.RawQuery = ""
	return strings.TrimSuffix(u.String(), "/"), true
}

// targetOK: resource names this hub (its origin or its /mcp); base is the hub's origin.
func targetOK(resource, base string) (string, bool) {
	if resource == "" {
		return base + "/mcp", true
	}
	c, ok := Canonical(resource)
	if !ok {
		return "", false
	}
	return c, c == base || c == base+"/mcp"
}

// ---- authorization --------------------------------------------------------------------------

type authRequest struct {
	ID          string
	Client      ClientInfo
	RedirectURI string
	State       string
	Challenge   string
	Resource    string
	Base        string
	Groups      []string
	Expires     time.Time
}

// AuthRequest is a held authorization request, for the consent page.
type AuthRequest struct {
	ID           string     `json:"id"`
	ExpiresAt    time.Time  `json:"expiresAt"`
	Client       ClientInfo `json:"client"`
	RedirectURI  string     `json:"redirectUri"`
	RedirectHost string     `json:"redirectHost"`
	Loopback     bool       `json:"loopback"`
	Groups       []string   `json:"groups"`
}

// AuthorizeResult says what GET /oauth/authorize does: hold the request and send the browser to
// the consent page (RequestID), send an error back to the client (Redirect), or show an error
// without redirecting (Page).
type AuthorizeResult struct {
	RequestID string
	Redirect  string
	Page      string
}

// withParams adds query parameters to a redirect URI.
func withParams(raw string, params map[string]string) string {
	u, err := url.Parse(raw)
	if err != nil {
		return raw
	}
	q := u.Query()
	for k, v := range params {
		if v != "" {
			q.Set(k, v)
		}
	}
	u.RawQuery = q.Encode()
	return u.String()
}

// Authorize starts an authorization (GET /oauth/authorize). base is the hub's origin, the issuer.
func (s *Store) Authorize(base string, q url.Values) AuthorizeResult {
	info, why := s.clientInfo(q.Get("client_id"))
	if why != "" {
		return AuthorizeResult{Page: why}
	}
	redirect := q.Get("redirect_uri")
	if redirect == "" {
		if len(info.RedirectURIs) != 1 {
			return AuthorizeResult{Page: "redirect_uri is missing"}
		}
		redirect = info.RedirectURIs[0]
	}
	if why := validRedirect(redirect); why != "" {
		return AuthorizeResult{Page: why}
	}
	if !redirectMatches(info.RedirectURIs, redirect) {
		return AuthorizeResult{Page: "redirect_uri is not one of the client's redirect URIs"}
	}
	state := q.Get("state")
	fail := func(code, desc string) AuthorizeResult {
		return AuthorizeResult{Redirect: withParams(redirect, map[string]string{"error": code, "error_description": desc, "state": state, "iss": base})}
	}
	if q.Get("response_type") != "code" {
		return fail("unsupported_response_type", "response_type must be code")
	}
	challenge := q.Get("code_challenge")
	if challenge == "" || q.Get("code_challenge_method") != "S256" {
		return fail("invalid_request", "PKCE with code_challenge_method S256 is required")
	}
	if len(challenge) < 43 || len(challenge) > 128 {
		return fail("invalid_request", "code_challenge has a wrong length")
	}
	resource, ok := targetOK(q.Get("resource"), base)
	if !ok {
		return fail("invalid_target", "resource must be this hub's MCP endpoint")
	}
	if len(state) > 1000 {
		return fail("invalid_request", "state is too long")
	}
	req := &authRequest{ID: randomID("ar_"), Client: info, RedirectURI: redirect, State: state, Challenge: challenge,
		Resource: resource, Base: base, Groups: GroupsOfScope(q.Get("scope")), Expires: s.now().Add(requestTTL)}
	s.mu.Lock()
	now := s.now()
	for k, r := range s.requests {
		if now.After(r.Expires) {
			delete(s.requests, k)
		}
	}
	if len(s.requests) >= maxRequests {
		s.mu.Unlock()
		return fail("temporarily_unavailable", "too many sign-ins are waiting; try again in a few minutes")
	}
	s.requests[req.ID] = req
	s.mu.Unlock()
	return AuthorizeResult{RequestID: req.ID}
}

// ErrRequestGone: the authorization request expired or was answered.
var ErrRequestGone = &Error{Status: http.StatusGone, Code: "authorize_expired", Desc: "this sign-in request expired or was already answered: start it again from the app"}

// Request gives a held authorization request.
func (s *Store) Request(id string) (AuthRequest, *Error) {
	s.mu.Lock()
	r, ok := s.requests[id]
	s.mu.Unlock()
	if !ok || s.now().After(r.Expires) {
		return AuthRequest{}, ErrRequestGone
	}
	host := ""
	if u, err := url.Parse(r.RedirectURI); err == nil {
		host = u.Hostname()
		if host == "" {
			host = u.Scheme + ":"
		}
	}
	u, _ := url.Parse(r.RedirectURI)
	return AuthRequest{ID: r.ID, ExpiresAt: r.Expires, Client: r.Client, RedirectURI: r.RedirectURI, RedirectHost: host,
		Loopback: u != nil && u.Scheme == "http" && loopbackHost(u.Hostname()), Groups: append([]string{}, r.Groups...)}, nil
}

// Decide answers a held request. Approving makes the connection and returns the redirect with a
// code; denying returns the redirect with access_denied.
func (s *Store) Decide(id string, approve bool, a Access) (string, error) {
	s.mu.Lock()
	r, ok := s.requests[id]
	if !ok || s.now().After(r.Expires) {
		s.mu.Unlock()
		return "", ErrRequestGone
	}
	if !approve {
		delete(s.requests, id)
		s.mu.Unlock()
		return withParams(r.RedirectURI, map[string]string{"error": "access_denied", "error_description": "the owner said no", "state": r.State, "iss": r.Base}), nil
	}
	s.mu.Unlock()
	if strings.TrimSpace(a.Name) == "" {
		a.Name = r.Client.Name
	}
	a, err := clean(a)
	if err != nil {
		return "", err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if _, still := s.requests[id]; !still {
		return "", ErrRequestGone
	}
	if s.liveCountLocked() >= maxConnections {
		return "", ErrTooMany
	}
	delete(s.requests, id)
	host := ""
	if u, err := url.Parse(r.RedirectURI); err == nil {
		host = u.Hostname()
	}
	c := &conn{ID: randomID("mc_"), Kind: KindOAuth, Name: a.Name, ClientID: r.Client.ID, ClientName: r.Client.Name,
		ClientHost: r.Client.Host, RedirectHost: host, Resource: r.Resource, Groups: a.Groups, Projects: a.Projects,
		Confirm: a.Confirm, CreatedAt: s.now().UTC()}
	s.f.Connections = append(s.f.Connections, c)
	if err := s.saveLocked(); err != nil {
		return "", err
	}
	code := randomToken()
	s.codes[hashSecret(code)] = &authCode{connID: c.ID, clientID: r.Client.ID, redirect: r.RedirectURI,
		challenge: r.Challenge, resource: r.Resource, expires: s.now().Add(codeTTL)}
	go s.changed()
	return withParams(r.RedirectURI, map[string]string{"code": code, "state": r.State, "iss": r.Base}), nil
}

// ---- tokens ---------------------------------------------------------------------------------

type authCode struct {
	connID, clientID, redirect, challenge, resource string
	expires                                         time.Time
	used                                            bool
}

type accessToken struct {
	connID, resource string
	expires          time.Time
}

// TokenResponse is the answer of POST /oauth/token.
type TokenResponse struct {
	AccessToken  string `json:"access_token"`
	TokenType    string `json:"token_type"`
	ExpiresIn    int64  `json:"expires_in"`
	RefreshToken string `json:"refresh_token,omitempty"`
	Scope        string `json:"scope"`
}

// clientAuth authenticates the client of a token or revoke request (RFC 6749 §2.3.1).
func (s *Store) clientAuth(form url.Values, basicUser, basicPass string, basic bool) (ClientInfo, *Error) {
	id := form.Get("client_id")
	secret := form.Get("client_secret")
	if basic {
		u, err1 := url.QueryUnescape(basicUser)
		p, err2 := url.QueryUnescape(basicPass)
		if err1 != nil || err2 != nil || (id != "" && id != u) {
			return ClientInfo{}, oerr(401, "invalid_client", "bad client credentials")
		}
		id, secret = u, p
	}
	info, why := s.clientInfo(id)
	if why != "" {
		return ClientInfo{}, oerr(401, "invalid_client", why)
	}
	if info.AuthMethod == "none" {
		return info, nil
	}
	if secret == "" || subtle.ConstantTimeCompare([]byte(hashSecret(secret)), []byte(info.secretHash)) != 1 {
		return ClientInfo{}, oerr(401, "invalid_client", "bad client credentials")
	}
	return info, nil
}

func pkceOK(verifier, challenge string) bool {
	if len(verifier) < 43 || len(verifier) > 128 {
		return false
	}
	sum := sha256.Sum256([]byte(verifier))
	return subtle.ConstantTimeCompare([]byte(base64.RawURLEncoding.EncodeToString(sum[:])), []byte(challenge)) == 1
}

// Token runs POST /oauth/token. base is the hub's origin.
func (s *Store) Token(base string, form url.Values, basicUser, basicPass string, basic bool) (TokenResponse, *Error) {
	info, e := s.clientAuth(form, basicUser, basicPass, basic)
	if e != nil {
		return TokenResponse{}, e
	}
	switch form.Get("grant_type") {
	case "authorization_code":
		return s.codeGrant(base, info, form)
	case "refresh_token":
		return s.refreshGrant(base, info, form)
	case "":
		return TokenResponse{}, oerr(400, "invalid_request", "grant_type is missing")
	}
	return TokenResponse{}, oerr(400, "unsupported_grant_type", "grant_type must be authorization_code or refresh_token")
}

func (s *Store) codeGrant(base string, info ClientInfo, form url.Values) (TokenResponse, *Error) {
	code := form.Get("code")
	if code == "" {
		return TokenResponse{}, oerr(400, "invalid_request", "code is missing")
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	h := hashSecret(code)
	ac, ok := s.codes[h]
	if !ok || s.now().After(ac.expires) {
		delete(s.codes, h)
		return TokenResponse{}, oerr(400, "invalid_grant", "the code is unknown or expired")
	}
	c := s.findLocked(ac.connID)
	if ac.used {
		// a code used twice: what it gave is taken back (OAuth 2.1 §4.1.3)
		if c != nil && c.RevokedAt == nil {
			s.revokeLocked(c)
			_ = s.saveLocked()
			go s.changed()
		}
		return TokenResponse{}, oerr(400, "invalid_grant", "the code was already used")
	}
	if ac.clientID != info.ID {
		return TokenResponse{}, oerr(400, "invalid_grant", "the code was issued to another client")
	}
	if r := form.Get("redirect_uri"); r != "" && r != ac.redirect {
		return TokenResponse{}, oerr(400, "invalid_grant", "redirect_uri differs from the authorization request")
	}
	if !pkceOK(form.Get("code_verifier"), ac.challenge) {
		return TokenResponse{}, oerr(400, "invalid_grant", "code_verifier does not match the code_challenge")
	}
	if res := form.Get("resource"); res != "" {
		if c, ok := Canonical(res); !ok || (c != ac.resource && c+"/mcp" != ac.resource && c != ac.resource+"/mcp") {
			return TokenResponse{}, oerr(400, "invalid_target", "resource differs from the authorization request")
		}
	}
	ac.used = true
	if c == nil || c.RevokedAt != nil {
		return TokenResponse{}, oerr(400, "invalid_grant", "the connection was revoked")
	}
	return s.issueLocked(c), nil
}

// issueLocked gives a connection a new access token and a new refresh token.
func (s *Store) issueLocked(c *conn) TokenResponse {
	now := s.now()
	for k, t := range s.tokens {
		if now.After(t.expires) {
			delete(s.tokens, k)
		}
	}
	access := "nbo_" + randomToken()
	s.tokens[hashSecret(access)] = accessToken{connID: c.ID, resource: c.Resource, expires: now.Add(AccessTTL)}
	refresh := "nbr_" + randomToken()
	if c.RefreshHash != "" {
		c.RefreshPrev, c.RefreshPrevUntil = c.RefreshHash, now.Add(refreshGrace)
	}
	c.RefreshHash, c.RefreshUntil = hashSecret(refresh), now.Add(RefreshTTL)
	_ = s.saveLocked()
	return TokenResponse{AccessToken: access, TokenType: "Bearer", ExpiresIn: int64(AccessTTL / time.Second),
		RefreshToken: refresh, Scope: ScopeOf(c.Groups)}
}

func (s *Store) refreshGrant(base string, info ClientInfo, form url.Values) (TokenResponse, *Error) {
	tok := form.Get("refresh_token")
	if tok == "" {
		return TokenResponse{}, oerr(400, "invalid_request", "refresh_token is missing")
	}
	h := hashSecret(tok)
	s.mu.Lock()
	defer s.mu.Unlock()
	now := s.now()
	var c *conn
	for _, x := range s.f.Connections {
		if x.RevokedAt != nil || x.Kind != KindOAuth {
			continue
		}
		if x.RefreshHash != "" && subtle.ConstantTimeCompare([]byte(x.RefreshHash), []byte(h)) == 1 && now.Before(x.RefreshUntil) {
			c = x
			break
		}
		if x.RefreshPrev != "" && subtle.ConstantTimeCompare([]byte(x.RefreshPrev), []byte(h)) == 1 && now.Before(x.RefreshPrevUntil) {
			c = x
			break
		}
	}
	if c == nil {
		return TokenResponse{}, oerr(400, "invalid_grant", "the refresh token is unknown, expired or revoked")
	}
	if c.ClientID != info.ID {
		return TokenResponse{}, oerr(400, "invalid_grant", "the refresh token was issued to another client")
	}
	if res := form.Get("resource"); res != "" {
		if r, ok := Canonical(res); !ok || !resourceFits(r, c.Resource) && !resourceFits(c.Resource, r) {
			return TokenResponse{}, oerr(400, "invalid_target", "resource differs from the one the connection was approved for")
		}
	}
	if sc := form.Get("scope"); sc != "" {
		for _, g := range GroupsOfScope(sc) {
			if !slices.Contains(c.Groups, g) {
				return TokenResponse{}, oerr(400, "invalid_scope", "the scope asks for more than was approved: sign in again")
			}
		}
	}
	return s.issueLocked(c), nil
}

// RevokeToken runs POST /oauth/revoke (RFC 7009): a refresh token ends its connection, an access
// token only itself. Unknown tokens are fine.
func (s *Store) RevokeToken(form url.Values, basicUser, basicPass string, basic bool) *Error {
	info, e := s.clientAuth(form, basicUser, basicPass, basic)
	if e != nil {
		return e
	}
	tok := form.Get("token")
	if tok == "" {
		return oerr(400, "invalid_request", "token is missing")
	}
	h := hashSecret(tok)
	s.mu.Lock()
	revoked, dropped := false, false
	if t, ok := s.tokens[h]; ok {
		if c := s.findLocked(t.connID); c != nil && c.ClientID == info.ID {
			delete(s.tokens, h)
			dropped = true
		}
	}
	for _, c := range s.f.Connections {
		if c.RevokedAt == nil && c.ClientID == info.ID && (c.RefreshHash == h || c.RefreshPrev == h) {
			s.revokeLocked(c)
			revoked = true
		}
	}
	if revoked || dropped {
		_ = s.saveLocked()
	}
	s.mu.Unlock()
	if revoked {
		s.changed()
	}
	return nil
}

// ---- small helpers --------------------------------------------------------------------------

func httpsURL(raw string) bool {
	u, err := url.Parse(raw)
	return err == nil && u.Scheme == "https" && u.Host != "" && len(raw) <= maxURL
}

func clip(s string, n int) string {
	r := []rune(s)
	if len(r) > n {
		return string(r[:n])
	}
	return s
}
