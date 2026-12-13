# MCP access: NextBoard as an MCP server

NextBoard can be controlled from outside by any MCP client: a voice app on GPT Realtime, Claude
Desktop, Codex, Cursor, another agent harness. The hub serves MCP at `/mcp` (Streamable HTTP) and is
its own OAuth 2.1 authorization server, so a client that speaks the MCP authorization spec
(2025-11-25) signs in by itself through the browser, and one that does not is given a key. Off by
default (Settings › MCP access).

This is not the MCP the hub gives its own consoles (`/nb/mcp/{sid}` on the loopback hook listener,
docs/API-agents.md), nor the MCP servers agents use (Settings › MCP servers, §23 there).

## 1. Model

A **connection** is one client's access: a key made in Settings, or an OAuth sign-in approved on the
consent page. Every connection has:

| Field | Meaning |
|---|---|
| `groups` | what it may do, besides reading: `agents`, `lead`, `git`, `commands` (§5) |
| `projects` | the projects it sees; empty = all |
| `confirm` | which calls wait for a spoken yes: `risky`, `changes` (default) or `all` (§4) |

Connections are kept in `mcp-access.json` (0600) with hashes only: a key, an access token or a
refresh token is shown once and never stored in clear. Revoking a connection ends it at once (its
access tokens die with it). A revoked connection stays listed, dimmed, for 30 days.

Tokens: key `nbk_…` (no expiry, until revoked), OAuth access token `nbo_…` (1 hour, kept as a hash
like the rest, so clients stay signed in across a hub restart or upgrade), refresh token `nbr_…` (30 days from its last use, rotated at
every use; the one it replaced still works for 60 seconds, for a client retrying a lost answer).

## 2. The MCP endpoint

`POST /mcp` JSON-RPC (one message per request; `initialize`, `ping`, `tools/list`, `tools/call`,
notifications get `202`). A call that takes longer than 5 seconds and carries a `progressToken` is
answered as an event stream with `notifications/progress` every 20 seconds. `GET /mcp` is an event
stream that sends `notifications/tools/list_changed` when the connection's tools change (groups or
projects edited). `DELETE /mcp` → `200` (nothing to end: no session state is tied to the stream).

Auth on every request: `Authorization: Bearer nbk_…|nbo_…`. Never in the URL.

- No or bad token → `401` with
  `WWW-Authenticate: Bearer resource_metadata="<base>/.well-known/oauth-protected-resource/mcp", scope="nextboard:read nextboard:agents nextboard:lead nextboard:git"`
  (plus `error="invalid_token"` when one was sent). `nextboard:commands` is left out of the challenge,
  so a client following the spec does not tick it on the consent page; the owner can.
- An OAuth token is accepted only at the resource it was issued for (RFC 8707): its `resource`
  equals `<base>/mcp` of the request (scheme and host lowercased), where `<base>` is how the
  request reached the hub (`X-Forwarded-Proto` trusted from loopback only, as elsewhere).
- MCP access off → `404` for `/mcp`, `/oauth/*` and the `.well-known` documents.
- CORS: `Access-Control-Allow-Origin: *` on these endpoints (they use no cookie), so browser-based
  clients work; `WWW-Authenticate` and `Mcp-Session-Id` are exposed.

## 3. OAuth 2.1 (authorization server in the hub)

### 3.1 Discovery
- `GET /.well-known/oauth-protected-resource` and `GET /.well-known/oauth-protected-resource/mcp`
  (RFC 9728): `{resource:"<base>/mcp", authorization_servers:["<base>"], scopes_supported,
  bearer_methods_supported:["header"], resource_name:"NextBoard"}`.
- `GET /.well-known/oauth-authorization-server` and `GET /.well-known/openid-configuration`
  (RFC 8414; the second for clients that only try OpenID discovery, same body):
  ```jsonc
  {
    "issuer": "<base>",
    "authorization_endpoint": "<base>/oauth/authorize",
    "token_endpoint": "<base>/oauth/token",
    "registration_endpoint": "<base>/oauth/register",
    "revocation_endpoint": "<base>/oauth/revoke",
    "response_types_supported": ["code"],
    "grant_types_supported": ["authorization_code", "refresh_token"],
    "code_challenge_methods_supported": ["S256"],
    "token_endpoint_auth_methods_supported": ["none", "client_secret_post", "client_secret_basic"],
    "revocation_endpoint_auth_methods_supported": ["none", "client_secret_post", "client_secret_basic"],
    "scopes_supported": ["nextboard:read", "nextboard:agents", "nextboard:lead", "nextboard:git", "nextboard:commands"],
    "client_id_metadata_document_supported": true,
    "authorization_response_iss_parameter_supported": true
  }
  ```

Scopes map to groups: `nextboard:read` is always granted; the others are the groups of §5. What the
client asks for only ticks the boxes on the consent page; the owner decides.

### 3.2 Clients
Three ways, as the MCP spec orders them:
- **Client ID Metadata Document**: `client_id` is an `https` URL with a path. The hub fetches it
  (`https` only, every resolved address public: no loopback, private, link-local or CGNAT ranges;
  5 s, 64 KB, no redirects; cached 10 minutes), and requires valid JSON with `client_id` equal to the
  URL, `client_name` and `redirect_uris`. Public client (`none`) unless the document says otherwise
  (`private_key_jwt` is not supported: such a client is refused).
- **Dynamic registration** `POST /oauth/register` (RFC 7591) `{redirect_uris, client_name?,
  client_uri?, logo_uri?, token_endpoint_auth_method?, grant_types?, response_types?, scope?}` →
  `201 {client_id:"nbc_…", client_secret?, client_id_issued_at, client_secret_expires_at:0, …metadata}`.
  `token_endpoint_auth_method` `none` (default) or `client_secret_post`/`client_secret_basic` (a secret
  is issued, shown once). Errors `400 {error:"invalid_redirect_uri"|"invalid_client_metadata",
  error_description}`. At most 200 registered clients; one without a connection is dropped after 7
  days, the oldest such first when full.
- **Pre-registration**: not offered; use a key instead (§6).

Redirect URIs: `https`; `http` only on a loopback host (`localhost`, `127.0.0.1`, `[::1]`); or a
private-use scheme of a native app (`cursor://…`, `vscode://…`; never `javascript`, `data`, `file`,
`vbscript`). No fragment. Matching is exact, except that a loopback IP literal may come on another
port (RFC 8252 §7.3).

### 3.3 Authorization
`GET /oauth/authorize?response_type=code&client_id&redirect_uri&code_challenge&code_challenge_method=S256&state&scope&resource`

1. The client and the redirect URI are checked first; if either fails, the hub shows an error page
   and does not redirect.
2. Anything else wrong comes back on the redirect URI: `error=invalid_request` (no PKCE, method other
   than `S256`), `unsupported_response_type`, `invalid_target` (a `resource` that is not this hub's
   `<base>/mcp` or `<base>`), with `state` and `iss`.
3. The request is held 10 minutes and the browser goes to the web app's consent page
   `/connect/<requestId>` (login first when needed).

The consent page (`GET /api/mcp-access/authorize/{id}`, admin):
```jsonc
{
  "id": "ar_…", "expiresAt": "…",
  "client": { "id": "…", "name": "Claude", "uri": "https://claude.ai", "logoUri": "",
              "how": "metadata" /* | "registered" */, "host": "claude.ai" },
  "redirectUri": "http://127.0.0.1:33418/callback", "redirectHost": "127.0.0.1",
  "loopback": true,           // the code goes to an app on a computer: the page warns
  "groups": ["agents", "git"] // what the client asked for
}
```
`POST /api/mcp-access/authorize/{id}` `{approve, name, groups, projects, confirm}` →
`{redirect}`: the client's redirect URI with `code` (single use, 5 minutes, bound to the client,
redirect URI, PKCE challenge and resource) or `error=access_denied`, plus `state` and `iss`. The web
navigates there. Approving makes the connection (kind `oauth`) right away; it shows in Settings even
if the client never comes for its token (then it can be revoked).

### 3.4 Tokens
`POST /oauth/token` (`application/x-www-form-urlencoded`; `Cache-Control: no-store`):
- `grant_type=authorization_code&code&redirect_uri&client_id&code_verifier&resource?` → the PKCE
  verifier must hash (S256) to the challenge; a code used twice revokes what it gave.
- `grant_type=refresh_token&refresh_token&client_id&scope?&resource?` → a new access token and a new
  refresh token (rotation). `scope` may only narrow.
- Answer `{access_token, token_type:"Bearer", expires_in:3600, refresh_token, scope}`. Errors per
  RFC 6749 §5.2: `invalid_request`, `invalid_client` (401), `invalid_grant`, `unsupported_grant_type`,
  `invalid_scope`, `invalid_target`.
- A confidential client authenticates with its secret (`client_secret_basic` or `_post`).

`POST /oauth/revoke` (RFC 7009) `token` (+ client auth) → `200` always; a refresh token revokes its
connection, an access token only itself.

Plain HTTP works (a client on This PC, or over Tailscale), but the spec wants HTTPS for everything
but loopback: Settings warns when the address it shows is plain HTTP and not loopback.

## 4. Spoken confirmation

A tool that must wait answers `ok:true` with `needsConfirm {confirmId, question}` and does nothing. The
client reads the question to the owner ("ya atau batal?") and calls `confirm {confirmId, yes}`. A held
call lives 2 minutes, belongs to its connection only, and runs once.

| `confirm` | Held |
|---|---|
| `risky` | risky and always-confirmed tools |
| `changes` (default) | also every tool that changes something |
| `all` | every tool but `confirm` and `use_project` |

Tool results are the voice assistant's `ToolResult` (docs/API-voice.md §5) as the text of the MCP
result: `{ok, say?, data?, needsConfirm?, error?}`; `isError` when `ok` is false. `say` is short, for
the ear, in the owner's language (`settings.voice.language`).

## 5. Tools

Arguments name things the way the owner says them: an agent by handle, chat title or id; a project
by name or id (`project`); a part by name or id (`part`). Without `project`, the project set with
`use_project` is used (else all projects for reading, or the question "which project?"). A
connection limited to some projects does not see, find or act on the others.

| Group | Tool | Args | Does | Level |
|---|---|---|---|---|
| read | `list_projects` | — | projects (name, parts and their machines, agents running) | read |
| read | `use_project` | `project` | the project later calls default to (`""` = none) | — |
| read | `overview` | `project?` | agents per project, what they do | read |
| read | `needs_me` | — | agents waiting for the owner, what they ask | read |
| read | `agent_reply` | `agent` | the agent's last answer | read |
| read | `search_memory` | `query`, `project?` | memory passages | read |
| read | `git_status` | `project?`, `part?` | branch, upstream, ahead/behind, changed files | read |
| read | `git_log` | `project?`, `part?`, `limit?` (≤ 20) | last commits | read |
| read | `missions` | `project?` | missions that run (goal, state, progress) | read |
| agents | `send_to_agent` | `agent`, `text` | types to a console (delivery guard) or a NextCode chat | changes |
| agents | `answer_agent` | `agent`, `answer` | answers a waiting question or permission | changes |
| agents | `start_agent` | `agent` (an agent id: `claude`, `codex`, …), `project?`, `part?`, `handle?`, `prompt?` | a new console on the project's board; `prompt` is delivered once it is ready | changes |
| agents | `new_chat` | `project?`, `prompt?` | a new NextCode chat; `prompt` is its first message | changes |
| agents | `stop_agent` | `agent` | interrupts its turn | risky |
| agents | `close_agent` | `agent` | ends the console | risky |
| lead | `tell_lead` | `text`, `project?` | an order to the project's lead (as the voice assistant's, `source:"voice"`) | changes |
| lead | `mission_action` | `mission`, `action` (`pause`/`resume`/`stop`) | controls a mission | changes (`stop`: risky) |
| git | `git_commit` | `message`, `paths?`, `project?`, `part?` | commits the listed files, or every change | changes |
| git | `git_pull` | `mode?` (`ff-only`/`merge`/`rebase`), `project?`, `part?` | pulls, waits for the end (≤ 3 min) | changes |
| git | `git_push` | `project?`, `part?` | pushes the branch, waits for the end (≤ 3 min) | risky |
| git | `git_switch` | `branch`, `project?`, `part?` | switches branch | risky |
| commands | `run_command` | `command`, `project?`, `part?`, `timeout_ms?` (2 min default, 10 max) | runs in the part's folder on its machine, as the machine's user; `sudo` and the like are refused, and so is anything the project's blocked commands name | always |
| — | `confirm` | `confirmId`, `yes` | runs or drops a held call | — |

`tools/list` lists only what the connection's groups allow. A tool of another group is refused with
the group it needs.

## 6. Settings and admin API

Settings › MCP access (admin only): the switch, the address (`<origin>/mcp` as the browser sees the
hub, plus `http://127.0.0.1:<port>/mcp`), connections (keys and apps) with their groups, projects,
confirmation and last use, the dialog to make a key (shown once, with configuration examples), and
the last calls.

| Endpoint | Body | Answer |
|---|---|---|
| `GET /api/mcp-access` | — | `{enabled, connections:[Connection], calls:[Call]}` |
| `PATCH /api/mcp-access` | `{enabled}` | the same as GET |
| `POST /api/mcp-access/keys` | `{name, groups, projects, confirm}` | `201 {connection, key}` |
| `PATCH /api/mcp-access/connections/{id}` | `{name?, groups?, projects?, confirm?}` | `Connection` |
| `DELETE /api/mcp-access/connections/{id}` | — | `{ok}` (revoked) |
| `GET /api/mcp-access/authorize/{id}` | — | the request (§3.3) |
| `POST /api/mcp-access/authorize/{id}` | `{approve, name, groups, projects, confirm}` | `{redirect}` |

```jsonc
// Connection
{ "id": "mc_…", "kind": "key" /* | "oauth" */, "name": "GPT voice (phone)", "hint": "nbk_7Qe…f2",
  "client": { "id": "…", "name": "…", "host": "…" } /* oauth */, "redirectHost": "127.0.0.1",
  "groups": ["agents", "lead", "git", "commands"], "projects": [], "confirm": "changes",
  "createdAt": "…", "lastUsedAt": "…", "lastIp": "100.88.4.12", "revokedAt": null }
// Call (the last 200, in memory)
{ "at": "…", "connectionId": "mc_…", "connection": "GPT voice (phone)", "tool": "git_push",
  "summary": "nextboard · main", "outcome": "read" | "done" | "asked" | "refused" | "failed" | "cancelled" }
```
Errors: `bad_mcp_access` (400), `mcp_access_not_found` (404), `authorize_expired` (410). A change
publishes `{type:"mcpAccess"}` on `/api/events`.

## 7. Security notes
- A connection is as strong as its groups: `commands` is a shell on the project's machines. Give a
  voice client only what it needs, and keep `confirm` at `changes` or `all`.
- The consent page always shows where the code goes (redirect host) and who the client says it is.
  A client by metadata document is named by its own host; a registered one is unverified (any app
  can register any name), and a loopback redirect means an app on some computer.
- OpenAI's Realtime API or ChatGPT call the hub from their servers: the hub must be reachable at a
  public HTTPS address for those. Over Tailscale only, use clients on your own devices.
