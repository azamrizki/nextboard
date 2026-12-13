package server

// MCP access (docs/API-mcp-access.md): NextBoard as an MCP server at /mcp, its OAuth 2.1
// authorization server (/oauth/*, /.well-known/*), and the admin API behind Settings › MCP access.

import (
	"encoding/json"
	"errors"
	"html"
	"io"
	"net/http"
	"net/url"
	"strings"

	"github.com/azamrizki/nextboard/internal/mcpaccess"
	"github.com/azamrizki/nextboard/internal/preview"
	"github.com/azamrizki/nextboard/internal/version"
)

const (
	oauthBodyLimit = 64 << 10
	mcpBodyLimit   = 1 << 20
)

func (s *Server) routesMCPAccess(admin func(string, handler)) {
	s.mcpAccess.OnChange = func() { s.events.Publish(map[string]any{"type": "mcpAccess"}) }
	s.accessLog.publish = s.mcpAccess.OnChange
	admin("GET /api/mcp-access", s.handleAccessGet)
	admin("PATCH /api/mcp-access", s.handleAccessPatch)
	admin("POST /api/mcp-access/keys", s.handleAccessKey)
	admin("PATCH /api/mcp-access/connections/{id}", s.handleAccessUpdate)
	admin("DELETE /api/mcp-access/connections/{id}", s.handleAccessRevoke)
	admin("GET /api/mcp-access/authorize/{id}", s.handleAccessRequest)
	admin("POST /api/mcp-access/authorize/{id}", s.handleAccessDecide)
}

func (s *Server) accessErr(w http.ResponseWriter, err error) {
	var b *mcpaccess.BadError
	var oe *mcpaccess.Error
	switch {
	case errors.As(err, &b):
		writeErrCode(w, http.StatusBadRequest, "bad_mcp_access", b.Msg)
	case errors.Is(err, mcpaccess.ErrNotFound):
		writeErrCode(w, http.StatusNotFound, "mcp_access_not_found", err.Error())
	case errors.Is(err, mcpaccess.ErrTooMany):
		writeErrCode(w, http.StatusConflict, "too_many_mcp_access", err.Error())
	case errors.As(err, &oe):
		writeErrCode(w, oe.Status, oe.Code, oe.Desc)
	default:
		writeErr(w, http.StatusInternalServerError, err.Error())
	}
}

// accessState is GET /api/mcp-access.
func (s *Server) accessState() map[string]any {
	return map[string]any{"enabled": s.mcpAccess.Enabled(), "connections": s.mcpAccess.List(), "calls": s.accessLog.list()}
}

func (s *Server) handleAccessGet(w http.ResponseWriter, r *http.Request, p *principal) {
	writeJSON(w, http.StatusOK, s.accessState())
}

func (s *Server) handleAccessPatch(w http.ResponseWriter, r *http.Request, p *principal) {
	var req struct {
		Enabled *bool `json:"enabled"`
	}
	if !decode(w, r, &req) {
		return
	}
	if req.Enabled != nil {
		if err := s.mcpAccess.SetEnabled(*req.Enabled); err != nil {
			s.accessErr(w, err)
			return
		}
	}
	writeJSON(w, http.StatusOK, s.accessState())
}

// knownProjects keeps the project ids that exist.
func (s *Server) knownProjects(ids []string) []string {
	out := []string{}
	for _, id := range ids {
		if _, ok := s.projects.Get(id); ok {
			out = append(out, id)
		}
	}
	return out
}

func (s *Server) handleAccessKey(w http.ResponseWriter, r *http.Request, p *principal) {
	var req mcpaccess.Access
	if !decode(w, r, &req) {
		return
	}
	req.Projects = s.knownProjects(req.Projects)
	c, key, err := s.mcpAccess.CreateKey(req)
	if err != nil {
		s.accessErr(w, err)
		return
	}
	writeJSON(w, http.StatusCreated, map[string]any{"connection": c, "key": key})
}

func (s *Server) handleAccessUpdate(w http.ResponseWriter, r *http.Request, p *principal) {
	var req mcpaccess.Patch
	if !decode(w, r, &req) {
		return
	}
	if req.Projects != nil {
		known := s.knownProjects(*req.Projects)
		req.Projects = &known
	}
	c, err := s.mcpAccess.Update(r.PathValue("id"), req)
	if err != nil {
		s.accessErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, c)
}

func (s *Server) handleAccessRevoke(w http.ResponseWriter, r *http.Request, p *principal) {
	if err := s.mcpAccess.Revoke(r.PathValue("id")); err != nil {
		s.accessErr(w, err)
		return
	}
	s.accessSessions.Delete(r.PathValue("id"))
	writeJSON(w, http.StatusOK, okBody)
}

func (s *Server) handleAccessRequest(w http.ResponseWriter, r *http.Request, p *principal) {
	req, e := s.mcpAccess.Request(r.PathValue("id"))
	if e != nil {
		s.accessErr(w, e)
		return
	}
	writeJSON(w, http.StatusOK, req)
}

func (s *Server) handleAccessDecide(w http.ResponseWriter, r *http.Request, p *principal) {
	var req struct {
		Approve bool `json:"approve"`
		mcpaccess.Access
	}
	if !decode(w, r, &req) {
		return
	}
	req.Projects = s.knownProjects(req.Projects)
	to, err := s.mcpAccess.Decide(r.PathValue("id"), req.Approve, req.Access)
	if err != nil {
		s.accessErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{"redirect": to})
}

// ---- the public endpoints -----------------------------------------------------------------

// hubBase is the hub's origin as this request reached it: the OAuth issuer, and the base of the
// MCP resource.
func hubBase(r *http.Request) string {
	return preview.SchemeOf(r) + "://" + strings.ToLower(r.Host)
}

// mcpAccessPaths are the paths serveMCPAccess answers.
func mcpAccessPath(p string) bool {
	switch p {
	case "/mcp", "/oauth/authorize", "/oauth/token", "/oauth/register", "/oauth/revoke",
		"/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp",
		"/.well-known/oauth-authorization-server", "/.well-known/openid-configuration":
		return true
	}
	return false
}

// serveMCPAccess answers the MCP endpoint and the OAuth server; false for any other path.
func (s *Server) serveMCPAccess(w http.ResponseWriter, r *http.Request) bool {
	if !mcpAccessPath(r.URL.Path) {
		return false
	}
	h := w.Header()
	h.Set("Cache-Control", "no-store")
	if r.URL.Path != "/oauth/authorize" {
		// bearer tokens only, never a cookie: any origin may call
		h.Set("Access-Control-Allow-Origin", "*")
		h.Set("Access-Control-Allow-Headers", "Authorization, Content-Type, Accept, Mcp-Session-Id, Mcp-Protocol-Version, Last-Event-ID")
		h.Set("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS")
		h.Set("Access-Control-Expose-Headers", "WWW-Authenticate, Mcp-Session-Id")
		if r.Method == http.MethodOptions {
			w.WriteHeader(http.StatusNoContent)
			return true
		}
	}
	if !s.mcpAccess.Enabled() {
		writeErrCode(w, http.StatusNotFound, "mcp_access_off", "MCP access is off: turn it on in Settings › MCP access")
		return true
	}
	base := hubBase(r)
	switch r.URL.Path {
	case "/mcp":
		s.handleMCPEndpoint(w, r, base)
	case "/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp":
		writeJSON(w, http.StatusOK, map[string]any{"resource": base + "/mcp", "authorization_servers": []string{base},
			"scopes_supported": mcpaccess.Scopes(), "bearer_methods_supported": []string{"header"}, "resource_name": "NextBoard"})
	case "/.well-known/oauth-authorization-server", "/.well-known/openid-configuration":
		methods := []string{"none", "client_secret_post", "client_secret_basic"}
		writeJSON(w, http.StatusOK, map[string]any{
			"issuer":                                         base,
			"authorization_endpoint":                         base + "/oauth/authorize",
			"token_endpoint":                                 base + "/oauth/token",
			"registration_endpoint":                          base + "/oauth/register",
			"revocation_endpoint":                            base + "/oauth/revoke",
			"response_types_supported":                       []string{"code"},
			"grant_types_supported":                          []string{"authorization_code", "refresh_token"},
			"code_challenge_methods_supported":               []string{"S256"},
			"token_endpoint_auth_methods_supported":          methods,
			"revocation_endpoint_auth_methods_supported":     methods,
			"scopes_supported":                               mcpaccess.Scopes(),
			"client_id_metadata_document_supported":          true,
			"authorization_response_iss_parameter_supported": true,
		})
	case "/oauth/authorize":
		s.handleOAuthAuthorize(w, r, base)
	case "/oauth/register":
		s.handleOAuthRegister(w, r)
	case "/oauth/token", "/oauth/revoke":
		s.handleOAuthToken(w, r, base)
	}
	return true
}

func oauthFail(w http.ResponseWriter, e *mcpaccess.Error) {
	if e.Status == http.StatusUnauthorized {
		w.Header().Set("WWW-Authenticate", `Basic realm="NextBoard"`)
	}
	writeJSON(w, e.Status, e)
}

func (s *Server) handleOAuthAuthorize(w http.ResponseWriter, r *http.Request, base string) {
	if r.Method != http.MethodGet {
		w.WriteHeader(http.StatusMethodNotAllowed)
		return
	}
	res := s.mcpAccess.Authorize(base, r.URL.Query())
	switch {
	case res.RequestID != "":
		http.Redirect(w, r, "/connect/"+url.PathEscape(res.RequestID), http.StatusFound)
	case res.Redirect != "":
		http.Redirect(w, r, res.Redirect, http.StatusFound)
	default:
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.Header().Set("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'")
		w.WriteHeader(http.StatusBadRequest)
		_, _ = io.WriteString(w, `<!doctype html><meta charset="utf-8"><title>NextBoard</title>`+
			`<body style="font:15px system-ui;max-width:560px;margin:15vh auto;padding:0 20px;color:#ddd;background:#111">`+
			`<h1 style="font-size:20px">This app cannot connect to NextBoard</h1><p>`+html.EscapeString(res.Page)+
			`</p><p style="color:#999">Nothing was shared. Start the connection again from the app, or give it a key from Settings › MCP access.</p></body>`)
	}
}

func (s *Server) handleOAuthRegister(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		w.WriteHeader(http.StatusMethodNotAllowed)
		return
	}
	var req mcpaccess.Registration
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, oauthBodyLimit)).Decode(&req); err != nil {
		oauthFail(w, &mcpaccess.Error{Status: http.StatusBadRequest, Code: "invalid_client_metadata", Desc: "the body is not JSON"})
		return
	}
	out, e := s.mcpAccess.Register(req)
	if e != nil {
		oauthFail(w, e)
		return
	}
	writeJSON(w, http.StatusCreated, out)
}

func (s *Server) handleOAuthToken(w http.ResponseWriter, r *http.Request, base string) {
	if r.Method != http.MethodPost {
		w.WriteHeader(http.StatusMethodNotAllowed)
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, oauthBodyLimit)
	if err := r.ParseForm(); err != nil {
		oauthFail(w, &mcpaccess.Error{Status: http.StatusBadRequest, Code: "invalid_request", Desc: "the body is not a form"})
		return
	}
	w.Header().Set("Pragma", "no-cache")
	user, pass, basic := r.BasicAuth()
	if r.URL.Path == "/oauth/revoke" {
		if e := s.mcpAccess.RevokeToken(r.PostForm, user, pass, basic); e != nil {
			oauthFail(w, e)
			return
		}
		w.WriteHeader(http.StatusOK)
		return
	}
	tok, e := s.mcpAccess.Token(base, r.PostForm, user, pass, basic)
	if e != nil {
		oauthFail(w, e)
		return
	}
	writeJSON(w, http.StatusOK, tok)
}

// ---- /mcp ---------------------------------------------------------------------------------

// mcpChallenge answers a request without a valid token (RFC 9728 §5.1).
func mcpChallenge(w http.ResponseWriter, base string, invalid bool, desc string) {
	// the scope a client asks for ticks the boxes of the consent page: everything but commands, a
	// shell on the project's machines, which the owner ticks only on purpose
	v := `Bearer resource_metadata="` + base + `/.well-known/oauth-protected-resource/mcp", scope="` + mcpaccess.ScopeOf([]string{mcpaccess.GroupAgents, mcpaccess.GroupLead, mcpaccess.GroupGit}) + `"`
	if invalid {
		v += `, error="invalid_token", error_description="` + desc + `"`
	}
	w.Header().Set("WWW-Authenticate", v)
	writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "unauthorized", "error_description": desc})
}

// accessInstructions tell an MCP client's model how the tools work.
const accessInstructions = "NextBoard runs the owner's coding agents. These tools read and control it: projects, agents and " +
	"NextCode chats, the lead, git, and commands. Results are JSON {ok, say, data, needsConfirm, error}: say is a short sentence " +
	"for the owner (read it aloud in a voice app). When a result has needsConfirm, nothing happened yet: ask the owner its " +
	"question, then call confirm with confirmId and yes=true only if the owner clearly said yes (false otherwise). Name agents " +
	"and projects the way the owner says them; use_project sets the project later calls default to."

func (s *Server) handleMCPEndpoint(w http.ResponseWriter, r *http.Request, base string) {
	tok := ""
	if hv := r.Header.Get("Authorization"); len(hv) > 7 && strings.EqualFold(hv[:7], "Bearer ") {
		tok = strings.TrimSpace(hv[7:])
	}
	if tok == "" {
		mcpChallenge(w, base, false, "sign in to use NextBoard")
		return
	}
	c, err := s.mcpAccess.Authenticate(tok, base+"/mcp", clientIP(r))
	if err != nil {
		mcpChallenge(w, base, true, err.Error())
		return
	}
	switch r.Method {
	case http.MethodGet:
		id := c.ID
		serveListChanged(w, r, func() (string, bool) {
			now, ok := s.mcpAccess.Get(id)
			if !ok || now.RevokedAt != nil || !s.mcpAccess.Enabled() {
				return "", false
			}
			b, _ := json.Marshal(accessToolList(now))
			return string(b), true
		})
		return
	case http.MethodDelete:
		writeJSON(w, http.StatusOK, okBody)
		return
	case http.MethodPost:
	default:
		w.WriteHeader(http.StatusMethodNotAllowed)
		return
	}
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, mcpBodyLimit))
	if err != nil {
		http.Error(w, "body too large", http.StatusRequestEntityTooLarge)
		return
	}
	var req rpcRequest
	if json.Unmarshal(body, &req) != nil || req.Method == "" {
		writeJSON(w, http.StatusBadRequest, map[string]any{"jsonrpc": "2.0", "id": nil, "error": map[string]any{"code": -32700, "message": "not a JSON-RPC request"}})
		return
	}
	if len(req.ID) == 0 { // a notification
		w.WriteHeader(http.StatusAccepted)
		return
	}
	answer := func() map[string]any {
		result, rpcErr := s.accessRPC(r, c, req)
		out := map[string]any{"jsonrpc": "2.0", "id": req.ID}
		if rpcErr != nil {
			out["error"] = rpcErr
		} else {
			out["result"] = result
		}
		return out
	}
	if t := progressToken(req); t != nil && req.Method == "tools/call" && strings.Contains(r.Header.Get("Accept"), "text/event-stream") {
		streamAnswer(w, t, answer)
		return
	}
	writeJSON(w, http.StatusOK, answer())
}

func (s *Server) accessRPC(r *http.Request, c mcpaccess.Connection, req rpcRequest) (any, map[string]any) {
	switch req.Method {
	case "initialize":
		var p struct {
			ProtocolVersion string `json:"protocolVersion"`
		}
		_ = json.Unmarshal(req.Params, &p)
		if p.ProtocolVersion == "" {
			p.ProtocolVersion = "2025-06-18"
		}
		return map[string]any{"protocolVersion": p.ProtocolVersion,
			"capabilities": map[string]any{"tools": map[string]any{"listChanged": true}},
			"serverInfo":   map[string]any{"name": "nextboard", "title": "NextBoard", "version": version.Info().Version},
			"instructions": accessInstructions}, nil
	case "ping":
		return map[string]any{}, nil
	case "tools/list":
		return map[string]any{"tools": accessToolList(c)}, nil
	case "tools/call":
		var p struct {
			Name      string          `json:"name"`
			Arguments json.RawMessage `json:"arguments"`
		}
		if json.Unmarshal(req.Params, &p) != nil || p.Name == "" {
			return nil, map[string]any{"code": -32602, "message": "invalid params"}
		}
		res := s.runAccessTool(r.Context(), c, p.Name, p.Arguments)
		b, _ := json.Marshal(res)
		return remoteAnswer(string(b), !res.OK), nil
	}
	return nil, map[string]any{"code": -32601, "message": "method not found"}
}
