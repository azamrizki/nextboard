package nextcode

import (
	"encoding/base64"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestToolOutputImages(t *testing.T) {
	b64 := func(s string) string { return base64.StdEncoding.EncodeToString([]byte(s)) }
	claude := func(mt, data string) map[string]any {
		return map[string]any{"type": "image", "source": map[string]any{"type": "base64", "media_type": mt, "data": data}}
	}
	blocks := []any{
		map[string]any{"type": "text", "text": "shot"},
		claude("image/png", b64("png")),
		// MCP's shape, as Codex passes an MCP tool's result on
		map[string]any{"type": "image", "mimeType": "image/webp", "data": b64("webp")},
		claude("image/svg+xml", b64("<svg/>")), // not a type kept
		claude("image/gif", "not base64!"),
		map[string]any{"type": "image", "source": map[string]any{"type": "url", "url": "https://x/y.png"}},
		claude("image/jpeg", base64.StdEncoding.EncodeToString(make([]byte, maxImageBytes+1))), // too big
		claude("image/jpeg", b64("jpg")),
	}
	raw, _ := json.Marshal(blocks)
	text, imgs := toolOutput(raw)
	if text != "shot[image][image][image][image][image][image][image]" {
		t.Fatalf("text %q", text)
	}
	if len(imgs) != 3 || imgs[0].ext != "png" || string(imgs[0].data) != "png" || imgs[1].ext != "webp" || imgs[2].ext != "jpg" {
		t.Fatalf("images %+v", imgs)
	}

	// at most maxImages of a result are kept
	var many []any
	for range maxImages + 3 {
		many = append(many, claude("image/png", b64("p")))
	}
	raw, _ = json.Marshal(many)
	if text, imgs := toolOutput(raw); len(imgs) != maxImages || strings.Count(text, "[image]") != maxImages+3 {
		t.Fatalf("many: %d images, %q", len(imgs), text)
	}
	if text, imgs := toolOutput(json.RawMessage(`"plain"`)); text != "plain" || imgs != nil {
		t.Fatalf("plain %q %v", text, imgs)
	}
}

func TestImageFileNames(t *testing.T) {
	for id, want := range map[string]string{
		"toolu_01AbC":            "toolu_01AbC-1.png",
		"../../etc/passwd":       "______etc_passwd-1.png",
		"":                       "tool-1.png",
		"call 日本":                "call___-1.png",
		strings.Repeat("a", 300): strings.Repeat("a", 100) + "-1.png",
	} {
		got := imageFile(id, 1, "png")
		if got != want || !ImageName.MatchString(got) {
			t.Errorf("imageFile(%q) = %q, want %q (pattern %v)", id, got, want, ImageName.MatchString(got))
		}
	}
	for _, ext := range []string{"png", "jpg", "gif", "webp"} {
		if !ImageName.MatchString(imageFile("x", maxImages, ext)) {
			t.Errorf("%s does not match", ext)
		}
	}
	for _, bad := range []string{"../a.png", "a.svg", ".png", "a.png/b", "a b.png", strings.Repeat("a", 121) + ".png"} {
		if ImageName.MatchString(bad) {
			t.Errorf("%q matches", bad)
		}
	}
}

func TestToolImagesKeptBesideTheChat(t *testing.T) {
	dir := t.TempDir()
	r := newRig(t, dir, 0)
	_ = r.d.Send("image")
	done := r.until("tool done", func(f Frame) bool { return f.T == FrameItem && f.Item.Tool != nil && f.Item.Tool.Status == ToolDone }).Item
	tool := done.Tool
	if tool.Output != "the page[image][image][image]" || len(tool.Images) != 2 ||
		tool.Images[0] != "toolu_img-1.png" || tool.Images[1] != "toolu_img-2.jpg" {
		t.Fatalf("tool %+v", tool)
	}
	imgDir := filepath.Join(dir, "chat.images")
	if ImagesDir(filepath.Join(dir, "chat.jsonl")) != imgDir {
		t.Fatalf("ImagesDir %q", ImagesDir(filepath.Join(dir, "chat.jsonl")))
	}
	if fi, err := os.Stat(imgDir); err != nil || fi.Mode().Perm() != 0o700 {
		t.Fatalf("folder %v %v", fi, err)
	}
	for _, n := range tool.Images {
		fi, err := os.Stat(filepath.Join(imgDir, n))
		if err != nil || fi.Mode().Perm() != 0o600 {
			t.Fatalf("%s: %v %v", n, fi, err)
		}
	}
	if b, _ := os.ReadFile(filepath.Join(imgDir, "toolu_img-1.png")); string(b) != "\x89PNG\r\n\x1a\nfake" {
		t.Fatalf("png %q", b)
	}
	r.turnEnded()

	// the same result again (a CLI that gives it twice) replaces its files: no more of them
	_ = r.d.Send("image")
	r.turnEnded()
	if files, _ := os.ReadDir(imgDir); len(files) != 2 {
		t.Fatalf("files after the result came again: %v", files)
	}

	// the names come back with the chat after a restart
	r.d.Close()
	d2, err := New(Config{HistoryPath: filepath.Join(dir, "chat.jsonl")})
	if err != nil {
		t.Fatal(err)
	}
	defer d2.Close()
	items, _ := d2.Items("", 0)
	found := false
	for _, it := range items {
		if it.Tool != nil && it.ID == "toolu_img" {
			found = len(it.Tool.Images) == 2 && it.Tool.Images[1] == "toolu_img-2.jpg"
		}
	}
	if !found {
		t.Fatalf("history %+v", items)
	}

}

func TestCodexMCPResultImages(t *testing.T) {
	var it codexItem
	raw := `{"type":"mcpToolCall","id":"call_1","status":"completed","result":{"content":[` +
		`{"type":"text","text":"shot"},{"type":"image","mimeType":"image/png","data":"` + base64.StdEncoding.EncodeToString([]byte("png")) + `"}]}}`
	if err := json.Unmarshal([]byte(raw), &it); err != nil {
		t.Fatal(err)
	}
	text, imgs, failed := codexResult(it)
	if text != "shot[image]" || failed || len(imgs) != 1 || imgs[0].ext != "png" || string(imgs[0].data) != "png" {
		t.Fatalf("%q %v %+v", text, failed, imgs)
	}
}

// A sub-agent's chat is in memory only: its pictures go in the folder it is given, its
// console's own, and with none given none are kept.
func TestSubAgentImagesKeptWithTheConsole(t *testing.T) {
	dir := t.TempDir()
	imgDir := filepath.Join(dir, "console.images")
	r := newRigWith(t, dir, 0, rigOpts{memory: true, images: imgDir})
	_ = r.d.Send("image")
	tool := r.until("tool done", func(f Frame) bool { return f.T == FrameItem && f.Item.Tool != nil && f.Item.Tool.Status == ToolDone }).Item.Tool
	if len(tool.Images) != 2 {
		t.Fatalf("tool %+v", tool)
	}
	for _, n := range tool.Images {
		if _, err := os.Stat(filepath.Join(imgDir, n)); err != nil {
			t.Fatalf("%s: %v", n, err)
		}
	}
	r.turnEnded()

	dir2 := t.TempDir()
	r2 := newRigWith(t, dir2, 0, rigOpts{memory: true})
	_ = r2.d.Send("image")
	tool = r2.until("tool done", func(f Frame) bool { return f.T == FrameItem && f.Item.Tool != nil && f.Item.Tool.Status == ToolDone }).Item.Tool
	if len(tool.Images) != 0 || tool.Output != "the page[image][image][image]" {
		t.Fatalf("memory only, nowhere to keep them: %+v", tool)
	}
	r2.turnEnded()
}
