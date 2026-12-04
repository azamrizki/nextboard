package server

import (
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
)

// voiceHub is a hub with the voice assistant on and NextCode's CLI faked (fakeNextCodeCLI).
func voiceChatHub(t *testing.T) (*testHub, string) {
	t.Helper()
	t.Setenv("HOME", t.TempDir())
	h := newTestHub(t)
	h.setup()
	dir := t.TempDir()
	t.Setenv("FAKE_DIR", dir)
	bin := filepath.Join(dir, "claude")
	if err := os.WriteFile(bin, []byte(fakeNextCodeCLI), 0o755); err != nil {
		t.Fatal(err)
	}
	if st, r := h.do("PATCH", "/api/settings", map[string]any{"agents": map[string]any{"paths": map[string]any{"local": map[string]any{"claude": bin}}},
		"voice": map[string]any{"assistant": true}}, nil); st != 200 {
		t.Fatalf("settings %d %v", st, r)
	}
	return h, dir
}

// waitFor polls cond for up to 15 seconds.
func voiceWait(t *testing.T, what string, cond func() bool) {
	t.Helper()
	end := time.Now().Add(15 * time.Second)
	for !cond() {
		if time.Now().After(end) {
			t.Fatalf("timed out waiting for %s", what)
		}
		time.Sleep(50 * time.Millisecond)
	}
}

func TestVoiceSessionOff(t *testing.T) {
	h := newTestHub(t)
	h.setup()
	if st, r := h.do("POST", "/api/voice/sessions", map[string]any{}, nil); st != 409 || r["code"] != "voice_off" {
		t.Fatalf("off %d %v", st, r)
	}
}

// A voice session makes the voice NextCode chat (hidden, no tools of Claude Code, the brain
// model, bypassPermissions), warms its CLI, runs spoken turns on it and reuses it.
func TestVoiceSessionTurn(t *testing.T) {
	h, dir := voiceChatHub(t)
	pid, wid := h.homeWorkspace()
	if st, r := h.do("POST", "/api/voice/sessions", map[string]any{"workspaceId": "w_nope"}, nil); st != 404 || r["code"] != "workspace_not_found" {
		t.Fatalf("unknown board %d %v", st, r)
	}
	st, vs := h.do("POST", "/api/voice/sessions", map[string]any{"workspaceId": wid, "route": "/p/" + pid}, nil)
	if st != 201 || vs["engine"] != "pipeline" || vs["language"] != "id" || vs["idleCloseSec"] != float64(120) {
		t.Fatalf("create %d %v", st, vs)
	}
	vid, chatID := vs["id"].(string), vs["chatId"].(string)

	// the chat: hidden from every list, in no project or board, without a handle
	in, ok := h.srv.sessions.Info(chatID)
	if !ok || !in.Voice || in.VoiceProject != pid || in.ProjectID != "" || in.WorkspaceID != "" || !in.Panel || in.Handle != "" {
		t.Fatalf("voice chat %+v", in.Spec)
	}
	if in.Model != "haiku" || in.Effort != "low" {
		t.Fatalf("voice chat model %q effort %q", in.Model, in.Effort)
	}
	for _, p := range h.srv.sessions.Placements() {
		if p.ID == chatID {
			t.Fatal("the voice chat is on a board")
		}
	}
	// warmed: its CLI starts before the first turn, with no tool of Claude Code's
	voiceWait(t, "the warm CLI", func() bool {
		b, _ := os.ReadFile(filepath.Join(dir, "args"))
		return len(b) > 0
	})
	args, _ := os.ReadFile(filepath.Join(dir, "args"))
	for _, want := range []string{"--tools  --allowedTools mcp__nextboard", "--permission-mode bypassPermissions", "--model haiku", "--system-prompt-file", "/nb/mcp/" + chatID} {
		if !strings.Contains(string(args), want) {
			t.Fatalf("launch lacks %q:\n%s", want, args)
		}
	}
	if strings.Contains(string(args), "Read,Write") {
		t.Fatalf("the voice chat has Claude Code's tools:\n%s", args)
	}
	prompt, _ := os.ReadFile(h.srv.st.Path("agents", "prompts", chatID+".md"))
	if !strings.Contains(string(prompt), "spoken assistant inside NextBoard") || !strings.Contains(string(prompt), "Indonesian") {
		t.Fatalf("prompt:\n%s", prompt)
	}

	// a turn: the reply comes back once the chat's turn ends
	st, r := h.do("POST", "/api/voice/sessions/"+vid+"/turn", map[string]any{"text": "halo semua"}, nil)
	if st != 200 || !strings.Contains(r["reply"].(string), "halo semua") || !strings.HasPrefix(r["reply"].(string), "Done:") {
		t.Fatalf("turn %d %v", st, r)
	}
	if acts, _ := r["actions"].([]any); acts == nil || len(acts) != 0 {
		t.Fatalf("actions %v", r["actions"])
	}
	// what the chat was told says where the owner is
	sess, _ := h.srv.sessions.Get(chatID)
	items, _ := sess.Chat().Items("", 10)
	if !strings.Contains(items[0].Text, "project Home") || !strings.HasSuffix(items[0].Text, "halo semua") {
		t.Fatalf("the turn's message %q", items[0].Text)
	}
	if st, r := h.do("POST", "/api/voice/sessions/"+vid+"/turn", map[string]any{"text": "  "}, nil); st != 400 {
		t.Fatalf("empty %d %v", st, r)
	}
	// its turns notify nobody
	_, att := h.do("GET", "/api/attention", nil, nil)
	for _, x := range att["items"].([]any) {
		if x.(map[string]any)["sessionId"] == chatID {
			t.Fatalf("attention for the voice chat: %v", x)
		}
	}
	// context
	if st, r := h.do("POST", "/api/voice/sessions/"+vid+"/context", map[string]any{"route": "/settings"}, nil); st != 200 {
		t.Fatalf("context %d %v", st, r)
	}
	if p, w, rt := h.srv.voice.get(vid).Context(); p != "" || w != "" || rt != "/settings" {
		t.Fatalf("context %q %q %q", p, w, rt)
	}

	// another session of the project reuses the chat
	st, vs2 := h.do("POST", "/api/voice/sessions", map[string]any{"projectId": pid}, nil)
	if st != 201 || vs2["chatId"] != chatID {
		t.Fatalf("reuse %d %v", st, vs2)
	}
	// until its conversation is long: then a new one
	d := sess.Chat()
	for i := voiceTurns(d); i < voiceChatTurns; i++ {
		if err := d.Send("turn"); err != nil {
			t.Fatal(err)
		}
		voiceWait(t, "the turn", func() bool { return !d.Status().Working })
	}
	st, vs3 := h.do("POST", "/api/voice/sessions", map[string]any{"projectId": pid}, nil)
	if st != 201 || vs3["chatId"] == chatID {
		t.Fatalf("a long chat is not reused %d %v", st, vs3)
	}
	if _, ok := h.srv.sessions.Get(chatID); !ok {
		t.Fatal("a chat a session uses went")
	}

	// the end
	for _, id := range []string{vid, vs2["id"].(string), vs3["id"].(string)} {
		if st, r := h.do("DELETE", "/api/voice/sessions/"+id, nil, nil); st != 200 {
			t.Fatalf("delete %d %v", st, r)
		}
	}
	if st, r := h.do("DELETE", "/api/voice/sessions/"+vid, nil, nil); st != 404 || r["code"] != "voice_session_not_found" {
		t.Fatalf("delete again %d %v", st, r)
	}
	if st, _ := h.do("POST", "/api/voice/sessions/"+vid+"/turn", map[string]any{"text": "x"}, nil); st != 404 {
		t.Fatalf("turn after the end %d", st)
	}
}

// The voice chat's MCP server has the voice tools and nothing else; an ordinary NextCode chat
// has none of them. A tool's action during a turn goes into the turn and out as an event.
func TestVoiceChatMCP(t *testing.T) {
	h, dir := voiceChatHub(t)
	pid, wid := h.homeWorkspace()
	st, vs := h.do("POST", "/api/voice/sessions", map[string]any{"workspaceId": wid}, nil)
	if st != 201 {
		t.Fatalf("create %d %v", st, vs)
	}
	vid, chatID := vs["id"].(string), vs["chatId"].(string)
	chat, _ := h.srv.sessions.Get(chatID)
	url := strings.TrimSuffix(h.srv.hookURL, "/nb/hook") + "/nb/mcp/"
	if names := toolNames(mcpCall(t, url+chatID, chat.HookToken(), "tools/list", map[string]any{})); !slices.Equal(names, voiceToolOrder) {
		t.Fatalf("the voice chat's tools %v", names)
	}
	res := mcpCall(t, url+chatID, chat.HookToken(), "tools/call", map[string]any{"name": "read_file", "arguments": map[string]any{"path": "x"}})
	if r := res["result"].(map[string]any); r["isError"] != true {
		t.Fatalf("a voice chat reads files: %v", r)
	}

	// an ordinary NextCode chat
	st, nc := h.do("POST", "/api/sessions", map[string]any{"agent": "nextcode", "cwd": dir}, nil)
	if st != 201 {
		t.Fatalf("console %d %v", st, nc)
	}
	ncID := nc["id"].(string)
	h.waitInfo(ncID, "ready", func(in map[string]any) bool { return in["agentState"] == "ready" })
	ncSess, _ := h.srv.sessions.Get(ncID)
	if names := toolNames(mcpCall(t, url+ncID, ncSess.HookToken(), "tools/list", map[string]any{})); !slices.Equal(names, []string{"agent"}) {
		t.Fatalf("a NextCode chat's tools %v", names)
	}
	res = mcpCall(t, url+ncID, ncSess.HookToken(), "tools/call", map[string]any{"name": "open", "arguments": map[string]any{"what": "memory"}})
	if r := res["result"].(map[string]any); r["isError"] != true {
		t.Fatalf("an ordinary chat opens pages: %v", r)
	}

	// during a turn: queued for the reply and published for the browser
	_, events := h.eventsCh("voiceAction")
	v := h.srv.voice.get(vid)
	v.tools.beginTurn()
	res = mcpCall(t, url+chatID, chat.HookToken(), "tools/call", map[string]any{"name": "open", "arguments": map[string]any{"what": "code"}})
	r := res["result"].(map[string]any)
	text := r["content"].([]any)[0].(map[string]any)["text"].(string)
	if r["isError"] == true || !strings.Contains(text, `"url":"/p/`+pid+`/code"`) {
		t.Fatalf("open: %v", r)
	}
	acts := v.tools.endTurn()
	if len(acts) != 1 || acts[0].Kind != "navigate" || acts[0].URL != "/p/"+pid+"/code" {
		t.Fatalf("turn actions %+v", acts)
	}
	timeout := time.After(5 * time.Second)
	for {
		select {
		case e := <-events:
			if e["type"] != "voiceAction" {
				continue
			}
			if e["voiceSessionId"] != vid || e["action"].(map[string]any)["url"] != "/p/"+pid+"/code" {
				t.Fatalf("event %v", e)
			}
			return
		case <-timeout:
			t.Fatal("no voiceAction event")
		}
	}
}

// Talking to a NextCode chat directly: the owner's words go to that chat as said, its reply
// comes back for the ear, and "kembali ke asisten" ends it.
func TestVoiceTalkToChat(t *testing.T) {
	h, _ := voiceChatHub(t)
	_, wid := h.homeWorkspace()
	st, vs := h.do("POST", "/api/voice/sessions", map[string]any{"workspaceId": wid}, nil)
	if st != 201 {
		t.Fatalf("create %d %v", st, vs)
	}
	vid, voiceChat := vs["id"].(string), vs["chatId"].(string)
	st, nc := h.do("POST", "/api/sessions", map[string]any{"agent": "nextcode", "workspaceId": wid, "panel": true}, nil)
	if st != 201 {
		t.Fatalf("nextcode chat %d %v", st, nc)
	}
	chat := nc["id"].(string)
	if st, r := h.do("POST", "/api/voice/sessions/"+vid+"/talk", map[string]any{"sessionId": voiceChat}, nil); st != 404 {
		t.Fatalf("talk to the voice chat %d %v", st, r)
	}
	if st, r := h.do("POST", "/api/voice/sessions/"+vid+"/talk", map[string]any{"sessionId": chat}, nil); st != 200 {
		t.Fatalf("talk %d %v", st, r)
	}
	voiceWait(t, "the chat's driver", func() bool {
		s, ok := h.srv.sessions.Get(chat)
		return ok && s.Chat() != nil
	})
	st, r := h.do("POST", "/api/voice/sessions/"+vid+"/turn", map[string]any{"text": "tolong cek tesnya"}, nil)
	if st != 200 || !strings.Contains(r["reply"].(string), "tolong cek tesnya") {
		t.Fatalf("turn %d %v", st, r)
	}
	sess, _ := h.srv.sessions.Get(chat)
	items, _ := sess.Chat().Items("", 10)
	if len(items) == 0 || items[0].Text != "tolong cek tesnya" {
		t.Fatalf("the chat was told %+v", items)
	}
	st, r = h.do("POST", "/api/voice/sessions/"+vid+"/turn", map[string]any{"text": "Kembali ke asisten ya"}, nil)
	acts, _ := r["actions"].([]any)
	if st != 200 || len(acts) != 1 || acts[0].(map[string]any)["kind"] != "leaveNextcode" {
		t.Fatalf("leave %d %v", st, r)
	}
	if v := h.srv.voice.get(vid); v.Target() != "" {
		t.Fatalf("still talking to %s", v.Target())
	}
}
