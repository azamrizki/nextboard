package nextcode

import (
	"encoding/base64"
	"log"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
)

// Pictures a tool returns (a screenshot, an image file read): the chat keeps "[image]" in the
// tool's output and the picture itself in a file beside the chat, <chat>.images/<name>, whose
// name the tool lists (Tool.Images). The folder goes with the console.

// Limits of the pictures kept.
const (
	maxImages     = 8        // per tool result; the rest are left out
	maxImageBytes = 10 << 20 // decoded, each
)

// imageExts are the media types kept, by the extension of their file.
var imageExts = map[string]string{"image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp"}

// ImageTypes are the Content-Types of the kept pictures, by extension.
var ImageTypes = map[string]string{"png": "image/png", "jpg": "image/jpeg", "gif": "image/gif", "webp": "image/webp"}

// ImageName is what a kept picture's name looks like; anything else is no picture of the chat.
var ImageName = regexp.MustCompile(`^[A-Za-z0-9_-]{1,120}\.(png|jpg|gif|webp)$`)

// ImagesDir is the folder of a chat's pictures, beside its history file.
func ImagesDir(historyPath string) string {
	return strings.TrimSuffix(historyPath, ".jsonl") + ".images"
}

// toolImage is a picture of a tool result, decoded.
type toolImage struct {
	ext  string
	data []byte
}

// imageBlock is an image content block: Claude's ({"source": {"type": "base64", "media_type",
// "data"}}) or MCP's ({"data", "mimeType"}), as Codex passes an MCP tool's result on.
type imageBlock struct {
	Source *struct {
		Type      string `json:"type"`
		MediaType string `json:"media_type"`
		Data      string `json:"data"`
	} `json:"source"`
	Data     string `json:"data"`
	MimeType string `json:"mimeType"`
}

// decode is the block's picture; false for a type not kept, one too big, or bad data.
func (b imageBlock) decode() (toolImage, bool) {
	mt, data := b.MimeType, b.Data
	if s := b.Source; s != nil {
		if s.Type != "base64" {
			return toolImage{}, false
		}
		mt, data = s.MediaType, s.Data
	}
	ext, ok := imageExts[strings.ToLower(strings.TrimSpace(mt))]
	if !ok || data == "" || base64.StdEncoding.DecodedLen(len(data)) > maxImageBytes+3 {
		return toolImage{}, false
	}
	raw, err := base64.StdEncoding.DecodeString(data)
	if err != nil || len(raw) == 0 || len(raw) > maxImageBytes {
		return toolImage{}, false
	}
	return toolImage{ext: ext, data: raw}, true
}

// imageFile is the name of the n-th picture (from 1) of tool call id.
func imageFile(id string, n int, ext string) string {
	var b strings.Builder
	for _, r := range id {
		if r < 0x80 && (r == '_' || r == '-' || r >= '0' && r <= '9' || r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z') {
			b.WriteRune(r)
		} else {
			b.WriteByte('_')
		}
	}
	s := b.String()
	if len(s) > 100 {
		s = s[:100]
	}
	if s == "" {
		s = "tool"
	}
	return s + "-" + strconv.Itoa(n) + "." + ext
}

// saveImages writes the pictures of tool call id into dir and returns their names. A name is
// the same every time, so a result the CLI gives again replaces its files rather than adding.
func saveImages(dir, id string, imgs []toolImage) []string {
	if dir == "" || len(imgs) == 0 {
		return nil
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		log.Printf("nextcode images: %v", err)
		return nil
	}
	var names []string
	for i, img := range imgs {
		name := imageFile(id, i+1, img.ext)
		if err := writeImage(dir, name, img.data); err != nil {
			log.Printf("nextcode images: %v", err)
			continue
		}
		names = append(names, name)
	}
	return names
}

// writeImage writes a file whole: a view reading it meanwhile gets the old one or the new one.
func writeImage(dir, name string, data []byte) error {
	f, err := os.CreateTemp(dir, ".tmp-*")
	if err != nil {
		return err
	}
	_, err = f.Write(data)
	if cerr := f.Close(); err == nil {
		err = cerr
	}
	if err == nil {
		err = os.Rename(f.Name(), filepath.Join(dir, name))
	}
	if err != nil {
		_ = os.Remove(f.Name())
	}
	return err
}
