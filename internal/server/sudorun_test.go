package server

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"io/fs"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/azamrizki/nextboard/internal/agent"
	"github.com/azamrizki/nextboard/internal/session"
	"github.com/azamrizki/nextboard/internal/vault"
)

// sudoPassword is the password the stand-in sudo takes.
const sudoPassword = "CANARY-sudo-pw-7f3a"

// fakeSudo is a stand-in for sudo: it checks the call the hub makes, keeps what it was given in
// dir, reads the password from its standard input as sudo -S does (unless dir/noread exists, as
// for a NOPASSWD rule) and runs the command. Called with -n, it runs the command only if
// dir/nopasswd exists, as sudo -n does for a NOPASSWD rule.
const fakeSudo = `#!/bin/sh
d=%DIR%
printf '%s\n' "$@" > "$d/argv"
env > "$d/env"
if [ "$1" = "-n" ]; then
  if [ "$1|$2|$3|$5|$6|$7" != "-n|-k|-u|--|/bin/sh|-c" ]; then echo "unexpected call: $*" >&2; exit 99; fi
  if [ ! -e "$d/nopasswd" ]; then echo "sudo: a password is required" >&2; exit 1; fi
  NB_TEST_AS=$4; export NB_TEST_AS
  shift 5
  exec "$@" </dev/null
fi
if [ "$1|$2|$3|$4|$5|$7|$8|$9" != "-S|-k|-p||-u|--|/bin/sh|-c" ]; then echo "unexpected call: $*" >&2; exit 99; fi
if [ ! -e "$d/noread" ]; then
  IFS= read -r pw || pw=
  printf '%s' "$pw" > "$d/pw"
  if [ "$pw" != "$(cat "$d/want")" ]; then echo "Sorry, try again." >&2; echo "sudo: 1 incorrect password attempt" >&2; exit 1; fi
fi
user=$6
shift 7
NB_TEST_AS=$user; export NB_TEST_AS
exec "$@"
`

type sudoHub struct {
	*credHub
	sudoDir string
}

func newSudoHub(t *testing.T, approval string, patterns ...string) *sudoHub {
	t.Helper()
	c := newCredHub(t)
	h := &sudoHub{credHub: c, sudoDir: t.TempDir()}
	bin := filepath.Join(h.sudoDir, "sudo")
	if err := os.WriteFile(bin, []byte(strings.ReplaceAll(fakeSudo, "%DIR%", h.sudoDir)), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(h.sudoDir, "want"), []byte(sudoPassword), 0o600); err != nil {
		t.Fatal(err)
	}
	prev := sudoProgram
	sudoProgram = bin
	t.Cleanup(func() { sudoProgram = prev })
	h.markSudo(approval, patterns...)
	return h
}

func (h *sudoHub) markSudo(approval string, patterns ...string) {
	h.t.Helper()
	sudo := map[string]any{"machines": []any{map[string]any{"id": "local", "user": "me"}}, "approval": approval, "patterns": patterns}
	body := map[string]any{"name": "Sudo servers", "type": "login", "projects": []string{h.pid}, "values": []string{"username", "password"}, "sudo": sudo}
	if st, out := h.do("PUT", "/api/vault/agents/"+credItem, body, nil); st != 200 {
		h.t.Fatalf("mark sudo %d %v", st, out)
	}
}

// run asks for one command and gives what came back, and the request's id.
func (h *sudoHub) run(command string) (string, bool, string) {
	h.t.Helper()
	text, isErr := h.call("sudo_run", map[string]any{"command": command, "why": "set the server up"})
	return text, isErr, credIDRe.FindString(text)
}

func (h *sudoHub) approve(id, password, scope string) int {
	h.t.Helper()
	body := map[string]any{"values": []string{password}}
	if scope != "" {
		body["grant"] = map[string]any{"scope": scope}
	}
	st, _ := h.do("POST", "/api/vault/requests/"+id+"/approve", body, nil)
	return st
}

// ranAtOnce: the command ran by a grant, without a request waiting for the owner.
func (h *sudoHub) ranAtOnce(command string) (string, credRequest) {
	h.t.Helper()
	text, isErr, id := h.run(command)
	if strings.Contains(text, "waiting for the owner") {
		h.t.Fatalf("%q waits for the owner: %s", command, text)
	}
	if id != "" { // still running when the call returned
		text, isErr = h.result(id)
	}
	if isErr {
		h.t.Fatalf("%q: %s", command, text)
	}
	var last credRequest
	for _, r := range h.srv.credLogRead(1) {
		last = r
	}
	return text, last
}

func (h *sudoHub) waits(command string) string {
	h.t.Helper()
	text, isErr, id := h.run(command)
	if isErr || !strings.Contains(text, "waiting for the owner") || id == "" {
		h.t.Fatalf("%q did not wait for the owner: %v %s", command, isErr, text)
	}
	return id
}

func (h *sudoHub) grants() []map[string]any {
	h.t.Helper()
	_, out := h.do("GET", "/api/vault/grants", nil, nil)
	var list []map[string]any
	for _, x := range out["items"].([]any) {
		list = append(list, x.(map[string]any))
	}
	return list
}

func TestSudoToolOnlyWhereThePasswordIs(t *testing.T) {
	c := newCredHub(t)
	if names := c.toolNames(c.console, c.token); strings.Contains(names, "sudo_run") {
		t.Fatalf("no sudo item, yet %s", names)
	}
	// A login shared with the project, sudo on another machine only: no tool.
	body := map[string]any{"name": "Sudo servers", "type": "login", "projects": []string{c.pid}, "values": []string{"username", "password"},
		"sudo": map[string]any{"machines": []any{map[string]any{"id": "m_elsewhere"}}, "approval": "ask"}}
	if st, out := c.do("PUT", "/api/vault/agents/"+credItem, body, nil); st != 400 || out["code"] != "machine_not_found" {
		t.Fatalf("a machine the hub does not know: %d %v", st, out)
	}
	if names := c.toolNames(c.console, c.token); strings.Contains(names, "sudo_run") {
		t.Fatalf("sudo for another machine gave %s", names)
	}
	if text, isErr := c.call("sudo_run", map[string]any{"command": "id", "why": "x"}); !isErr || !strings.Contains(text, "does not have the tool sudo_run") {
		t.Fatalf("%v %s", isErr, text)
	}
	body["sudo"] = map[string]any{"machines": []any{map[string]any{"id": "local"}}, "approval": "ask"}
	if st, _ := c.do("PUT", "/api/vault/agents/"+credItem, body, nil); st != 200 {
		t.Fatal(st)
	}
	if names := c.toolNames(c.console, c.token); !strings.Contains(names, "sudo_run") {
		t.Fatalf("tools %s", names)
	}
	// What the hub refuses to keep: a sudo setting on anything but a login, a bad user, a bad mode.
	for name, sudo := range map[string]map[string]any{
		"user":     {"machines": []any{map[string]any{"id": "local", "user": "a b"}}, "approval": "ask"},
		"approval": {"machines": []any{map[string]any{"id": "local"}}, "approval": "forever"},
		"machines": {"machines": []any{}, "approval": "ask"},
	} {
		body["sudo"] = sudo
		if st, _ := c.do("PUT", "/api/vault/agents/"+credItem, body, nil); st != 400 {
			t.Errorf("%s: %d", name, st)
		}
	}
}

// The whole way: the password reaches sudo on its standard input and nowhere else, the command
// gets no input, and the agent reads the output with the password marked.
func TestSudoRunGivesThePasswordToSudoOnly(t *testing.T) {
	h := newSudoHub(t, "ask")
	leak := filepath.Join(h.sudoDir, "leak")
	if err := os.WriteFile(leak, []byte("pw="+sudoPassword+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	cmd := `cat > got.stdin; echo "as $NB_TEST_AS"; cat ` + leak
	id := h.waits(cmd)
	r := h.request(id)
	if r["kind"] != "sudo" || r["user"] != "root" || r["command"] != cmd || r["machine"] != "This PC" || r["uses"].([]any)[0].(map[string]any)["value"] != "password" {
		t.Fatalf("request %v", r)
	}
	if _, att := h.do("GET", "/api/attention?since=0", nil, nil); !strings.Contains(strings.ToLower(jsonText(att)), "as root") {
		t.Fatalf("no attention: %v", att)
	}
	if st := h.approve(id, "pw\nwith a line", ""); st != 400 {
		t.Fatalf("a password of two lines: %d", st)
	}
	if st := h.approve(id, sudoPassword, "always"); st != 400 {
		t.Fatalf("an always grant the item does not allow: %d", st)
	}
	if st := h.approve(id, sudoPassword, ""); st != 200 {
		t.Fatalf("approve %d", st)
	}
	text, isErr := h.result(id)
	if isErr || !strings.Contains(text, "as root") || !strings.Contains(text, "pw="+vault.Mark("Sudo servers")) || strings.Contains(text, "CANARY") {
		t.Fatalf("result %v\n%s", isErr, text)
	}
	if got, _ := os.ReadFile(filepath.Join(h.sudoDir, "pw")); string(got) != sudoPassword {
		t.Fatalf("sudo read %q", got)
	}
	if got, err := os.ReadFile(filepath.Join(h.dir, "got.stdin")); err != nil || len(got) != 0 {
		t.Fatalf("the command read %q (%v)", got, err)
	}
	for _, f := range []string{"argv", "env"} {
		if b, _ := os.ReadFile(filepath.Join(h.sudoDir, f)); len(b) == 0 || bytes.Contains(b, []byte("CANARY")) {
			t.Fatalf("%s: %s", f, b)
		}
	}
	lg := h.srv.credLogRead(1)
	if len(lg) != 1 || lg[0].Kind != "sudo" || lg[0].Approved != "once" || lg[0].Masked != 1 || lg[0].ExitCode == nil || *lg[0].ExitCode != 0 || lg[0].Command != cmd {
		t.Fatalf("log %+v", lg)
	}
	if len(h.grants()) != 0 {
		t.Fatal("once left a grant")
	}

	// sudo that takes no password (NOPASSWD): what the hub wrote is still not the command's input.
	if err := os.WriteFile(filepath.Join(h.sudoDir, "noread"), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	id = h.waits("cat > got2.stdin")
	h.approve(id, sudoPassword, "")
	if _, isErr := h.result(id); isErr {
		t.Fatal("noread failed")
	}
	if got, _ := os.ReadFile(filepath.Join(h.dir, "got2.stdin")); len(got) != 0 {
		t.Fatalf("the command read %q", got)
	}

	// Nothing the hub wrote holds the password.
	_ = filepath.WalkDir(h.srv.st.Path(), func(p string, d fs.DirEntry, err error) error {
		if err == nil && !d.IsDir() {
			if raw, _ := os.ReadFile(p); bytes.Contains(raw, []byte("CANARY")) {
				t.Errorf("%s holds the password", p)
			}
		}
		return nil
	})
}

// A sudo password item left empty is for sudo without a password: the approval gives an empty
// value, the hub runs sudo -n with nothing on its input, and a server that asks for a password
// refuses the command.
func TestSudoRunWithoutPassword(t *testing.T) {
	h := newSudoHub(t, "session")
	sudo := map[string]any{"machines": []any{map[string]any{"id": "local"}}, "approval": "session", "noPassword": true}
	body := map[string]any{"name": "Sudo servers", "type": "login", "projects": []string{h.pid}, "values": []string{"username", "password"}, "sudo": sudo}
	if st, _ := h.do("PUT", "/api/vault/agents/"+credItem, body, nil); st != 400 {
		t.Fatalf("a login without a password: %d", st)
	}
	body["type"], body["values"] = "sudo", []string{"password"}
	if st, out := h.do("PUT", "/api/vault/agents/"+credItem, body, nil); st != 200 {
		t.Fatalf("%d %v", st, out)
	}

	// The server asks for a password: refused, and the agent is told why.
	id := h.waits("touch ran")
	if r := h.request(id); r["noPassword"] != true {
		t.Fatalf("request %v", r)
	}
	if st := h.approve(id, "", "session"); st != 200 {
		t.Fatal(st)
	}
	text, isErr := h.result(id)
	if !isErr || !strings.Contains(text, "asks for a password") {
		t.Fatalf("%v %s", isErr, text)
	}
	if _, err := os.Stat(filepath.Join(h.dir, "ran")); err == nil {
		t.Fatal("it ran")
	}
	if r := h.request(id); r["state"] != "failed" || r["note"] != "sudo asks for a password" {
		t.Fatalf("request %v", r)
	}
	if len(h.grants()) != 0 {
		t.Fatal("a grant that cannot work stays")
	}

	// NOPASSWD: it runs as the user asked, without input, and a grant goes on without asking.
	if err := os.WriteFile(filepath.Join(h.sudoDir, "nopasswd"), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	id = h.waits(`cat > got.stdin; echo "as $NB_TEST_AS"`)
	h.approve(id, "", "session")
	if text, isErr := h.result(id); isErr || !strings.Contains(text, "as root") {
		t.Fatalf("%v %s", isErr, text)
	}
	if got, err := os.ReadFile(filepath.Join(h.dir, "got.stdin")); err != nil || len(got) != 0 {
		t.Fatalf("the command read %q (%v)", got, err)
	}
	if argv, _ := os.ReadFile(filepath.Join(h.sudoDir, "argv")); !strings.HasPrefix(string(argv), "-n\n-k\n-u\nroot\n") {
		t.Fatalf("argv %q", argv)
	}
	if text, entry := h.ranAtOnce("echo again"); !strings.Contains(text, "again") || entry.Approved != "grant" {
		t.Fatalf("%s %+v", text, entry)
	}

	// An item with a password takes no empty one.
	h.do("DELETE", "/api/vault/grants", nil, nil)
	h.markSudo("ask")
	id = h.waits("echo x")
	if st := h.approve(id, "", ""); st != 400 {
		t.Fatalf("an empty password for an item that has one: %d", st)
	}
}

func jsonText(v any) string {
	b, _ := json.Marshal(v)
	return string(b)
}

func TestSudoRunWrongPassword(t *testing.T) {
	h := newSudoHub(t, "session")
	id := h.waits("touch ran")
	if st := h.approve(id, "not-the-password", "session"); st != 200 {
		t.Fatal(st)
	}
	text, isErr := h.result(id)
	if !isErr || !strings.Contains(text, "did not take the password") {
		t.Fatalf("%v %s", isErr, text)
	}
	if _, err := os.Stat(filepath.Join(h.dir, "ran")); err == nil {
		t.Fatal("it ran")
	}
	if r := h.request(id); r["state"] != "failed" || r["note"] != "wrong sudo password" {
		t.Fatalf("request %v", r)
	}
	if len(h.grants()) != 0 {
		t.Fatal("a grant with a wrong password stays")
	}
}

func TestSudoGrants(t *testing.T) {
	h := newSudoHub(t, "session")

	// Once, then for this console: the next command runs without asking.
	id := h.waits("echo one")
	h.approve(id, sudoPassword, "session")
	if text, _ := h.result(id); !strings.Contains(text, "one") {
		t.Fatal(text)
	}
	gs := h.grants()
	if len(gs) != 1 || gs[0]["scope"] != "session" || gs[0]["sessionId"] != h.console || gs[0]["expiresAt"] == nil || strings.Contains(jsonText(gs), "CANARY") {
		t.Fatalf("grants %v", gs)
	}
	text, entry := h.ranAtOnce("echo two")
	if !strings.Contains(text, "two") || entry.Approved != "grant" || entry.Grant != gs[0]["id"] || entry.By != "grant" {
		t.Fatalf("%s %+v", text, entry)
	}
	if gs := h.grants(); gs[0]["uses"] != float64(1) {
		t.Fatalf("uses %v", gs)
	}

	// Another console of the same agent and project is not this console.
	other, tok := h.start(h.wid)
	if text, _ := h.callAs(other, tok, "sudo_run", map[string]any{"command": "echo x", "why": "x"}); !strings.Contains(text, "waiting for the owner") {
		t.Fatalf("other console: %s", text)
	}

	// Lock all ends the console's grants.
	if st, _ := h.do("DELETE", "/api/vault/grants?scope=session", nil, nil); st != 200 {
		t.Fatal(st)
	}
	if len(h.grants()) != 0 {
		t.Fatal("lock all left a session grant")
	}
	h.waits("echo three")

	// A session grant ends with its console, and one that ran out is gone.
	id = h.waits("echo four")
	h.approve(id, sudoPassword, "session")
	h.result(id)
	h.srv.credReqs.mu.Lock()
	for _, g := range h.srv.credReqs.grants {
		past := time.Now().Add(-time.Second)
		g.ExpiresAt = &past
	}
	h.srv.credReqs.mu.Unlock()
	if len(h.grants()) != 0 {
		t.Fatal("an expired grant is listed")
	}
	h.waits("echo five")
	id = h.waits("echo six")
	h.approve(id, sudoPassword, "session")
	h.result(id)
	if st, _ := h.do("DELETE", "/api/sessions/"+h.console, nil, nil); st != 200 && st != 204 {
		t.Fatalf("delete console %d", st)
	}
	waitTrue(t, "grant dropped with its console", 10*time.Second, func() bool { return len(h.grants()) == 0 })
}

func TestSudoAlwaysGrantWithPatterns(t *testing.T) {
	h := newSudoHub(t, "always", "echo *", "true")
	id := h.waits("echo first")
	if st := h.approve(id, sudoPassword, "always"); st != 200 {
		t.Fatal(st)
	}
	h.result(id)
	gs := h.grants()
	if len(gs) != 1 || gs[0]["scope"] != "always" || gs[0]["expiresAt"] != nil || jsonText(gs[0]["patterns"]) != `["echo *","true"]` {
		t.Fatalf("grants %v", gs)
	}
	h.ranAtOnce("echo   second")
	h.ranAtOnce("true")
	// Outside the patterns: it asks, and says why.
	for _, cmd := range []string{"echo x; id", "echo $(id)", "echo x > /etc/passwd", "id", "true x"} {
		id := h.waits(cmd)
		if r := h.request(id); r["outside"] != true {
			t.Fatalf("%q: %v", cmd, r)
		}
		h.do("POST", "/api/vault/requests/"+id+"/deny", map[string]any{}, nil)
	}
	// Another agent of the project is not covered by it.
	other, tok := h.start(h.wid)
	if text, _ := h.callAs(other, tok, "sudo_run", map[string]any{"command": "echo other", "why": "x"}); !strings.Contains(text, "waiting for the owner") {
		t.Fatalf("other agent: %s", text)
	}
	// Another console of the same agent is.
	h.srv.credReqs.mu.Lock()
	for _, g := range h.srv.credReqs.grants {
		r := &credRequest{SessionID: "s_another", AgentID: g.AgentID, ProjectID: h.pid, MachineID: "local", User: "root", Command: "echo x", Uses: []credUse{{Item: credItem}}}
		if applies, matches := g.covers(r, time.Now()); !applies || !matches {
			t.Errorf("same agent, another console: %v %v", applies, matches)
		}
		r.ProjectID = "p_ab12cd34ef"
		if applies, _ := g.covers(r, time.Now()); applies {
			t.Error("another project")
		}
		r.ProjectID, r.User = h.pid, "www-data"
		if applies, _ := g.covers(r, time.Now()); applies {
			t.Error("another user")
		}
	}
	h.srv.credReqs.mu.Unlock()
	// Lock all keeps it; Revoke ends it.
	h.do("DELETE", "/api/vault/grants?scope=session", nil, nil)
	if len(h.grants()) != 1 {
		t.Fatal("lock all dropped an always grant")
	}
	if st, _ := h.do("DELETE", "/api/vault/grants/"+gs[0]["id"].(string), nil, nil); st != 200 {
		t.Fatal(st)
	}
	if st, _ := h.do("DELETE", "/api/vault/grants/"+gs[0]["id"].(string), nil, nil); st != 404 {
		t.Fatalf("revoke twice %d", st)
	}
	h.waits("echo after")
}

func TestSudoPatternMatch(t *testing.T) {
	for _, c := range []struct {
		pattern, command string
		want             bool
	}{
		{"apt-get install *", "apt-get install -y nginx", true},
		{"apt-get install *", "apt-get  install nginx", true},
		{"apt-get install *", "apt-get install nginx; rm -rf /", false},
		{"apt-get install *", "apt-get install nginx && id", false},
		{"apt-get install *", "apt-get install $(id)", false},
		{"apt-get install *", "apt-get remove nginx", false},
		{"nginx -t", "nginx -t", true},
		{"nginx -t", "nginx -tx", false},
		{"nginx -t", "nginx -t | tee x", false},
		{"systemctl * nginx", "systemctl restart nginx", true},
		{"systemctl * nginx", "systemctl restart nginx2", false},
	} {
		if got := sudoPatternMatch(c.pattern, c.command); got != c.want {
			t.Errorf("%q ~ %q: %v", c.pattern, c.command, got)
		}
	}
}

// The hub's own bash tool, which agents use on servers, refuses sudo in a project's console.
func TestHubBashRefusesSudo(t *testing.T) {
	c := newCredHub(t)
	tgt := remoteTarget{machineID: "local", cwd: c.dir, projectID: c.pid, sessionID: c.console}
	call := func(cmd string) (string, bool) {
		args, _ := json.Marshal(map[string]any{"command": cmd})
		params, _ := json.Marshal(map[string]any{"name": "bash", "arguments": json.RawMessage(args)})
		res, rpcErr := c.srv.remoteRPC(context.Background(), tgt, rpcRequest{ID: json.RawMessage("1"), Method: "tools/call", Params: params})
		if rpcErr != nil {
			t.Fatal(rpcErr)
		}
		m := res.(map[string]any)
		return m["content"].([]map[string]any)[0]["text"].(string), m["isError"] == true
	}
	if text, isErr := call("ls && sudo id"); !isErr || text != agent.SudoRefused {
		t.Fatalf("%v %s", isErr, text)
	}
	if text, isErr := call("echo grep sudo"); isErr || !strings.Contains(text, "grep sudo") {
		t.Fatalf("%v %s", isErr, text)
	}
}

// A console at a project's root works on This PC, its parts on servers: an item for the machine of
// a part gives it sudo_run, which runs there, in that part's folder.
func TestSudoForAPartOnAnotherMachine(t *testing.T) {
	h := newSudoHub(t, "ask") // the sudo password of This PC, for agents of h.pid
	tgt := remoteTarget{projectID: h.pid, root: true, parts: []partTarget{
		{id: "pt_web", name: "web", machineID: "m_other", cwd: "/srv/web"},
		{id: "pt_api", name: "api", machineID: "local", cwd: h.dir},
	}}
	if !h.srv.hasSudo(tgt, session.Spec{ProjectID: h.pid, MachineID: "m_root"}) {
		t.Fatal("a part's machine has sudo, yet no sudo_run")
	}
	if h.srv.hasSudo(remoteTarget{projectID: h.pid}, session.Spec{ProjectID: h.pid, MachineID: "m_root"}) {
		t.Fatal("sudo_run with no machine of its own")
	}
	p, msg := h.srv.sudoWhere(tgt, "", "m_root", "/root-folder")
	if msg != "" || p.part != "api" || p.machineID != "local" || p.cwd != h.dir {
		t.Fatalf("no part named: %+v %q", p, msg)
	}
	if p, msg := h.srv.sudoWhere(tgt, "API", "m_root", "/root-folder"); msg != "" || p.part != "api" {
		t.Fatalf("named: %+v %q", p, msg)
	}
	if _, msg := h.srv.sudoWhere(tgt, "web", "m_root", "/root-folder"); !strings.Contains(msg, "machine of web") {
		t.Fatal(msg)
	}
	if _, msg := h.srv.sudoWhere(tgt, "gone", "m_root", "/root-folder"); !strings.Contains(msg, `no part "gone"`) {
		t.Fatal(msg)
	}
	// its own machine first, when that has it
	if p, msg := h.srv.sudoWhere(tgt, "", "local", "/here"); msg != "" || p.part != "" || p.cwd != "/here" {
		t.Fatalf("own: %+v %q", p, msg)
	}
	props := tgt.sudoTool()["inputSchema"].(map[string]any)["properties"].(map[string]any)
	if _, ok := props["part"]; !ok {
		t.Fatalf("no part argument: %v", props)
	}
	if _, ok := sudoToolDef["inputSchema"].(map[string]any)["properties"].(map[string]any)["part"]; ok {
		t.Fatal("the shared definition was changed")
	}
}

// A console's event stream says when its tools change, so a running session gets sudo_run as
// soon as the owner shares a sudo password, without a new session.
func TestToolsChangedReachARunningConsole(t *testing.T) {
	prev := toolsCheckEvery
	toolsCheckEvery = 50 * time.Millisecond
	t.Cleanup(func() { toolsCheckEvery = prev })
	c := newCredHub(t)
	init := c.rpc(c.console, c.token, "initialize", map[string]any{"protocolVersion": "2025-06-18"})
	if jsonText(init["result"].(map[string]any)["capabilities"]) != `{"tools":{"listChanged":true}}` {
		t.Fatalf("initialize %v", init)
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	req, _ := http.NewRequestWithContext(ctx, "GET", strings.TrimSuffix(c.srv.hookURL, "/nb/hook")+"/nb/mcp/"+c.console, nil)
	req.Header.Set("Authorization", "Bearer "+c.token)
	req.Header.Set("Accept", "text/event-stream")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 || resp.Header.Get("Content-Type") != "text/event-stream" {
		t.Fatalf("stream %d %s", resp.StatusCode, resp.Header.Get("Content-Type"))
	}
	lines := make(chan string, 16)
	go func() {
		sc := bufio.NewScanner(resp.Body)
		for sc.Scan() {
			lines <- sc.Text()
		}
		close(lines)
	}()
	if names := c.toolNames(c.console, c.token); strings.Contains(names, "sudo_run") {
		t.Fatal(names)
	}
	body := map[string]any{"name": "Sudo servers", "type": "login", "projects": []string{c.pid}, "values": []string{"username", "password"},
		"sudo": map[string]any{"machines": []any{map[string]any{"id": "local"}}, "approval": "ask"}}
	if st, _ := c.do("PUT", "/api/vault/agents/"+credItem, body, nil); st != 200 {
		t.Fatal(st)
	}
	deadline := time.After(5 * time.Second)
	for got := false; !got; {
		select {
		case l, ok := <-lines:
			if !ok {
				t.Fatal("the stream ended")
			}
			got = strings.Contains(l, `"method":"notifications/tools/list_changed"`)
		case <-deadline:
			t.Fatal("no list_changed")
		}
	}
	if names := c.toolNames(c.console, c.token); !strings.Contains(names, "sudo_run") {
		t.Fatal(names)
	}
	// a wrong token gets no stream
	bad, _ := http.NewRequest("GET", req.URL.String(), nil)
	bad.Header.Set("Authorization", "Bearer nope")
	if r, err := http.DefaultClient.Do(bad); err != nil || r.StatusCode != 401 {
		t.Fatalf("%v %v", r, err)
	}
}
