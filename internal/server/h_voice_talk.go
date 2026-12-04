package server

// Voice assistant: talking to a NextCode chat directly (talk_to_nextcode, docs/API-voice.md §3.4).
// While a session has a target, the owner's turns go to that chat as they said them, and its
// replies come back for the ear; "kembali ke asisten" ends it.

import (
	"net/http"
	"regexp"
	"strings"
	"time"

	"github.com/azamrizki/nextboard/internal/nextcode"
)

const (
	// voiceTalkWait: how long a turn waits for the chat before it says it will tell later.
	voiceTalkWait = 60 * time.Second
	// voiceTalkLater: how long it keeps watching a chat that works on, to say when it is done.
	voiceTalkLater = 30 * time.Minute
)

var voiceLeaveRe = regexp.MustCompile(`(?i)^\W*((kembali|balik)( lagi)? ke asisten|(go )?back to (the )?assistant)\b`)

// handleVoiceTalk sets the chat the owner talks to: {sessionId}, "" = back to the assistant.
func (s *Server) handleVoiceTalk(w http.ResponseWriter, r *http.Request, p *principal) {
	var req struct {
		SessionID string `json:"sessionId"`
	}
	if !decode(w, r, &req) {
		return
	}
	v := s.voiceSessionOf(w, r)
	if v == nil {
		return
	}
	if req.SessionID != "" {
		in, ok := s.sessions.Info(req.SessionID)
		if !ok || !s.isNextCodeInfo(in) || in.Voice {
			writeErrCode(w, http.StatusNotFound, "session_not_found", "there is no such NextCode chat")
			return
		}
	}
	v.SetTarget(req.SessionID)
	writeJSON(w, http.StatusOK, okBody)
}

// voiceTalkTurn is one spoken turn to the session's target chat.
func (s *Server) voiceTalkTurn(w http.ResponseWriter, r *http.Request, v *voiceSession, text string) {
	lang := s.voiceLang()
	leave := voiceClientAction{Kind: "leaveNextcode"}
	if voiceLeaveRe.MatchString(text) {
		v.SetTarget("")
		writeJSON(w, http.StatusOK, map[string]any{"reply": tr(lang, "Kembali ke asisten.", "Back to the assistant."), "actions": []voiceClientAction{leave}})
		return
	}
	tid := v.Target()
	sess, ok := s.sessions.Get(tid)
	var d *nextcode.Driver
	if ok {
		d = sess.Chat()
	}
	if d == nil {
		v.SetTarget("")
		writeJSON(w, http.StatusOK, map[string]any{"reply": tr(lang, "Obrolan itu sudah tidak terbuka. Kembali ke asisten.",
			"That chat is not open any more. Back to the assistant."), "actions": []voiceClientAction{leave}})
		return
	}
	info, _ := s.sessions.Info(tid)
	title := voiceLabel(info)
	if title == "" || title == "NextCode" {
		title = "NextCode"
	}

	_, sub := d.Subscribe()
	defer func() { d.Unsubscribe(sub) }()
	var said string
	if reqs := d.Pending(); len(reqs) > 0 {
		// it asked something: the owner's words are the answer
		res := s.voiceAnswerAgent(r.Context(), v, voiceArgs{Agent: tid, Answer: text})
		if !res.OK {
			writeJSON(w, http.StatusOK, map[string]any{"reply": res.Say, "actions": []voiceClientAction{}})
			return
		}
		said = tr(lang, "Sudah saya jawab.", "Answered.")
	} else if err := sess.SendChat(text); err != nil {
		nextcodeErr(w, err)
		return
	}
	switch voiceWaitChat(r, d, sub, voiceTalkWait) {
	case "gone":
		return
	case "later":
		go s.voiceTalkLater(v, tid, title, d)
		writeJSON(w, http.StatusOK, map[string]any{"reply": strings.TrimSpace(said + " " + tr(lang,
			title+" masih mengerjakannya. Saya kabari kalau sudah selesai.", title+" is still working on it. I will tell you when it is done.")),
			"actions": []voiceClientAction{}})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"reply": strings.TrimSpace(said + " " + s.voiceChatSays(d, lang)), "actions": []voiceClientAction{}})
}

// voiceWaitChat waits until the chat's turn is over or it asks the owner something: "done",
// "later" when it works on past wait, "gone" when the request went away.
func voiceWaitChat(r *http.Request, d *nextcode.Driver, sub *nextcode.Sub, wait time.Duration) string {
	end := time.NewTimer(wait)
	defer end.Stop()
	tick := time.NewTicker(300 * time.Millisecond)
	defer tick.Stop()
	frames := sub.C
	for {
		select {
		case _, ok := <-frames:
			if !ok {
				frames = nil
			}
		case <-tick.C:
		case <-end.C:
			return "later"
		case <-r.Context().Done():
			return "gone"
		}
		if !d.Status().Working || len(d.Pending()) > 0 {
			return "done"
		}
	}
}

// voiceChatSays is what a chat's turn comes to, for the ear: its last reply, and what it asks.
func (s *Server) voiceChatSays(d *nextcode.Driver, lang string) string {
	out := earText(turnReply(d), voiceSayMax)
	if reqs := d.Pending(); len(reqs) > 0 {
		q := requestWords(reqs[0])
		if reqs[0].Kind == nextcode.ReqQuestion {
			out += " " + tr(lang, "Dia bertanya: "+q, "It asks: "+q)
		} else {
			out += " " + tr(lang, "Dia minta izin untuk "+q+". Ya atau tidak?", "It asks to "+q+". Yes or no?")
		}
	}
	if strings.TrimSpace(out) == "" {
		return tr(lang, "Selesai, tanpa jawaban untuk dibacakan.", "Done, with nothing to read out.")
	}
	return strings.TrimSpace(out)
}

// voiceTalkLater tells the owner when a chat that worked on is done, while they still talk to it.
func (s *Server) voiceTalkLater(v *voiceSession, tid, title string, d *nextcode.Driver) {
	end := time.Now().Add(voiceTalkLater)
	for time.Now().Before(end) {
		time.Sleep(time.Second)
		if s.voice.get(v.ID) == nil || v.Target() != tid {
			return
		}
		if d.Status().Working && len(d.Pending()) == 0 {
			continue
		}
		lang := s.voiceLang()
		s.voiceSendAction(v, voiceClientAction{Kind: "say", Text: tr(lang, title+" selesai. ", title+" is done. ") + s.voiceChatSays(d, lang)})
		return
	}
}
