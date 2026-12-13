package mcpaccess

import (
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"net/netip"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/azamrizki/nextboard/internal/store"
)

const base = "https://hub.example.com"

func open(t *testing.T) *Store {
	t.Helper()
	s, err := Open(&store.Store{Dir: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	return s
}

func TestKeys(t *testing.T) {
	s := open(t)
	c, key, err := s.CreateKey(Access{Name: " Phone ", Groups: []string{"git", "agents"}})
	if err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(key, "nbk_") || c.Name != "Phone" || c.Confirm != ConfirmChanges || strings.Join(c.Groups, ",") != "agents,git" {
		t.Fatalf("connection %+v key %q", c, key)
	}
	if !strings.HasPrefix(c.Hint, "nbk_") || strings.Contains(c.Hint, key[8:20]) {
		t.Errorf("hint %q gives the key away", c.Hint)
	}
	got, err := s.Authenticate(key, base+"/mcp", "100.1.2.3")
	if err != nil || got.ID != c.ID || got.LastIP != "100.1.2.3" || got.LastUsedAt == nil {
		t.Fatalf("Authenticate = %+v, %v", got, err)
	}
	if _, err := s.Authenticate(key+"x", base+"/mcp", ""); !errors.Is(err, ErrUnauthorized) {
		t.Errorf("wrong key: %v", err)
	}
	if _, _, err := s.CreateKey(Access{Name: "x", Groups: []string{"root"}}); err == nil {
		t.Error("unknown group accepted")
	}
	if _, _, err := s.CreateKey(Access{Name: "", Groups: nil}); err == nil {
		t.Error("empty name accepted")
	}
	// reopened from disk: the key still works, and the file holds no key
	s2, err := Open(s.st)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s2.Authenticate(key, base+"/mcp", ""); err != nil {
		t.Fatalf("after reopen: %v", err)
	}
	if err := s2.Revoke(c.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := s2.Authenticate(key, base+"/mcp", ""); !errors.Is(err, ErrUnauthorized) {
		t.Errorf("revoked key: %v", err)
	}
	if l := s2.List(); len(l) != 1 || l[0].RevokedAt == nil {
		t.Errorf("list after revoke: %+v", l)
	}
	if _, err := s2.Update(c.ID, Patch{}); !errors.Is(err, ErrNotFound) {
		t.Errorf("update of a revoked connection: %v", err)
	}
}

func TestUpdate(t *testing.T) {
	s := open(t)
	c, _, _ := s.CreateKey(Access{Name: "a"})
	g := []string{"commands"}
	conf := "all"
	pr := []string{"p_ab12cd34ef", "p_ab12cd34ef", " "}
	u, err := s.Update(c.ID, Patch{Groups: &g, Confirm: &conf, Projects: &pr})
	if err != nil || strings.Join(u.Groups, ",") != "commands" || u.Confirm != "all" || len(u.Projects) != 1 {
		t.Fatalf("Update = %+v, %v", u, err)
	}
	if !u.Has("commands") || u.Has("git") || !u.Has("") || !u.Sees("p_ab12cd34ef") || u.Sees("p_other") {
		t.Error("Has/Sees")
	}
	bad := "never"
	if _, err := s.Update(c.ID, Patch{Confirm: &bad}); err == nil {
		t.Error("bad confirm accepted")
	}
}

func verifier() (string, string) {
	v := strings.Repeat("v", 50)
	sum := sha256.Sum256([]byte(v))
	return v, base64.RawURLEncoding.EncodeToString(sum[:])
}

// signIn runs registration, authorization and the owner's yes; it returns the client and the code.
func signIn(t *testing.T, s *Store, redirect string, a Access) (Registered, string, string) {
	t.Helper()
	reg, e := s.Register(Registration{RedirectURIs: []string{redirect}, ClientName: "Claude"})
	if e != nil {
		t.Fatal(e)
	}
	v, ch := verifier()
	q := url.Values{"response_type": {"code"}, "client_id": {reg.ClientID}, "redirect_uri": {redirect}, "state": {"xyz"},
		"code_challenge": {ch}, "code_challenge_method": {"S256"}, "scope": {"nextboard:read nextboard:git"}, "resource": {base + "/mcp"}}
	res := s.Authorize(base, q)
	if res.RequestID == "" {
		t.Fatalf("Authorize = %+v", res)
	}
	req, oe := s.Request(res.RequestID)
	if oe != nil || req.Client.Name != "Claude" || req.Client.How != "registered" || strings.Join(req.Groups, ",") != "git" {
		t.Fatalf("Request = %+v %v", req, oe)
	}
	to, err := s.Decide(res.RequestID, true, a)
	if err != nil {
		t.Fatal(err)
	}
	u, _ := url.Parse(to)
	if u.Query().Get("state") != "xyz" || u.Query().Get("iss") != base || u.Query().Get("code") == "" {
		t.Fatalf("redirect %s", to)
	}
	return reg, u.Query().Get("code"), v
}

func TestOAuthFlow(t *testing.T) {
	s := open(t)
	redirect := "http://127.0.0.1:33418/callback"
	reg, code, v := signIn(t, s, redirect, Access{Groups: []string{"git"}})
	// a wrong verifier fails, and does not use the code up
	form := url.Values{"grant_type": {"authorization_code"}, "code": {code}, "client_id": {reg.ClientID}, "redirect_uri": {redirect},
		"code_verifier": {strings.Repeat("w", 50)}, "resource": {base + "/mcp"}}
	if _, e := s.Token(base, form, "", "", false); e == nil || e.Code != "invalid_grant" {
		t.Fatalf("wrong verifier: %v", e)
	}
	form.Set("code_verifier", v)
	tok, e := s.Token(base, form, "", "", false)
	if e != nil {
		t.Fatal(e)
	}
	if !strings.HasPrefix(tok.AccessToken, "nbo_") || !strings.HasPrefix(tok.RefreshToken, "nbr_") || tok.Scope != "nextboard:read nextboard:git" || tok.ExpiresIn != 3600 {
		t.Fatalf("token %+v", tok)
	}
	c, err := s.Authenticate(tok.AccessToken, base+"/mcp", "127.0.0.1")
	if err != nil || c.Kind != KindOAuth || c.Name != "Claude" || c.Client == nil || c.RedirectHost != "127.0.0.1" {
		t.Fatalf("Authenticate = %+v %v", c, err)
	}
	// RFC 8707: the token is for this hub's /mcp only
	if _, err := s.Authenticate(tok.AccessToken, "https://other.example.com/mcp", ""); !errors.Is(err, ErrWrongResource) {
		t.Errorf("other resource: %v", err)
	}
	// refresh rotates; the old refresh token still works for a moment
	rf := url.Values{"grant_type": {"refresh_token"}, "refresh_token": {tok.RefreshToken}, "client_id": {reg.ClientID}}
	tok2, e := s.Token(base, rf, "", "", false)
	if e != nil || tok2.RefreshToken == tok.RefreshToken {
		t.Fatalf("refresh %+v %v", tok2, e)
	}
	tok3, e := s.Token(base, rf, "", "", false)
	if e != nil {
		t.Fatalf("old refresh in its grace: %v", e)
	}
	now := time.Now()
	s.now = func() time.Time { return now.Add(2 * time.Minute) }
	if _, e := s.Token(base, rf, "", "", false); e == nil || e.Code != "invalid_grant" {
		t.Fatalf("old refresh after its grace: %v", e)
	}
	// asking for more than approved
	rf2 := url.Values{"grant_type": {"refresh_token"}, "refresh_token": {tok3.RefreshToken}, "client_id": {reg.ClientID}, "scope": {"nextboard:commands"}}
	if _, e := s.Token(base, rf2, "", "", false); e == nil || e.Code != "invalid_scope" {
		t.Fatalf("wider scope: %v", e)
	}
	s.now = time.Now
	// the code used twice takes back what it gave
	if _, e := s.Token(base, form, "", "", false); e == nil || e.Code != "invalid_grant" {
		t.Fatalf("code reuse: %v", e)
	}
	if _, err := s.Authenticate(tok.AccessToken, base+"/mcp", ""); err == nil {
		t.Error("tokens still work after the code was used twice")
	}
}

func TestRevokeToken(t *testing.T) {
	s := open(t)
	reg, code, v := signIn(t, s, "https://app.example.com/cb", Access{})
	tok, e := s.Token(base, url.Values{"grant_type": {"authorization_code"}, "code": {code}, "client_id": {reg.ClientID}, "code_verifier": {v}}, "", "", false)
	if e != nil {
		t.Fatal(e)
	}
	if e := s.RevokeToken(url.Values{"token": {tok.RefreshToken}, "client_id": {reg.ClientID}}, "", "", false); e != nil {
		t.Fatal(e)
	}
	if _, err := s.Authenticate(tok.AccessToken, base+"/mcp", ""); err == nil {
		t.Error("access token works after its refresh token was revoked")
	}
}

// A hub restart (or upgrade) keeps OAuth clients signed in: the access token is stored as a hash.
func TestTokensSurviveRestart(t *testing.T) {
	s := open(t)
	reg, code, v := signIn(t, s, "https://app.example.com/cb", Access{})
	tok, e := s.Token(base, url.Values{"grant_type": {"authorization_code"}, "code": {code}, "client_id": {reg.ClientID}, "code_verifier": {v}}, "", "", false)
	if e != nil {
		t.Fatal(e)
	}
	raw, err := os.ReadFile(filepath.Join(s.st.Dir, storeName))
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(raw), tok.AccessToken) || strings.Contains(string(raw), tok.RefreshToken) {
		t.Fatal("a token is stored in clear")
	}
	s2, err := Open(s.st)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s2.Authenticate(tok.AccessToken, base+"/mcp", ""); err != nil {
		t.Fatalf("access token after restart: %v", err)
	}
	if _, err := s2.Authenticate(tok.AccessToken, "https://other.example.com/mcp", ""); !errors.Is(err, ErrWrongResource) {
		t.Errorf("audience lost on restart: %v", err)
	}
	tok2, e := s2.Token(base, url.Values{"grant_type": {"refresh_token"}, "refresh_token": {tok.RefreshToken}, "client_id": {reg.ClientID}}, "", "", false)
	if e != nil {
		t.Fatalf("refresh after restart: %v", e)
	}
	// a revoked access token stays revoked after the next restart
	if e := s2.RevokeToken(url.Values{"token": {tok2.AccessToken}, "client_id": {reg.ClientID}}, "", "", false); e != nil {
		t.Fatal(e)
	}
	s3, _ := Open(s.st)
	if _, err := s3.Authenticate(tok2.AccessToken, base+"/mcp", ""); err == nil {
		t.Error("revoked access token works after restart")
	}
	// an expired one is not loaded back
	if _, err := s3.Authenticate(tok.AccessToken, base+"/mcp", ""); err != nil {
		t.Fatalf("first access token: %v", err)
	}
	s3.now = func() time.Time { return time.Now().Add(AccessTTL + time.Minute) }
	s3.mu.Lock()
	_ = s3.saveLocked()
	s3.mu.Unlock()
	s4, _ := Open(s.st)
	if n := len(s4.tokens); n != 0 {
		t.Errorf("%d expired access tokens loaded", n)
	}
}

func TestConfidentialClient(t *testing.T) {
	s := open(t)
	reg, e := s.Register(Registration{RedirectURIs: []string{"https://app.example.com/cb"}, TokenEndpointAuthMethod: "client_secret_basic"})
	if e != nil || !strings.HasPrefix(reg.ClientSecret, "nbs_") {
		t.Fatalf("Register = %+v %v", reg, e)
	}
	form := url.Values{"grant_type": {"refresh_token"}, "refresh_token": {"nbr_x"}}
	if _, e := s.Token(base, form, reg.ClientID, "wrong", true); e == nil || e.Code != "invalid_client" {
		t.Fatalf("wrong secret: %v", e)
	}
	if _, e := s.Token(base, form, reg.ClientID, reg.ClientSecret, true); e == nil || e.Code != "invalid_grant" {
		t.Fatalf("right secret, unknown refresh token: %v", e)
	}
}

func TestAuthorizeErrors(t *testing.T) {
	s := open(t)
	reg, _ := s.Register(Registration{RedirectURIs: []string{"https://app.example.com/cb", "cursor://anysphere/cb"}})
	_, ch := verifier()
	good := func() url.Values {
		return url.Values{"response_type": {"code"}, "client_id": {reg.ClientID}, "redirect_uri": {"https://app.example.com/cb"},
			"code_challenge": {ch}, "code_challenge_method": {"S256"}, "state": {"s1"}}
	}
	q := good()
	q.Set("client_id", "nbc_nope")
	if r := s.Authorize(base, q); r.Page == "" {
		t.Errorf("unknown client: %+v", r)
	}
	q = good()
	q.Set("redirect_uri", "https://evil.example.com/cb")
	if r := s.Authorize(base, q); r.Page == "" {
		t.Errorf("unregistered redirect: %+v", r)
	}
	q = good()
	q.Del("redirect_uri") // two registered: must be named
	if r := s.Authorize(base, q); r.Page == "" {
		t.Errorf("no redirect_uri: %+v", r)
	}
	q = good()
	q.Set("code_challenge_method", "plain")
	if r := s.Authorize(base, q); !strings.Contains(r.Redirect, "error=invalid_request") || !strings.Contains(r.Redirect, "state=s1") {
		t.Errorf("plain PKCE: %+v", r)
	}
	q = good()
	q.Set("resource", "https://other.example.com/mcp")
	if r := s.Authorize(base, q); !strings.Contains(r.Redirect, "error=invalid_target") {
		t.Errorf("other resource: %+v", r)
	}
	q = good()
	q.Set("redirect_uri", "cursor://anysphere/cb")
	r := s.Authorize(base, q)
	if r.RequestID == "" {
		t.Fatalf("private-use scheme: %+v", r)
	}
	to, err := s.Decide(r.RequestID, false, Access{})
	if err != nil || !strings.HasPrefix(to, "cursor://anysphere/cb?") || !strings.Contains(to, "error=access_denied") {
		t.Errorf("deny: %s %v", to, err)
	}
	if _, err := s.Decide(r.RequestID, true, Access{}); err == nil {
		t.Error("a request answered twice")
	}
}

func TestRedirectRules(t *testing.T) {
	for _, u := range []string{"https://a.example/cb", "http://localhost:3000/cb", "http://127.0.0.1/cb", "http://[::1]:9/cb", "vscode://x/cb"} {
		if why := validRedirect(u); why != "" {
			t.Errorf("%s refused: %s", u, why)
		}
	}
	for _, u := range []string{"http://a.example/cb", "javascript:alert(1)", "https://a.example/cb#x", "relative/cb", "data:text/html,x"} {
		if validRedirect(u) == "" {
			t.Errorf("%s accepted", u)
		}
	}
	reg := []string{"http://127.0.0.1:3000/cb", "http://localhost:3000/cb"}
	if !redirectMatches(reg, "http://127.0.0.1:51123/cb") {
		t.Error("loopback IP on another port refused")
	}
	if redirectMatches(reg, "http://localhost:51123/cb") || redirectMatches(reg, "http://127.0.0.1:51123/other") {
		t.Error("loose match")
	}
}

func TestMetadataDocument(t *testing.T) {
	s := open(t)
	id := "https://app.example.com/oauth/client.json"
	calls := 0
	s.Fetch = func(u string) ([]byte, error) {
		calls++
		if u != id {
			return nil, errors.New("wrong url")
		}
		return []byte(`{"client_id":"` + id + `","client_name":"Example","redirect_uris":["http://127.0.0.1:3000/cb"]}`), nil
	}
	_, ch := verifier()
	q := url.Values{"response_type": {"code"}, "client_id": {id}, "redirect_uri": {"http://127.0.0.1:4000/cb"},
		"code_challenge": {ch}, "code_challenge_method": {"S256"}}
	r := s.Authorize(base, q)
	if r.RequestID == "" {
		t.Fatalf("Authorize = %+v", r)
	}
	req, _ := s.Request(r.RequestID)
	if req.Client.How != "metadata" || req.Client.Host != "app.example.com" || !req.Loopback || req.RedirectHost != "127.0.0.1" {
		t.Errorf("request %+v", req)
	}
	s.Authorize(base, q)
	if calls != 1 {
		t.Errorf("fetched %d times, want once (cached)", calls)
	}
	s.Fetch = func(string) ([]byte, error) {
		return []byte(`{"client_id":"https://evil.example.com/c.json","client_name":"x","redirect_uris":["https://e/cb"]}`), nil
	}
	q.Set("client_id", "https://app2.example.com/c.json")
	if r := s.Authorize(base, q); r.Page == "" {
		t.Error("a document naming another client_id was accepted")
	}
}

func TestPublicAddr(t *testing.T) {
	for _, a := range []string{"127.0.0.1", "10.0.0.1", "192.168.1.1", "169.254.169.254", "100.100.1.1", "::1", "fd00::1", "0.0.0.0"} {
		if publicAddr(netip.MustParseAddr(a)) {
			t.Errorf("%s counted as public", a)
		}
	}
	if !publicAddr(netip.MustParseAddr("8.8.8.8")) {
		t.Error("8.8.8.8 not public")
	}
}

func TestScopes(t *testing.T) {
	if g := GroupsOfScope("nextboard:read nextboard:git other nextboard:git nextboard:commands"); strings.Join(g, ",") != "git,commands" {
		t.Errorf("GroupsOfScope = %v", g)
	}
	if s := ScopeOf([]string{"commands", "agents"}); s != "nextboard:read nextboard:agents nextboard:commands" {
		t.Errorf("ScopeOf = %q", s)
	}
}
