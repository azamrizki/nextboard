package server

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"strings"
	"time"
	"unicode"

	"github.com/azamrizki/nextboard/internal/machine"
	"github.com/azamrizki/nextboard/internal/session"
)

// Files pasted into a console or an order (docs/API-studio.md §7.9). A console
// gets them on the machine it runs on, an order on This PC, where agents run.
// The hub picks the place: nobody chooses a path here, so there is nothing to
// aim at the hub's private files or at the project. On This PC they stay a week
// in the hub's folder, because a resumed conversation may still point at them.
// On a server the folder lives in /tmp and goes with its console (owner decision
// #2): one fixed path per console, created only as a real folder of the user's,
// so that nothing has to be remembered for a hub that crashed. The folder carries
// the hubId (nb-paste-<uid>-<hubId>-<console>) and the sweep matches only its own:
// a server shared by several hubs holds the others' consoles' folders too. The
// folders of before hubIds (nb-paste-<uid>-<console>) are left for /tmp to expire.

const (
	attachKeep    = 7 * 24 * time.Hour
	attachNameMax = 80
	attachTimeout = 2 * time.Minute
	attachSweep   = 20 * time.Second
)

// defaultAttachRoot is the parent of a server's paste folders.
const defaultAttachRoot = "/tmp"

// attachID limits what a fixed folder name may hold: it goes into a script.
var attachID = regexp.MustCompile(`^[A-Za-z0-9_-]+$`)

// attachName is the last part of what the browser calls the file, in characters
// no shell or CLI needs quoted, never starting like a dotfile or an option.
func attachName(name string) string {
	var b strings.Builder
	for _, r := range path.Base(strings.ReplaceAll(name, `\`, "/")) {
		if unicode.IsLetter(r) || unicode.IsDigit(r) || r == '.' || r == '_' || r == '-' {
			b.WriteRune(r)
		} else {
			b.WriteByte('-')
		}
	}
	out := []rune(strings.TrimLeft(b.String(), ".-"))
	if len(out) > attachNameMax {
		ext := []rune(path.Ext(string(out)))
		if len(ext) >= attachNameMax/2 {
			ext = nil
		}
		out = append(out[:attachNameMax-len(ext):attachNameMax-len(ext)], ext...)
	}
	if len(out) == 0 {
		return "pasted"
	}
	return string(out)
}

// attachPrefix is what follows nb-paste-<uid>- in the folders of the hub with
// this hubId ("" = a hub without one: the legacy names).
func attachPrefix(hubID string) string {
	if hubID == "" {
		return ""
	}
	return hubID + "-"
}

// attachMakeScript prints the console's folder, made private when it is new. A
// link or someone else's folder at that path is refused.
func attachMakeScript(root, hubID, id string) string {
	return `u=$(id -u) || exit 125; d=` + machine.Quote(root) + `/nb-paste-$u-` + attachPrefix(hubID) + id + `; ` +
		`if [ -L "$d" ]; then exit 124; fi; ` +
		`if [ -e "$d" ]; then { [ -d "$d" ] && [ -O "$d" ]; } || exit 124; else mkdir -m 700 -- "$d" || exit 125; fi; ` +
		`echo "$d"`
}

// attachSweepScript removes the user's real paste folders of this hub's consoles
// not in live. Only its own names: nb-paste-<uid>-<hubId>-*. A hub without a hubId
// sweeps only legacy console names (s_…), never a folder that carries a hubId.
func attachSweepScript(root, hubID string, live []string) string {
	// the first name is no console: an empty pattern is no valid shell
	pattern := strings.Join(append([]string{"nb-none"}, live...), "|")
	own := attachPrefix(hubID)
	glob, mine := own+"*", "*"
	if own == "" {
		glob, mine = "s_*", "s_*"
	}
	return `u=$(id -u) || exit 125; for d in ` + machine.Quote(root) + `/nb-paste-$u-` + glob + `; do ` +
		`if [ -L "$d" ] || [ ! -d "$d" ] || [ ! -O "$d" ]; then continue; fi; ` +
		`case "${d##*/nb-paste-$u-` + own + `}" in ` + pattern + `) ;; ` + mine + `) rm -rf -- "$d";; esac; done`
}

// attachDir is the folder for key on h, made when needed.
func (s *Server) attachDir(ctx context.Context, h machine.Host, key string) (string, error) {
	if !attachID.MatchString(key) {
		return "", errors.New("invalid id")
	}
	if h.ID() == machine.LocalID {
		dir := s.st.Path("attachments", key)
		return dir, os.MkdirAll(dir, 0o700)
	}
	res, err := machine.Exec(ctx, h, machine.ExecSpec{Script: attachMakeScript(s.attachRoot, s.hubID(), key), MaxOutput: 4 << 10})
	if err != nil {
		return "", err
	}
	if res.ExitCode != 0 {
		return "", fmt.Errorf("cannot make a temporary folder on %s (code %d)", h.Info().Name, res.ExitCode)
	}
	return strings.TrimSpace(string(res.Stdout)), nil
}

// attachMaxBytes bounds one pasted file, as the body limit of its route does.
const attachMaxBytes = 20 << 20

// attachTo stores the request body in key's folder on h.
func (s *Server) attachTo(w http.ResponseWriter, r *http.Request, h machine.Host, key string) {
	f, size, ok := s.spool(w, r, attachMaxBytes)
	if !ok {
		return
	}
	defer dropSpool(f)
	if size == 0 {
		writeErr(w, http.StatusBadRequest, "empty file")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), attachTimeout)
	defer cancel()
	dir, err := s.attachDir(ctx, h, key)
	if err != nil {
		fsErr(w, err)
		return
	}
	st, err := h.WriteFrom(ctx, path.Join(dir, attachName(r.URL.Query().Get("name"))), f, machine.WriteOptions{Unique: true})
	if err != nil {
		fsErr(w, err)
		return
	}
	s.sweepAttachments(time.Now())
	writeJSON(w, http.StatusOK, st)
}

func (s *Server) handleSessionAttach(w http.ResponseWriter, r *http.Request, p *principal) {
	id := r.PathValue("id")
	in, ok := s.sessions.Info(id)
	if !ok {
		writeErr(w, http.StatusNotFound, session.ErrNotFound.Error())
		return
	}
	h, ok := s.machines.Host(in.MachineID)
	if !ok {
		writeErr(w, http.StatusNotFound, machine.ErrNotFound.Error())
		return
	}
	s.attachTo(w, r, h, id)
}

func (s *Server) handleProjectAttach(w http.ResponseWriter, r *http.Request, p *principal) {
	id := r.PathValue("id")
	if _, ok := s.projects.Get(id); !ok {
		writeErrCode(w, http.StatusNotFound, "project_not_found", "project not found")
		return
	}
	h, ok := s.machines.Host(machine.LocalID)
	if !ok {
		writeErr(w, http.StatusNotFound, machine.ErrNotFound.Error())
		return
	}
	s.attachTo(w, r, h, "project-"+id)
}

// handleProjectAttachRaw serves a file pasted into an order, for the thread. The file
// API stays closed to the hub's folder, so this opens one name in one project's paste
// folder and nothing else. It holds what the user pasted, so like fs/raw it never runs
// on the hub's origin.
func (s *Server) handleProjectAttachRaw(w http.ResponseWriter, r *http.Request, p *principal) {
	id := r.PathValue("id")
	if _, ok := s.projects.Get(id); !ok {
		writeErrCode(w, http.StatusNotFound, "project_not_found", "project not found")
		return
	}
	s.serveAttachment(w, r, "project-"+id)
}

// handleSessionAttachRaw serves a file pasted into a console (POST /api/sessions/{id}/attach),
// for its chat: one name in the console's paste folder on This PC, as handleProjectAttachRaw
// does. A console on a server keeps its files there, and nothing of them is served here.
func (s *Server) handleSessionAttachRaw(w http.ResponseWriter, r *http.Request, p *principal) {
	id := r.PathValue("id")
	if _, ok := s.sessions.Info(id); !ok {
		writeErr(w, http.StatusNotFound, session.ErrNotFound.Error())
		return
	}
	s.serveAttachment(w, r, id)
}

// serveAttachment serves the file {name} of This PC's paste folder key, and nothing else.
func (s *Server) serveAttachment(w http.ResponseWriter, r *http.Request, key string) {
	name := r.PathValue("name")
	notFound := func() { writeErr(w, http.StatusNotFound, "file not found") }
	if !attachID.MatchString(key) || name != attachName(name) {
		notFound()
		return
	}
	f, err := os.OpenInRoot(s.st.Path("attachments", key), name)
	if err != nil {
		notFound()
		return
	}
	defer f.Close()
	fi, err := f.Stat()
	if err != nil || !fi.Mode().IsRegular() {
		notFound()
		return
	}
	head := make([]byte, 8<<10)
	n, _ := io.ReadFull(f, head)
	if _, err := f.Seek(0, io.SeekStart); err != nil {
		notFound()
		return
	}
	ct := rawContentType(name, head[:n])
	hd := w.Header()
	hd.Set("Content-Type", ct)
	hd.Set("Content-Security-Policy", "sandbox")
	if ct == "application/octet-stream" {
		hd.Set("Content-Disposition", "attachment")
	}
	http.ServeContent(w, r, name, fi.ModTime(), f)
}

// sweepAttachments removes what This PC kept long enough.
func (s *Server) sweepAttachments(now time.Time) {
	root := s.st.Path("attachments")
	dirs, err := os.ReadDir(root)
	if err != nil {
		return
	}
	for _, d := range dirs {
		dir := filepath.Join(root, d.Name())
		files, err := os.ReadDir(dir)
		if err != nil {
			continue
		}
		left := len(files)
		for _, f := range files {
			if fi, err := f.Info(); err == nil && now.Sub(fi.ModTime()) > attachKeep && os.Remove(filepath.Join(dir, f.Name())) == nil {
				left--
			}
		}
		if left == 0 {
			_ = os.Remove(dir)
		}
	}
}

// sweepRemoteAttachments removes the paste folders on a server whose console is
// gone, also those of a console deleted while the server was out of reach.
func (s *Server) sweepRemoteAttachments(machineID string) {
	h, ok := s.machines.Host(machineID)
	if !ok || machineID == machine.LocalID || !h.Connected() {
		return
	}
	var live []string
	for _, in := range s.sessions.List() {
		if in.MachineID == machineID && attachID.MatchString(in.ID) {
			live = append(live, in.ID)
		}
	}
	ctx, cancel := context.WithTimeout(context.Background(), attachSweep)
	defer cancel()
	if res, err := machine.Exec(ctx, h, machine.ExecSpec{Script: attachSweepScript(s.attachRoot, s.hubID(), live), MaxOutput: 4 << 10}); err != nil || res.ExitCode > 1 {
		log.Printf("paste folders on %s: %v", machineID, err)
	}
}

// orderAttachments gives a console that works on a server the files pasted into an order for
// it (SPEC "order attachments for a console on a server are sent to that server too"): each file
// of This PC the text names (<data>/attachments/project-<id>/<name>) is copied into the console's
// paste folder on that server, and the text names the copy next to the original. A CLI there
// that cannot read This PC (Codex, OpenCode) reads the copy with the hub's tools; Claude Code
// still opens the original, an image too. A file that cannot be copied keeps only its own path.
func (s *Server) orderAttachments(sid, text string) string {
	if !strings.Contains(text, "/attachments/project-") {
		return text
	}
	sess, ok := s.sessions.Get(sid)
	if !ok {
		return text
	}
	sp := sess.Spec()
	target := sp.RemoteMachineID
	if target == "" {
		target = sp.MachineID
	}
	if target == "" || target == machine.LocalID {
		return text
	}
	h, ok := s.machines.Host(target)
	if !ok {
		return text
	}
	root := s.st.Path("attachments")
	re := regexp.MustCompile(regexp.QuoteMeta(root) + `/project-([A-Za-z0-9_-]+)/([^\s/]+)`)
	ctx, cancel := context.WithTimeout(context.Background(), attachTimeout)
	defer cancel()
	dir := ""
	done := map[string]string{}
	return re.ReplaceAllStringFunc(text, func(m string) string {
		if c, ok := done[m]; ok {
			return c
		}
		done[m] = m
		sub := re.FindStringSubmatch(m)
		if len(sub) != 3 || sub[2] != attachName(sub[2]) {
			return m
		}
		f, err := os.OpenInRoot(filepath.Join(root, "project-"+sub[1]), sub[2])
		if err != nil {
			return m
		}
		defer f.Close()
		if fi, err := f.Stat(); err != nil || !fi.Mode().IsRegular() || fi.Size() > attachMaxBytes {
			return m
		}
		if dir == "" {
			if dir, err = s.attachDir(ctx, h, sid); err != nil {
				log.Printf("attachments for %s on %s: %v", sid, target, err)
				dir = ""
				return m
			}
		}
		st, err := h.WriteFrom(ctx, path.Join(dir, sub[2]), f, machine.WriteOptions{Unique: true})
		if err != nil {
			log.Printf("attachment for %s on %s: %v", sid, target, err)
			return m
		}
		done[m] = fmt.Sprintf("%s (a copy on %s: %s)", m, h.Info().Name, st.Path)
		return done[m]
	})
}

// setupAttachments hooks the cleanup up to consoles going and servers coming.
func (s *Server) setupAttachments() {
	s.attachRoot = defaultAttachRoot
	if s.deliver != nil {
		s.deliver.Prepare = s.orderAttachments
	}
	s.sweepAttachments(time.Now())
	onRemove := s.sessions.OnRemove
	s.sessions.OnRemove = func(sp session.Spec) {
		s.bg.consoleGone(sp.ID)
		if onRemove != nil {
			onRemove(sp)
		}
		if sp.MachineID == machine.LocalID {
			_ = os.RemoveAll(s.st.Path("attachments", sp.ID))
			return
		}
		go s.sweepRemoteAttachments(sp.MachineID)
	}
	onConnect := s.machines.OnConnect
	s.machines.OnConnect = func(id string) {
		if onConnect != nil {
			onConnect(id)
		}
		go s.sweepRemoteAttachments(id)
	}
}
