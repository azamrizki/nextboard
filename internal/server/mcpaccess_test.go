package server

import (
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"io"
	"net/http"
	"net/url"
	"os/exec"
	"slices"
	"strings"
	"testing"
)

// mcpCall posts one JSON-RPC request to /mcp with a bearer token (no cookie).
func (h *testHub) mcpCall(token, method string, params any) (int, map[string]any, http.Header) {
	h.t.Helper()
	body, _ := json.Marshal(map[string]any{"jsonrpc": "2.0", "id": 1, "method": method, "params": params})
	req, _ := http.NewRequest("POST", h.ts.URL+"/mcp", strings.NewReader(string(body)))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json, text/event-stream")
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	resp, err := h.ts.Client().Do(req)
	if err != nil {
		h.t.Fatal(err)
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(resp.Body)
	var out map[string]any
	_ = json.Unmarshal(raw, &out)
	return resp.StatusCode, out, resp.Header
}

// mcpTool calls a tool and gives its ToolResult.
func (h *testHub) mcpTool(token, name string, args map[string]any) map[string]any {
	h.t.Helper()
	st, out, _ := h.mcpCall(token, "tools/call", map[string]any{"name": name, "arguments": args})
	if st != 200 {
		h.t.Fatalf("%s: %d %v", name, st, out)
	}
	res, _ := out["result"].(map[string]any)
	content, _ := res["content"].([]any)
	if len(content) == 0 {
		h.t.Fatalf("%s: no content %v", name, out)
	}
	var tr map[string]any
	if err := json.Unmarshal([]byte(content[0].(map[string]any)["text"].(string)), &tr); err != nil {
		h.t.Fatalf("%s: %v", name, err)
	}
	return tr
}

func mcpToolNames(out map[string]any) []string {
	var names []string
	for _, t := range out["result"].(map[string]any)["tools"].([]any) {
		names = append(names, t.(map[string]any)["name"].(string))
	}
	return names
}

func confirmOf(t *testing.T, r map[string]any) string {
	t.Helper()
	nc, _ := r["needsConfirm"].(map[string]any)
	if nc == nil {
		t.Fatalf("no confirmation asked: %v", r)
	}
	return nc["confirmId"].(string)
}

func TestMCPAccessKey(t *testing.T) {
	h := newTestHub(t)
	h.setup()
	if st, _, _ := h.mcpCall("x", "ping", nil); st != 404 {
		t.Fatalf("off: %d", st)
	}
	if st, r := h.do("PATCH", "/api/mcp-access", map[string]any{"enabled": true}, nil); st != 200 || r["enabled"] != true {
		t.Fatalf("enable %d %v", st, r)
	}
	dir := t.TempDir()
	st, pr := h.do("POST", "/api/projects", map[string]any{"machineId": "local", "path": dir, "name": "Shop"}, nil)
	if st != 201 {
		t.Fatalf("project %d %v", st, pr)
	}
	shop := pr["id"].(string)
	st, k := h.do("POST", "/api/mcp-access/keys", map[string]any{"name": "Phone", "groups": []string{"agents", "commands"}}, nil)
	if st != 201 {
		t.Fatalf("key %d %v", st, k)
	}
	key := k["key"].(string)
	connID := k["connection"].(map[string]any)["id"].(string)

	// no token, a wrong one, the browser's cookie: 401 with where to sign in
	st, _, hdr := h.mcpCall("", "ping", nil)
	if st != 401 || !strings.Contains(hdr.Get("WWW-Authenticate"), `resource_metadata="`+h.ts.URL+`/.well-known/oauth-protected-resource/mcp"`) {
		t.Fatalf("no token: %d %q", st, hdr.Get("WWW-Authenticate"))
	}
	if st, _, hdr := h.mcpCall("nbk_wrong", "ping", nil); st != 401 || !strings.Contains(hdr.Get("WWW-Authenticate"), `error="invalid_token"`) {
		t.Fatalf("wrong token: %d %v", st, hdr)
	}
	req, _ := http.NewRequest("POST", h.ts.URL+"/mcp", strings.NewReader(`{"jsonrpc":"2.0","id":1,"method":"ping"}`))
	if resp, err := h.c.Do(req); err != nil || resp.StatusCode != 401 {
		t.Fatalf("cookie only: %v %v", resp, err)
	}

	st, out, _ := h.mcpCall(key, "initialize", map[string]any{"protocolVersion": "2025-06-18"})
	if st != 200 || out["result"].(map[string]any)["protocolVersion"] != "2025-06-18" || !strings.Contains(out["result"].(map[string]any)["instructions"].(string), "needsConfirm") {
		t.Fatalf("initialize %d %v", st, out)
	}
	_, out, _ = h.mcpCall(key, "tools/list", nil)
	names := mcpToolNames(out)
	for _, want := range []string{"list_projects", "send_to_agent", "run_command", "confirm"} {
		if !slices.Contains(names, want) {
			t.Errorf("tools/list lacks %s: %v", want, names)
		}
	}
	for _, not := range []string{"git_push", "tell_lead"} {
		if slices.Contains(names, not) {
			t.Errorf("tools/list has %s without its group", not)
		}
	}

	r := h.mcpTool(key, "list_projects", nil)
	if r["ok"] != true || !strings.Contains(r["say"].(string), "Shop") {
		t.Fatalf("list_projects %v", r)
	}
	if r := h.mcpTool(key, "use_project", map[string]any{"project": "sho"}); r["ok"] != true || r["data"].(map[string]any)["projectId"] != shop {
		t.Fatalf("use_project %v", r)
	}
	if r := h.mcpTool(key, "git_push", nil); r["ok"] == true || !strings.Contains(r["say"].(string), "Git") {
		t.Fatalf("a tool of another group %v", r)
	}

	// a command waits for a yes, then runs in the project's folder
	r = h.mcpTool(key, "run_command", map[string]any{"command": "pwd; echo hi"})
	id := confirmOf(t, r)
	if r := h.mcpTool(key, "confirm", map[string]any{"confirmId": id, "yes": true}); r["ok"] != true || !strings.Contains(r["data"].(map[string]any)["output"].(string), dir) {
		t.Fatalf("run_command %v", r)
	}
	if r := h.mcpTool(key, "confirm", map[string]any{"confirmId": id, "yes": true}); r["ok"] == true {
		t.Fatalf("a held call ran twice %v", r)
	}
	r = h.mcpTool(key, "run_command", map[string]any{"command": "sudo ls"})
	if r := h.mcpTool(key, "confirm", map[string]any{"confirmId": confirmOf(t, r), "yes": true}); r["ok"] == true {
		t.Fatalf("sudo ran %v", r)
	}
	r = h.mcpTool(key, "run_command", map[string]any{"command": "touch nope"})
	if r := h.mcpTool(key, "confirm", map[string]any{"confirmId": confirmOf(t, r), "yes": false}); r["ok"] != true || r["say"] != "Baik, dibatalkan." {
		t.Fatalf("cancel %v", r)
	}

	// limited to another project: Shop is out of sight
	home, _ := h.homeWorkspace()
	if st, c := h.do("PATCH", "/api/mcp-access/connections/"+connID, map[string]any{"projects": []string{home}, "confirm": "risky"}, nil); st != 200 || len(c["projects"].([]any)) != 1 {
		t.Fatalf("patch %d %v", st, c)
	}
	if r := h.mcpTool(key, "list_projects", nil); strings.Contains(r["say"].(string), "Shop") {
		t.Fatalf("a hidden project is listed %v", r)
	}
	if r := h.mcpTool(key, "use_project", map[string]any{"project": "Shop"}); r["ok"] == true {
		t.Fatalf("a hidden project is found %v", r)
	}

	// the last calls, newest first
	_, state := h.do("GET", "/api/mcp-access", nil, nil)
	calls := state["calls"].([]any)
	if len(calls) < 5 || calls[0].(map[string]any)["tool"] != "use_project" {
		t.Fatalf("calls %v", calls)
	}
	var outcomes []string
	for _, c := range calls {
		outcomes = append(outcomes, c.(map[string]any)["outcome"].(string))
	}
	for _, want := range []string{"read", "asked", "done", "cancelled", "refused"} {
		if !slices.Contains(outcomes, want) {
			t.Errorf("no %q call in %v", want, outcomes)
		}
	}
	conns := state["connections"].([]any)
	if len(conns) != 1 || conns[0].(map[string]any)["lastUsedAt"] == nil || conns[0].(map[string]any)["keyHash"] != nil {
		t.Fatalf("connections %v", conns)
	}

	if st, _ := h.do("DELETE", "/api/mcp-access/connections/"+connID, nil, nil); st != 200 {
		t.Fatalf("revoke %d", st)
	}
	if st, _, _ := h.mcpCall(key, "ping", nil); st != 401 {
		t.Fatalf("revoked key: %d", st)
	}
}

func TestMCPAccessGit(t *testing.T) {
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("no git")
	}
	h := newTestHub(t)
	h.setup()
	h.do("PATCH", "/api/mcp-access", map[string]any{"enabled": true}, nil)
	dir := t.TempDir()
	for _, args := range [][]string{{"init", "-q", "-b", "main"}, {"config", "user.email", "me@example.com"}, {"config", "user.name", "Me"}} {
		if out, err := exec.Command("git", append([]string{"-C", dir}, args...)...).CombinedOutput(); err != nil {
			t.Fatalf("git %v: %s", args, out)
		}
	}
	if st, pr := h.do("POST", "/api/projects", map[string]any{"machineId": "local", "path": dir, "name": "Repo"}, nil); st != 201 {
		t.Fatalf("project %d %v", st, pr)
	}
	_, k := h.do("POST", "/api/mcp-access/keys", map[string]any{"name": "Git", "groups": []string{"git"}, "confirm": "risky"}, nil)
	key := k["key"].(string)
	if r := h.mcpTool(key, "run_command", map[string]any{"command": "touch a.txt", "project": "Repo"}); r["ok"] == true {
		t.Fatalf("a command without its group %v", r)
	}
	h.mcpTool(key, "use_project", map[string]any{"project": "Repo"})
	if out, err := exec.Command("sh", "-c", "echo hi > "+dir+"/a.txt").CombinedOutput(); err != nil {
		t.Fatal(string(out))
	}
	r := h.mcpTool(key, "git_status", nil)
	if r["ok"] != true || r["data"].(map[string]any)["changed"].(float64) != 1 || !strings.HasPrefix(r["say"].(string), "Branch main") {
		t.Fatalf("git_status %v", r)
	}
	// confirm "risky": a commit runs at once
	r = h.mcpTool(key, "git_commit", map[string]any{"message": "feat: add a"})
	if r["ok"] != true || r["data"].(map[string]any)["subject"] != "feat: add a" {
		t.Fatalf("git_commit %v", r)
	}
	if r := h.mcpTool(key, "git_log", nil); !strings.Contains(r["say"].(string), "feat: add a") {
		t.Fatalf("git_log %v", r)
	}
	// a switch is risky: it waits
	r = h.mcpTool(key, "git_switch", map[string]any{"branch": "main"})
	confirmOf(t, r)
}

func pkce() (string, string) {
	v := strings.Repeat("abc123", 9)
	sum := sha256.Sum256([]byte(v))
	return v, base64.RawURLEncoding.EncodeToString(sum[:])
}

// The OAuth 2.1 sign-in of an MCP client, as the MCP spec runs it: discovery, registration,
// authorization with the owner's consent, the code for tokens, refresh, revoke.
func TestMCPAccessOAuth(t *testing.T) {
	h := newTestHub(t)
	h.setup()
	h.do("PATCH", "/api/mcp-access", map[string]any{"enabled": true}, nil)
	pub := h.ts.Client()
	noRedirect := &http.Client{Transport: pub.Transport, Jar: h.c.Jar, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	getJSON := func(path string) map[string]any {
		resp, err := pub.Get(h.ts.URL + path)
		if err != nil || resp.StatusCode != 200 {
			t.Fatalf("GET %s: %v %v", path, resp, err)
		}
		defer resp.Body.Close()
		if resp.Header.Get("Access-Control-Allow-Origin") != "*" {
			t.Errorf("%s: no CORS", path)
		}
		var out map[string]any
		_ = json.NewDecoder(resp.Body).Decode(&out)
		return out
	}
	prm := getJSON("/.well-known/oauth-protected-resource/mcp")
	if prm["resource"] != h.ts.URL+"/mcp" || prm["authorization_servers"].([]any)[0] != h.ts.URL {
		t.Fatalf("resource metadata %v", prm)
	}
	asm := getJSON("/.well-known/oauth-authorization-server")
	if asm["issuer"] != h.ts.URL || asm["code_challenge_methods_supported"].([]any)[0] != "S256" || asm["client_id_metadata_document_supported"] != true {
		t.Fatalf("server metadata %v", asm)
	}
	if oid := getJSON("/.well-known/openid-configuration"); oid["token_endpoint"] != h.ts.URL+"/oauth/token" {
		t.Fatalf("openid configuration %v", oid)
	}

	redirect := "http://127.0.0.1:43123/callback"
	resp, err := pub.Post(h.ts.URL+"/oauth/register", "application/json", strings.NewReader(`{"redirect_uris":["`+redirect+`"],"client_name":"Test client","token_endpoint_auth_method":"none"}`))
	if err != nil || resp.StatusCode != 201 {
		t.Fatalf("register %v %v", resp, err)
	}
	var reg map[string]any
	_ = json.NewDecoder(resp.Body).Decode(&reg)
	resp.Body.Close()
	clientID := reg["client_id"].(string)

	verifier, challenge := pkce()
	q := url.Values{"response_type": {"code"}, "client_id": {clientID}, "redirect_uri": {redirect}, "state": {"st8"},
		"code_challenge": {challenge}, "code_challenge_method": {"S256"}, "scope": {"nextboard:read nextboard:git nextboard:commands"},
		"resource": {h.ts.URL + "/mcp"}}
	resp, err = noRedirect.Get(h.ts.URL + "/oauth/authorize?" + q.Encode())
	if err != nil || resp.StatusCode != 302 || !strings.HasPrefix(resp.Header.Get("Location"), "/connect/ar_") {
		t.Fatalf("authorize %v %v", resp, err)
	}
	reqID := strings.TrimPrefix(resp.Header.Get("Location"), "/connect/")
	// a redirect URI the client did not register: an error page, no redirect
	bad := url.Values{"response_type": {"code"}, "client_id": {clientID}, "redirect_uri": {"https://evil.example.com/cb"}, "code_challenge": {challenge}, "code_challenge_method": {"S256"}}
	if resp, _ := noRedirect.Get(h.ts.URL + "/oauth/authorize?" + bad.Encode()); resp.StatusCode != 400 || resp.Header.Get("Location") != "" {
		t.Fatalf("bad redirect: %v", resp)
	}

	// the consent page, signed in
	st, ar := h.do("GET", "/api/mcp-access/authorize/"+reqID, nil, nil)
	if st != 200 || ar["client"].(map[string]any)["name"] != "Test client" || ar["loopback"] != true || len(ar["groups"].([]any)) != 2 {
		t.Fatalf("request %d %v", st, ar)
	}
	st, dec := h.do("POST", "/api/mcp-access/authorize/"+reqID, map[string]any{"approve": true, "groups": []string{"git"}, "confirm": "changes"}, nil)
	if st != 200 {
		t.Fatalf("approve %d %v", st, dec)
	}
	back, _ := url.Parse(dec["redirect"].(string))
	if back.Query().Get("state") != "st8" || back.Query().Get("iss") != h.ts.URL {
		t.Fatalf("redirect %v", back)
	}
	token := func(form url.Values) (int, map[string]any) {
		resp, err := pub.PostForm(h.ts.URL+"/oauth/token", form)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		var out map[string]any
		_ = json.NewDecoder(resp.Body).Decode(&out)
		return resp.StatusCode, out
	}
	st, tok := token(url.Values{"grant_type": {"authorization_code"}, "code": {back.Query().Get("code")}, "client_id": {clientID},
		"redirect_uri": {redirect}, "code_verifier": {verifier}, "resource": {h.ts.URL + "/mcp"}})
	if st != 200 || tok["scope"] != "nextboard:read nextboard:git" {
		t.Fatalf("token %d %v", st, tok)
	}
	access := tok["access_token"].(string)
	_, out, _ := h.mcpCall(access, "tools/list", nil)
	names := mcpToolNames(out)
	if !slices.Contains(names, "git_push") || slices.Contains(names, "run_command") {
		t.Fatalf("the owner's choice, not the client's: %v", names)
	}
	st, tok2 := token(url.Values{"grant_type": {"refresh_token"}, "refresh_token": {tok["refresh_token"].(string)}, "client_id": {clientID}})
	if st != 200 || tok2["access_token"] == access {
		t.Fatalf("refresh %d %v", st, tok2)
	}
	if st, _, _ := h.mcpCall(tok2["access_token"].(string), "ping", nil); st != 200 {
		t.Fatalf("refreshed token: %d", st)
	}
	_, state := h.do("GET", "/api/mcp-access", nil, nil)
	c := state["connections"].([]any)[0].(map[string]any)
	if c["kind"] != "oauth" || c["client"].(map[string]any)["name"] != "Test client" || c["redirectHost"] != "127.0.0.1" {
		t.Fatalf("connection %v", c)
	}
	resp, _ = pub.PostForm(h.ts.URL+"/oauth/revoke", url.Values{"token": {tok2["refresh_token"].(string)}, "client_id": {clientID}})
	if resp.StatusCode != 200 {
		t.Fatalf("revoke %d", resp.StatusCode)
	}
	if st, _, _ := h.mcpCall(tok2["access_token"].(string), "ping", nil); st != 401 {
		t.Fatalf("after revoke: %d", st)
	}
}

// Agents over MCP: a new NextCode chat with its first message, its answer read back, closed.
func TestMCPAccessAgents(t *testing.T) {
	h, _ := voiceChatHub(t)
	h.do("PATCH", "/api/mcp-access", map[string]any{"enabled": true}, nil)
	_, k := h.do("POST", "/api/mcp-access/keys", map[string]any{"name": "Voice", "groups": []string{"agents"}, "confirm": "risky"}, nil)
	key := k["key"].(string)
	h.mcpTool(key, "use_project", map[string]any{"project": "Home"})
	r := h.mcpTool(key, "new_chat", map[string]any{"prompt": "hello"})
	if r["ok"] != true || !strings.Contains(r["say"].(string), "sudah dikirim") {
		t.Fatalf("new_chat %v", r)
	}
	id := r["data"].(map[string]any)["sessionId"].(string)
	voiceWait(t, "the answer", func() bool {
		sess, ok := h.srv.sessions.Get(id)
		return ok && sess.Chat() != nil && lastChatText(sess.Chat()) == "Done: hello"
	})
	if r := h.mcpTool(key, "agent_reply", map[string]any{"agent": id}); r["say"] != "Done: hello" {
		t.Fatalf("agent_reply %v", r)
	}
	r = h.mcpTool(key, "close_agent", map[string]any{"agent": id})
	if r := h.mcpTool(key, "confirm", map[string]any{"confirmId": confirmOf(t, r), "yes": true}); r["ok"] != true {
		t.Fatalf("close_agent %v", r)
	}
	if r := h.mcpTool(key, "start_agent", map[string]any{"agent": "nope"}); r["ok"] == true || !strings.Contains(r["say"].(string), "claude") {
		t.Fatalf("an unknown agent kind %v", r)
	}
}
