package server

import (
	"encoding/json"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// the pictures a tool of a NextCode chat returned are served from the chat's folder, and go with it
func TestNextCodeImages(t *testing.T) {
	h := newTestHub(t)
	h.setup()
	dir := t.TempDir()
	bin := filepath.Join(dir, "claude")
	if err := os.WriteFile(bin, []byte(fakeNextCodeCLI), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("FAKE_DIR", dir)
	if st, r := h.do("PATCH", "/api/settings", map[string]any{"agents": map[string]any{"paths": map[string]any{"local": map[string]any{"claude": bin}}}}, nil); st != 200 {
		t.Fatalf("settings %d %v", st, r)
	}
	st, in := h.do("POST", "/api/sessions", map[string]any{"agent": "nextcode", "cwd": dir}, nil)
	if st != 201 {
		t.Fatalf("create %d %v", st, in)
	}
	id := in["id"].(string)
	h.waitInfo(id, "ready", func(in map[string]any) bool { return in["agentState"] == "ready" && in["status"] == "running" })

	imgs := h.srv.sessions.ChatImagesDir(id)
	if imgs != h.srv.st.Path("nextcode", id+".images") {
		t.Fatalf("folder %q", imgs)
	}
	if err := os.MkdirAll(imgs, 0o700); err != nil {
		t.Fatal(err)
	}
	png := []byte("\x89PNG\r\n\x1a\nfake")
	if err := os.WriteFile(filepath.Join(imgs, "toolu_1-1.png"), png, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(imgs, "toolu_1-2.webp"), []byte("RIFFxxxxWEBP"), 0o600); err != nil {
		t.Fatal(err)
	}

	code, raw, hd := h.doRaw("GET", "/api/sessions/"+id+"/nextcode/images/toolu_1-1.png", "", nil)
	if code != 200 || string(raw) != string(png) {
		t.Fatalf("image %d %q", code, raw)
	}
	if hd.Get("Content-Type") != "image/png" || hd.Get("X-Content-Type-Options") != "nosniff" ||
		hd.Get("Content-Security-Policy") != "sandbox" || hd.Get("Cache-Control") != "private, max-age=31536000, immutable" {
		t.Fatalf("headers %v", hd)
	}
	if _, _, hd := h.doRaw("GET", "/api/sessions/"+id+"/nextcode/images/toolu_1-2.webp", "", nil); hd.Get("Content-Type") != "image/webp" {
		t.Fatalf("webp %v", hd)
	}

	// only a name the hub gives, in this chat's folder
	secret := h.srv.st.Path("nextcode", "secret.png")
	if err := os.WriteFile(secret, []byte("rahasia"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(secret, filepath.Join(imgs, "link-1.png")); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"none-1.png", "link-1.png", "..%2Fsecret.png", "toolu_1-1.svg", ".png", "a%20b.png"} {
		code, raw, _ := h.doRaw("GET", "/api/sessions/"+id+"/nextcode/images/"+name, "", nil)
		if code != 404 || strings.Contains(string(raw), "rahasia") {
			t.Errorf("%s: %d %q", name, code, raw)
		}
	}
	if code, _, _ := h.doRaw("GET", "/api/sessions/nope/nextcode/images/toolu_1-1.png", "", nil); code != 404 {
		t.Errorf("unknown console: %d", code)
	}
	shellSt, shell := h.do("POST", "/api/sessions", map[string]any{"agent": "shell", "cwd": dir}, nil)
	if shellSt != 201 {
		t.Fatalf("shell %d %v", shellSt, shell)
	}
	sid := shell["id"].(string)
	t.Cleanup(func() { h.do("DELETE", "/api/sessions/"+sid, nil, nil) })
	code, raw, _ = h.doRaw("GET", "/api/sessions/"+sid+"/nextcode/images/toolu_1-1.png", "", nil)
	var e map[string]any
	_ = json.Unmarshal(raw, &e)
	if code != 409 || e["code"] != "not_nextcode" {
		t.Errorf("terminal console: %d %s", code, raw)
	}
	anon := &testHub{t: t, srv: h.srv, ts: h.ts, c: h.ts.Client()}
	if code, _, _ := anon.doRaw("GET", "/api/sessions/"+id+"/nextcode/images/toolu_1-1.png", "", nil); code != 401 {
		t.Errorf("signed out: %d", code)
	}

	// the folder goes with the console
	if st, r := h.do("DELETE", "/api/sessions/"+id, nil, nil); st != 200 && st != 204 {
		t.Fatalf("delete %d %v", st, r)
	}
	if _, err := os.Stat(imgs); !os.IsNotExist(err) {
		t.Fatalf("pictures left: %v", err)
	}
}

// a console's own pasted files are served for its chat, from This PC's paste folder only
func TestSessionAttachRaw(t *testing.T) {
	h := newTestHub(t)
	h.setup()
	dir := t.TempDir()
	st, s := h.do("POST", "/api/sessions", map[string]any{"machineId": "local", "preset": "shell", "cols": 80, "rows": 24, "cwd": dir}, nil)
	if st != 201 {
		t.Fatalf("create session: %d %v", st, s)
	}
	id := s["id"].(string)
	t.Cleanup(func() { h.do("DELETE", "/api/sessions/"+id, nil, nil) })

	png := []byte("\x89PNG\r\n\x1a\nnot really")
	code, raw, _ := h.doRaw("POST", "/api/sessions/"+id+"/attach?name="+url.QueryEscape("my shot.png"), "image/png", png)
	if code != 200 {
		t.Fatalf("attach: %d %s", code, raw)
	}
	var a map[string]any
	_ = json.Unmarshal(raw, &a)
	name := filepath.Base(a["path"].(string))
	if name != "my-shot.png" {
		t.Fatalf("path %v", a)
	}
	code, raw, hd := h.doRaw("GET", "/api/sessions/"+id+"/attach/"+name, "", nil)
	if code != 200 || string(raw) != string(png) {
		t.Fatalf("read: %d %q", code, raw)
	}
	if hd.Get("Content-Type") != "image/png" || hd.Get("Content-Security-Policy") != "sandbox" {
		t.Errorf("headers: %v", hd)
	}
	if code, raw, _ := h.doRaw("POST", "/api/sessions/"+id+"/attach?name=x.html", "text/html", []byte("<script>alert(1)</script>")); code != 200 {
		t.Fatalf("attach html: %d %s", code, raw)
	}
	if _, _, hd := h.doRaw("GET", "/api/sessions/"+id+"/attach/x.html", "", nil); hd.Get("Content-Security-Policy") != "sandbox" {
		t.Errorf("html without sandbox: %v", hd)
	}

	folder := h.srv.st.Path("attachments", id)
	secret := filepath.Join(h.srv.st.Dir, "secret.txt")
	if err := os.WriteFile(secret, []byte("rahasia"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(secret, filepath.Join(folder, "link.txt")); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"link.txt", "none.png", "..%2F..%2Fsecret.txt", "..%2F..%2Fauth.json", ".env", "a%20b.png"} {
		code, raw, _ := h.doRaw("GET", "/api/sessions/"+id+"/attach/"+name, "", nil)
		if code != 404 || strings.Contains(string(raw), "rahasia") {
			t.Errorf("%s: %d %q", name, code, raw)
		}
	}
	if code, _, _ := h.doRaw("GET", "/api/sessions/nope/attach/my-shot.png", "", nil); code != 404 {
		t.Errorf("unknown console: %d", code)
	}
	anon := &testHub{t: t, srv: h.srv, ts: h.ts, c: h.ts.Client()}
	if code, _, _ := anon.doRaw("GET", "/api/sessions/"+id+"/attach/"+name, "", nil); code != 401 {
		t.Errorf("signed out: %d", code)
	}
}
