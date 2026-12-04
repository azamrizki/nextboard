package voice

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"mime/multipart"
	"net/http"
	"net/textproto"
	"regexp"
	"strings"
)

// Client calls OpenAI's speech endpoints with one provider's key. The key goes into the
// Authorization header only: errors never carry it.
type Client struct {
	BaseURL string // like https://api.openai.com/v1
	Key     string
	HTTP    *http.Client // nil = http.DefaultClient
}

// APIError is an answer of OpenAI other than a success, with its message for the owner.
type APIError struct {
	Status  int
	Message string
}

func (e *APIError) Error() string { return e.Message }

// Part is one field of a multipart form; a part with a FileName is a file.
type Part struct {
	Name, FileName, ContentType string
	Data                        []byte
}

// Multipart builds a multipart/form-data body and its Content-Type.
func Multipart(parts ...Part) ([]byte, string, error) {
	var buf bytes.Buffer
	mw := multipart.NewWriter(&buf)
	for _, p := range parts {
		h := textproto.MIMEHeader{}
		disp := fmt.Sprintf(`form-data; name="%s"`, quoteEscaper.Replace(p.Name))
		if p.FileName != "" {
			disp += fmt.Sprintf(`; filename="%s"`, quoteEscaper.Replace(p.FileName))
		}
		h.Set("Content-Disposition", disp)
		if p.ContentType != "" {
			h.Set("Content-Type", p.ContentType)
		}
		w, err := mw.CreatePart(h)
		if err != nil {
			return nil, "", err
		}
		if _, err := w.Write(p.Data); err != nil {
			return nil, "", err
		}
	}
	if err := mw.Close(); err != nil {
		return nil, "", err
	}
	return buf.Bytes(), mw.FormDataContentType(), nil
}

var quoteEscaper = strings.NewReplacer("\\", "\\\\", `"`, "\\\"", "\r", "", "\n", "")

// maxAnswer bounds what is read of an answer: an SDP or JSON is small, speech of 600 characters
// well under a megabyte.
const maxAnswer = 16 << 20

func (c *Client) do(ctx context.Context, path, contentType string, body []byte) ([]byte, http.Header, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, strings.TrimRight(c.BaseURL, "/")+path, bytes.NewReader(body))
	if err != nil {
		return nil, nil, err
	}
	req.Header.Set("Authorization", "Bearer "+c.Key)
	req.Header.Set("Content-Type", contentType)
	hc := c.HTTP
	if hc == nil {
		hc = http.DefaultClient
	}
	resp, err := hc.Do(req)
	if err != nil {
		return nil, nil, &APIError{Status: http.StatusBadGateway, Message: c.redact("OpenAI did not answer: " + err.Error())}
	}
	defer resp.Body.Close()
	b, err := io.ReadAll(io.LimitReader(resp.Body, maxAnswer))
	if err != nil {
		return nil, nil, &APIError{Status: http.StatusBadGateway, Message: c.redact("OpenAI's answer was cut: " + err.Error())}
	}
	if resp.StatusCode < 200 || resp.StatusCode > 299 {
		return nil, nil, &APIError{Status: resp.StatusCode, Message: c.redact(upstreamMessage(resp.StatusCode, b))}
	}
	return b, resp.Header, nil
}

// upstreamMessage is OpenAI's own error message, or its status.
func upstreamMessage(status int, b []byte) string {
	var e struct {
		Error json.RawMessage `json:"error"`
	}
	msg := ""
	if json.Unmarshal(b, &e) == nil && len(e.Error) > 0 {
		var o struct {
			Message string `json:"message"`
		}
		if json.Unmarshal(e.Error, &o) == nil {
			msg = o.Message
		} else {
			_ = json.Unmarshal(e.Error, &msg)
		}
	}
	msg = strings.TrimSpace(msg)
	if msg == "" {
		msg = fmt.Sprintf("%d %s", status, http.StatusText(status))
	}
	if len(msg) > 400 {
		msg = msg[:400] + "…"
	}
	return "OpenAI: " + msg
}

var keyRe = regexp.MustCompile(`sk-[A-Za-z0-9_*\-]{4,}`)

// redact takes any key out of a message: the provider's own, and anything that looks like one
// (OpenAI names a wrong key, masked, in its error).
func (c *Client) redact(s string) string {
	if c.Key != "" {
		s = strings.ReplaceAll(s, c.Key, "[key]")
	}
	return keyRe.ReplaceAllString(s, "sk-…")
}

// RealtimeCall opens a Realtime call (POST /realtime/calls) for the browser's SDP offer with the
// session's configuration, and gives OpenAI's SDP answer and the call's id (from Location, may be "").
func (c *Client) RealtimeCall(ctx context.Context, offer string, session any) (answer, callID string, err error) {
	sj, err := json.Marshal(session)
	if err != nil {
		return "", "", err
	}
	body, ct, err := Multipart(
		Part{Name: "sdp", ContentType: "application/sdp", Data: []byte(offer)},
		Part{Name: "session", ContentType: "application/json", Data: sj},
	)
	if err != nil {
		return "", "", err
	}
	b, h, err := c.do(ctx, "/realtime/calls", ct, body)
	if err != nil {
		return "", "", err
	}
	if loc := h.Get("Location"); loc != "" {
		callID = loc[strings.LastIndex(loc, "/")+1:]
	}
	if !strings.HasPrefix(strings.TrimSpace(string(b)), "v=") {
		return "", "", &APIError{Status: http.StatusBadGateway, Message: "OpenAI did not answer with an SDP"}
	}
	return string(b), callID, nil
}

// LiveSession opens a GPT-Live session (POST /live/sessions) and gives its SDP answer and id.
func (c *Client) LiveSession(ctx context.Context, model, instructions, offer string) (answer, id string, err error) {
	req := map[string]any{
		"session":   map[string]any{"model": model, "instructions": instructions, "delegation": map[string]string{"type": "client"}},
		"transport": map[string]string{"type": "webrtc", "sdp": offer},
	}
	body, _ := json.Marshal(req)
	b, _, err := c.do(ctx, "/live/sessions", "application/json", body)
	if err != nil {
		return "", "", err
	}
	var out struct {
		Session struct {
			ID string `json:"id"`
		} `json:"session"`
		Transport struct {
			SDP string `json:"sdp"`
		} `json:"transport"`
	}
	if err := json.Unmarshal(b, &out); err != nil || out.Transport.SDP == "" {
		return "", "", &APIError{Status: http.StatusBadGateway, Message: "OpenAI did not answer with an SDP"}
	}
	return out.Transport.SDP, out.Session.ID, nil
}

// Transcribe turns a recording into text (POST /audio/transcriptions).
func (c *Client) Transcribe(ctx context.Context, audio []byte, fileName, model, language string) (string, error) {
	parts := []Part{
		{Name: "file", FileName: fileName, ContentType: "audio/wav", Data: audio},
		{Name: "model", Data: []byte(model)},
		{Name: "response_format", Data: []byte("json")},
	}
	if language != "" {
		parts = append(parts, Part{Name: "language", Data: []byte(language)})
	}
	body, ct, err := Multipart(parts...)
	if err != nil {
		return "", err
	}
	b, _, err := c.do(ctx, "/audio/transcriptions", ct, body)
	if err != nil {
		return "", err
	}
	var out struct {
		Text string `json:"text"`
	}
	if err := json.Unmarshal(b, &out); err != nil {
		return "", &APIError{Status: http.StatusBadGateway, Message: "OpenAI's transcription could not be read"}
	}
	return strings.TrimSpace(out.Text), nil
}

// SpeechRequest is POST /audio/speech.
type SpeechRequest struct {
	Model          string `json:"model"`
	Voice          string `json:"voice"`
	Input          string `json:"input"`
	Instructions   string `json:"instructions,omitempty"`
	ResponseFormat string `json:"response_format,omitempty"`
}

// Speech says text (POST /audio/speech) and gives the audio.
func (c *Client) Speech(ctx context.Context, r SpeechRequest) ([]byte, error) {
	body, _ := json.Marshal(r)
	b, _, err := c.do(ctx, "/audio/speech", "application/json", body)
	if err != nil {
		return nil, err
	}
	if len(b) == 0 {
		return nil, &APIError{Status: http.StatusBadGateway, Message: "OpenAI answered without audio"}
	}
	return b, nil
}
