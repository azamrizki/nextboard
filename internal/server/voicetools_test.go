package server

import (
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/azamrizki/nextboard/internal/nextcode"
)

// voiceTool runs one tool over REST, as the realtime engine does.
func (h *testHub) voiceTool(vid, name string, args map[string]any) map[string]any {
	h.t.Helper()
	st, r := h.do("POST", "/api/voice/sessions/"+vid+"/tools/"+name, map[string]any{"args": args}, nil)
	if st != 200 {
		h.t.Fatalf("%s: %d %v", name, st, r)
	}
	return r
}

func actionURL(r map[string]any) string {
	a, _ := r["action"].(map[string]any)
	u, _ := a["url"].(string)
	return u
}

// The tools of §5 on a project with a NextCode chat on its board: reading, acting, opening
// pages, and the confirmation an action without permission waits for.
func TestVoiceTools(t *testing.T) {
	h, dir := voiceChatHub(t)
	pid, wid := h.homeWorkspace()
	st, vs := h.do("POST", "/api/voice/sessions", map[string]any{"workspaceId": wid}, nil)
	if st != 201 {
		t.Fatalf("voice session %d %v", st, vs)
	}
	vid := vs["id"].(string)
	st, nc := h.do("POST", "/api/sessions", map[string]any{"agent": "nextcode", "workspaceId": wid, "cwd": dir}, nil)
	if st != 201 {
		t.Fatalf("console %d %v", st, nc)
	}
	id, handle := nc["id"].(string), nc["handle"].(string)
	h.waitInfo(id, "ready", func(in map[string]any) bool { return in["agentState"] == "ready" })
	sess, _ := h.srv.sessions.Get(id)
	d := sess.Chat()

	if st, r := h.do("POST", "/api/voice/sessions/"+vid+"/tools/nope", map[string]any{"args": map[string]any{}}, nil); st != 404 || r["code"] != "voice_tool_not_found" {
		t.Fatalf("unknown tool %d %v", st, r)
	}

	// send and read back, by the handle as said (any case, with an @)
	r := h.voiceTool(vid, "send_to_agent", map[string]any{"agent": "@" + strings.ToLower(handle), "text": "hello"})
	if r["ok"] != true || r["say"] != "Terkirim ke "+handle+"." {
		t.Fatalf("send %v", r)
	}
	voiceWait(t, "the reply", func() bool { return lastChatText(d) == "Done: hello" && !d.Status().Working })
	if r := h.voiceTool(vid, "agent_reply", map[string]any{"agent": handle}); r["say"] != "Done: hello" {
		t.Fatalf("reply %v", r)
	}
	// names: none, and one a letter away
	if r := h.voiceTool(vid, "agent_reply", map[string]any{"agent": "Zzzzzz"}); r["ok"] == true {
		t.Fatalf("an unknown agent %v", r)
	}
	near := handle[:len(handle)-1] + "x"
	r = h.voiceTool(vid, "agent_reply", map[string]any{"agent": near})
	if dm, _ := r["data"].(map[string]any)["didYouMean"].([]any); r["ok"] == true || len(dm) != 1 || dm[0].(map[string]any)["id"] != id {
		t.Fatalf("did you mean %v", r)
	}

	// what is going on
	r = h.voiceTool(vid, "overview", map[string]any{})
	projects := r["data"].(map[string]any)["projects"].([]any)
	if len(projects) != 1 || projects[0].(map[string]any)["id"] != pid || !strings.HasPrefix(r["say"].(string), "Di Home ada 1 agen") {
		t.Fatalf("overview %v", r)
	}
	ag := projects[0].(map[string]any)["agents"].([]any)[0].(map[string]any)
	if ag["handle"] != handle || ag["nextcode"] != true || ag["state"] != "ready" {
		t.Fatalf("overview agent %v", ag)
	}
	if r := h.voiceTool(vid, "needs_me", nil); r["say"] != "Tidak ada yang menunggu Anda." {
		t.Fatalf("needs me %v", r)
	}
	if r := h.voiceTool(vid, "search_memory", map[string]any{"query": "nothing like this"}); r["ok"] != true {
		t.Fatalf("memory %v", r)
	}

	// pages
	for _, c := range []struct {
		args map[string]any
		url  string
	}{
		{map[string]any{"what": "board"}, "/p/" + pid + "/w/" + wid},
		{map[string]any{"what": "board", "target": handle}, "/p/" + pid + "/w/" + wid + "?focus=" + id},
		{map[string]any{"what": "code"}, "/p/" + pid + "/code"},
		{map[string]any{"what": "memory"}, "/memory/" + pid},
		{map[string]any{"what": "settings", "target": "voice"}, "/settings/voice"},
		{map[string]any{"what": "settings", "target": "nothing"}, "/settings"},
		{map[string]any{"what": "nextcode"}, "/p/" + pid + "/code"},
		{map[string]any{"what": "nextcode", "target": handle}, "/p/" + pid + "/w/" + wid + "?focus=" + id},
	} {
		r := h.voiceTool(vid, "open", c.args)
		if a, _ := r["action"].(map[string]any); r["ok"] != true || a["kind"] != "navigate" || actionURL(r) != c.url {
			t.Fatalf("open %v: %v", c.args, r)
		}
	}
	if r := h.voiceTool(vid, "open", map[string]any{"what": "garden"}); r["ok"] == true {
		t.Fatalf("open what %v", r)
	}
	r = h.voiceTool(vid, "talk_to_nextcode", map[string]any{})
	if a, _ := r["action"].(map[string]any); a["kind"] != "nextcode" || a["sessionId"] != id {
		t.Fatalf("talk %v", r)
	}

	// without permission: a question first, held until confirmed
	if st, r := h.do("PATCH", "/api/settings", map[string]any{"voice": map[string]any{"allowSend": false}}, nil); st != 200 {
		t.Fatalf("settings %d %v", st, r)
	}
	r = h.voiceTool(vid, "send_to_agent", map[string]any{"agent": handle, "text": "run tests"})
	nc1, _ := r["needsConfirm"].(map[string]any)
	if r["ok"] != true || nc1 == nil || !strings.Contains(nc1["question"].(string), "run tests") || !strings.HasSuffix(r["say"].(string), "Ya atau batal?") {
		t.Fatalf("needs confirm %v", r)
	}
	if r := h.voiceTool(vid, "confirm", map[string]any{"confirmId": nc1["confirmId"], "yes": false}); r["say"] != "Baik, dibatalkan." {
		t.Fatalf("cancel %v", r)
	}
	if items, _ := d.Items("", 100); len(items) != 2 {
		t.Fatalf("a cancelled message went: %d items", len(items))
	}
	r = h.voiceTool(vid, "send_to_agent", map[string]any{"agent": handle, "text": "run tests"})
	cid := r["needsConfirm"].(map[string]any)["confirmId"]
	if r := h.voiceTool(vid, "confirm", map[string]any{"confirmId": cid, "yes": true}); r["ok"] != true || r["say"] != "Terkirim ke "+handle+"." {
		t.Fatalf("confirmed %v", r)
	}
	if r := h.voiceTool(vid, "confirm", map[string]any{"confirmId": cid, "yes": true}); r["ok"] == true {
		t.Fatalf("confirmed twice %v", r)
	}

	// it asks to run a command: who needs me, and the answer (risky: confirmed too)
	h.waitInfo(id, "needs you", func(in map[string]any) bool { return in["agentState"] == "needsYou" })
	r = h.voiceTool(vid, "needs_me", nil)
	waiting := r["data"].(map[string]any)["waiting"].([]any)
	if len(waiting) != 1 || waiting[0].(map[string]any)["id"] != id || !strings.Contains(waiting[0].(map[string]any)["asks"].(string), "npm test") {
		t.Fatalf("needs me %v", r)
	}
	r = h.voiceTool(vid, "answer_agent", map[string]any{"agent": handle, "answer": "ya, boleh"})
	cid = r["needsConfirm"].(map[string]any)["confirmId"]
	if r := h.voiceTool(vid, "confirm", map[string]any{"confirmId": cid, "yes": true}); r["ok"] != true {
		t.Fatalf("answer %v", r)
	}
	voiceWait(t, "the tests", func() bool { return lastChatText(d) == "Tests pass." && !d.Status().Working })
	r = h.voiceTool(vid, "stop_agent", map[string]any{"agent": handle})
	cid = r["needsConfirm"].(map[string]any)["confirmId"]
	if r := h.voiceTool(vid, "confirm", map[string]any{"confirmId": cid, "yes": true}); !strings.Contains(r["say"].(string), "tidak sedang bekerja") {
		t.Fatalf("stop idle %v", r)
	}

	// an order for the lead, from the voice
	r = h.voiceTool(vid, "tell_lead", map[string]any{"text": "status"})
	cid = r["needsConfirm"].(map[string]any)["confirmId"]
	if r := h.voiceTool(vid, "confirm", map[string]any{"confirmId": cid, "yes": true}); r["ok"] != true || !strings.HasPrefix(r["say"].(string), "Sudah saya sampaikan ke lead Home.") {
		t.Fatalf("lead %v", r)
	}
}

func TestVoiceConfirmExpires(t *testing.T) {
	var ts voiceToolState
	id := ts.hold("stop_agent", json.RawMessage(`{"agent":"Arkan"}`))
	ts.mu.Lock()
	p := ts.confirms[id]
	p.until = time.Now().Add(-time.Second)
	ts.confirms[id] = p
	ts.mu.Unlock()
	if _, ok := ts.take(id); ok {
		t.Fatal("an old confirmation still runs")
	}
	id = ts.hold("stop_agent", nil)
	if p, ok := ts.take(id); !ok || p.name != "stop_agent" {
		t.Fatal("a confirmation is lost")
	}
	// actions are kept only for a running turn
	ts.queue(voiceClientAction{Kind: "leaveNextcode"})
	ts.beginTurn()
	ts.queue(voiceClientAction{Kind: "navigate", URL: "/memory"})
	if got := ts.endTurn(); len(got) != 1 || got[0].URL != "/memory" {
		t.Fatalf("turn actions %v", got)
	}
}

func TestVoiceToolSpecs(t *testing.T) {
	var s Server
	specs := s.voiceToolSpecs()
	// talk_to_nextcode hands turns over, which a speech-to-speech model has none of
	var order []string
	for _, n := range voiceToolOrder {
		if n != "talk_to_nextcode" {
			order = append(order, n)
		}
	}
	if len(specs) != len(order) {
		t.Fatalf("%d specs", len(specs))
	}
	for i, sp := range specs {
		var schema struct {
			Type       string         `json:"type"`
			Properties map[string]any `json:"properties"`
			Required   []string       `json:"required"`
		}
		if sp.Name != order[i] || sp.Description == "" || json.Unmarshal(sp.Parameters, &schema) != nil || schema.Type != "object" {
			t.Fatalf("spec %s: %s", sp.Name, sp.Parameters)
		}
		for _, r := range schema.Required {
			if _, ok := schema.Properties[r]; !ok {
				t.Fatalf("%s requires %s, which it lacks", sp.Name, r)
			}
		}
	}
}

func TestVoiceInstructions(t *testing.T) {
	h, _ := voiceChatHub(t)
	pid, wid := h.homeWorkspace()
	v := h.srv.voice.add("realtime")
	v.SetContext(pid, wid, "/p/"+pid+"/code")
	in := h.srv.voiceInstructions(v)
	for _, want := range []string{"spoken assistant inside NextBoard", "speak Indonesian", "project Home (projectId " + pid + ")", "/p/" + pid + "/code", "Local time:", "send_to_agent"} {
		if !strings.Contains(in, want) {
			t.Fatalf("instructions lack %q:\n%s", want, in)
		}
	}
	if strings.Contains(in, "mcp__") || strings.Contains(in, "talk_to_nextcode") {
		t.Fatalf("instructions name MCP tools:\n%s", in)
	}
}

func TestEarText(t *testing.T) {
	got := earText("## Done\n\n- I fixed **the bug** in `main.go`.\n\n```go\nfmt.Println(1)\n```\nSee [the docs](https://x.example).", 200)
	if got != "Done I fixed the bug in main.go. (code) See the docs." {
		t.Fatalf("%q", got)
	}
	long := strings.Repeat("Satu kalimat pendek. ", 40)
	if got := earText(long, 100); !strings.HasSuffix(got, ".") || len([]rune(got)) > 100 {
		t.Fatalf("%q", got)
	}
}

func TestVoiceAnswers(t *testing.T) {
	for _, s := range []string{"ya", "Ya, boleh", "yes please", "oke"} {
		if !voiceYesRe.MatchString(s) || voiceNoRe.MatchString(s) {
			t.Fatalf("yes %q", s)
		}
	}
	for _, s := range []string{"tidak", "Jangan dulu", "no", "batal"} {
		if !voiceNoRe.MatchString(s) || voiceYesRe.MatchString(s) {
			t.Fatalf("no %q", s)
		}
	}
	r := nextcode.Request{Kind: nextcode.ReqQuestion, Input: json.RawMessage(`{"questions":[{"question":"Which store?","options":[{"label":"Redis"},{"label":"Postgres"}]}]}`)}
	if got := questionAnswers(r, "pakai Redis saja"); got["Which store?"][0] != "Redis" {
		t.Fatalf("%v", got)
	}
	if got := questionAnswers(r, "SQLite"); got["Which store?"][0] != "SQLite" {
		t.Fatalf("%v", got)
	}
	if got := requestWords(r); got != "Which store? (Redis, Postgres)" {
		t.Fatalf("%q", got)
	}
}
