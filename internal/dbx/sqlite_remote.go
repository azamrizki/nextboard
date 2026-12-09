package dbx

import (
	"bufio"
	"bytes"
	"context"
	"crypto/rand"
	"database/sql"
	"database/sql/driver"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/azamrizki/nextboard/internal/machine"
	"golang.org/x/crypto/ssh"
)

// A SQLite file on a server is read with the server's own sqlite3 command line, over SSH: each
// statement is one run of sqlite3, the SQL on its stdin, nothing copied. That is a database/sql
// driver, so the engine's code works the same on it, with these limits:
//
//   - a transaction cannot stay open between runs: BEGIN in the editor is refused. A dangerous
//     statement held for Commit or Roll back runs once inside BEGIN … ROLLBACK to count its rows,
//     then again inside BEGIN … COMMIT when committed.
//   - grid edits run as one sqlite3, all in BEGIN … COMMIT, each UPDATE or DELETE checked to
//     change one row (see apply).
//   - parameters are written into the SQL as literals.
//   - sqlite3 reads a line starting with "." as one of its own commands: SQL with such a line is
//     refused. sqlite3 3.37 and newer runs in safe mode (no .shell, readfile, writefile, ATTACH);
//     older ones have those functions refused here.

// liteProc is sqlite3 (or the shell that starts it) running on a server.
type liteProc struct {
	stdin  io.WriteCloser
	stdout io.Reader
	stderr func() string
	stop   func()
	done   <-chan struct{}
}

// liteStart starts a POSIX shell script on the server.
type liteStart func(ctx context.Context, script string) (*liteProc, error)

// machineStart runs on a machine of the hub, over the SSH it keeps.
func machineStart(h machine.Host) liteStart {
	return func(_ context.Context, script string) (*liteProc, error) {
		p, err := machine.StartPipe(h, machine.ExecSpec{Script: script})
		if errors.Is(err, machine.ErrNotConnected) {
			return nil, errors.New("the machine is not connected: connect it in Machines first")
		}
		if err != nil {
			return nil, err
		}
		return &liteProc{stdin: p.Stdin, stdout: p.Stdout, stderr: p.StderrTail, stop: p.Stop, done: p.Done()}, nil
	}
}

// tunnelStart runs on the last server of an SSH tunnel.
func tunnelStart(t *tunnel) liteStart {
	return func(ctx context.Context, script string) (*liteProc, error) {
		if !t.alive() {
			return nil, errors.New("the SSH tunnel is down")
		}
		t.touch()
		s, err := liteSession(ctx, t.last())
		if err != nil {
			return nil, err
		}
		stdin, err := s.StdinPipe()
		if err != nil {
			s.Close()
			return nil, err
		}
		stdout, err := s.StdoutPipe()
		if err != nil {
			s.Close()
			return nil, err
		}
		tail := &liteTail{}
		s.Stderr = tail
		if err := s.Start("/bin/sh -c " + machine.Quote(script)); err != nil {
			s.Close()
			return nil, err
		}
		done := make(chan struct{})
		go func() {
			_ = s.Wait()
			close(done)
			t.touch()
		}()
		// a signal first (servers that take them end sqlite3 at once), then the channel closes
		stop := func() {
			_ = s.Signal(ssh.SIGKILL)
			_ = s.Close()
		}
		return &liteProc{stdin: stdin, stdout: stdout, stderr: tail.String, stop: stop, done: done}, nil
	}
}

// liteSession opens a channel, asking again while the server refuses one (its MaxSessions are
// in use) for up to 15 s.
func liteSession(ctx context.Context, c *ssh.Client) (*ssh.Session, error) {
	stop := time.Now().Add(15 * time.Second)
	delay := 20 * time.Millisecond
	for {
		s, err := c.NewSession()
		if err == nil {
			return s, nil
		}
		var refused *ssh.OpenChannelError
		if !errors.As(err, &refused) || time.Now().Add(delay).After(stop) {
			return nil, err
		}
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-time.After(delay):
		}
		delay = min(delay*2, 250*time.Millisecond)
	}
}

// liteTail keeps the end of what sqlite3 wrote to stderr.
type liteTail struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (t *liteTail) Write(p []byte) (int, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.b.Write(p)
	if over := t.b.Len() - 8<<10; over > 0 {
		t.b.Next(over)
	}
	return len(p), nil
}

func (t *liteTail) String() string {
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.b.String()
}

// ---- the file on the server --------------------------------------------------------------------

// liteMinor is the oldest sqlite3 taken (3.22: .mode quote as read here); liteSafeMinor the first
// with -safe.
const (
	liteMinor     = 22
	liteSafeMinor = 37
	// liteRuns bounds the sqlite3 running at once for a connection: a server takes about 10
	// channels on one SSH connection.
	liteRuns = 4
)

// liteRemote is a SQLite file on a server and how to run sqlite3 there.
type liteRemote struct {
	start    liteStart
	file     string // as the connection names it
	readOnly bool
	fk       bool
	sem      chan struct{}

	mu     sync.Mutex
	probed bool
	safe   bool
	cli    string // sqlite3's version, "3.45.1"
}

func newLiteRemote(c Connection, start liteStart) *liteRemote {
	return &liteRemote{start: start, file: c.File, readOnly: c.Security.ReadOnly, fk: On(c.ForeignKeys), sem: make(chan struct{}, liteRuns)}
}

// shellPath writes the file for the shell: ~ stays the home folder.
func (r *liteRemote) shellPath() string {
	switch {
	case r.file == "~":
		return `"$HOME"`
	case strings.HasPrefix(r.file, "~/"):
		return `"$HOME"/` + machine.Quote(r.file[2:])
	}
	return machine.Quote(r.file)
}

// prelude checks there is sqlite3 and the file before anything runs; it says what is wrong on
// stderr.
func (r *liteRemote) prelude() string {
	f := r.shellPath()
	return "command -v sqlite3 >/dev/null 2>&1 || { echo '#nb:nosqlite3' >&2; exit 127; }\n" +
		"[ -f " + f + " ] || { echo '#nb:nofile' >&2; exit 2; }\n" +
		"[ -r " + f + " ] || { echo '#nb:noread' >&2; exit 2; }\n"
}

// probe learns sqlite3's version once.
func (r *liteRemote) probe(ctx context.Context) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.probed {
		return nil
	}
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	p, err := r.start(ctx, r.prelude()+"echo \"#nb:version $(sqlite3 -version)\"\n")
	if err != nil {
		return err
	}
	defer p.stop()
	_ = p.stdin.Close()
	stop := context.AfterFunc(ctx, p.stop)
	defer stop()
	out, _ := io.ReadAll(io.LimitReader(p.stdout, 64<<10))
	var v string
	for _, l := range strings.Split(string(out), "\n") {
		if rest, ok := strings.CutPrefix(strings.TrimSpace(l), "#nb:version "); ok {
			v = strings.Fields(rest + " ")[0]
		}
	}
	if v == "" {
		select {
		case <-p.done:
		case <-time.After(3 * time.Second):
		}
		if ctx.Err() != nil {
			return errors.New("sqlite3 did not answer on the server")
		}
		return r.error(p.stderr(), errors.New("sqlite3 did not answer on the server"))
	}
	parts := strings.Split(v, ".")
	minor := -1
	if len(parts) > 1 && parts[0] == "3" {
		minor, _ = strconv.Atoi(parts[1])
	}
	if minor < liteMinor {
		return fmt.Errorf("the server's sqlite3 is %s: 3.%d or newer is needed", v, liteMinor)
	}
	r.cli, r.safe, r.probed = v, minor >= liteSafeMinor, true
	return nil
}

var (
	liteErrLine = regexp.MustCompile(`^(Parse error|Runtime error|Error)( near line \d+)?: `)
	liteErrCode = regexp.MustCompile(` \(\d+\)$`)
)

// error turns what sqlite3 (or the prelude) wrote to stderr into the error to show; fallback
// when it wrote nothing.
func (r *liteRemote) error(stderr string, fallback error) error {
	var last string
	for _, l := range strings.Split(stderr, "\n") {
		l = strings.TrimRight(l, "\r")
		switch strings.TrimSpace(l) {
		case "#nb:nosqlite3":
			return errors.New("sqlite3 is not installed on the server")
		case "#nb:nofile":
			return fmt.Errorf("%s: no such file on the server", r.file)
		case "#nb:noread":
			return fmt.Errorf("%s: the SSH user may not read it", r.file)
		}
		if liteErrLine.MatchString(l) || last == "" && strings.TrimSpace(l) != "" {
			last = l
		}
	}
	if last == "" {
		return fallback
	}
	last = liteErrCode.ReplaceAllString(liteErrLine.ReplaceAllString(last, ""), "")
	return errors.New(strings.TrimSpace(last))
}

// guard refuses SQL sqlite3 would not read as one statement of SQL.
func (r *liteRemote) guard(q string) error {
	if strings.ContainsRune(q, 0) {
		return invalid("SQL with a NUL byte cannot go to sqlite3")
	}
	for _, l := range strings.Split(q, "\n") {
		if strings.HasPrefix(strings.TrimLeft(l, " \t\r"), ".") {
			return invalid("over SSH a line of SQL cannot start with \".\": sqlite3 would take it for one of its commands")
		}
	}
	if !liteClosed(q) {
		return invalid("the SQL has a quote, a name or a comment that does not close")
	}
	if r.safe {
		return nil
	}
	ws := words(q, lexFor(SQLite))
	for i, w := range ws {
		switch w.text {
		case "ATTACH", "DETACH":
			return invalid("%s is refused with the server's sqlite3 %s (3.%d or newer runs safely)", w.text, r.cli, liteSafeMinor)
		case "READFILE", "WRITEFILE", "EDIT", "FSDIR", "LOAD_EXTENSION", "ZIPFILE":
			if rest := strings.TrimLeft(q[w.pos+len(w.raw):], " \t\r\n"); strings.HasPrefix(rest, "(") {
				return invalid("%s() is refused with the server's sqlite3 %s (3.%d or newer runs safely)", strings.ToLower(w.text), r.cli, liteSafeMinor)
			}
		case "INTO":
			if ws[0].text == "VACUUM" && i > 0 {
				return invalid("VACUUM INTO is refused with the server's sqlite3 %s (3.%d or newer runs safely)", r.cli, liteSafeMinor)
			}
		}
	}
	return nil
}

// liteClosed says every quote, name and comment of the SQL closes.
func liteClosed(s string) bool {
	for i := 0; i < len(s); {
		c := s[i]
		switch {
		case c == '\'' || c == '"' || c == '`':
			j := i + 1
			for {
				k := strings.IndexByte(s[j:], c)
				if k < 0 {
					return false
				}
				j += k + 1
				if j < len(s) && s[j] == c {
					j++
					continue
				}
				break
			}
			i = j
		case c == '[':
			k := strings.IndexByte(s[i:], ']')
			if k < 0 {
				return false
			}
			i += k + 1
		case c == '-' && i+1 < len(s) && s[i+1] == '-':
			i = skipLine(s, i)
		case c == '/' && i+1 < len(s) && s[i+1] == '*':
			k := strings.Index(s[i+2:], "*/")
			if k < 0 {
				return false
			}
			i += k + 4
		default:
			i++
		}
	}
	return true
}

// inline writes the arguments into the SQL in place of its ? parameters.
func liteInline(q string, args []driver.NamedValue) (string, error) {
	if len(args) == 0 {
		return q, nil
	}
	var b strings.Builder
	n := 0
	for i := 0; i < len(q); {
		c := q[i]
		j := i + 1
		switch {
		case c == '\'' || c == '"' || c == '`':
			j = skipQuoted(q, i, c, false)
		case c == '[':
			j = skipBracket(q, i)
		case c == '-' && i+1 < len(q) && q[i+1] == '-':
			j = skipLine(q, i)
		case c == '/' && i+1 < len(q) && q[i+1] == '*':
			if k := strings.Index(q[i+2:], "*/"); k >= 0 {
				j = i + k + 4
			} else {
				j = len(q)
			}
		case c == '?':
			if n >= len(args) {
				return "", errors.New("more ? than arguments")
			}
			b.WriteString(liteLit(args[n].Value))
			n++
			i++
			continue
		}
		b.WriteString(q[i:j])
		i = j
	}
	if n != len(args) {
		return "", fmt.Errorf("%d arguments for %d ?", len(args), n)
	}
	return b.String(), nil
}

// liteLit writes a value as a SQLite literal, as a bound value would be stored. Text with a line
// break goes as hex, so no line of it can start a sqlite3 command.
func liteLit(v any) string {
	switch x := v.(type) {
	case nil:
		return "NULL"
	case bool:
		if x {
			return "1"
		}
		return "0"
	case int64:
		return strconv.FormatInt(x, 10)
	case int:
		return strconv.Itoa(x)
	case float64:
		s := strconv.FormatFloat(x, 'g', -1, 64)
		switch {
		case s == "NaN":
			return "NULL"
		case s == "+Inf":
			return "9e999"
		case s == "-Inf":
			return "-9e999"
		case !strings.ContainsAny(s, ".e"):
			s += ".0"
		}
		return s
	case []byte:
		return "X'" + hex.EncodeToString(x) + "'"
	case string:
		return liteText(x)
	case time.Time:
		return liteText(x.Format("2006-01-02 15:04:05.999999999-07:00"))
	}
	return liteText(fmt.Sprint(v))
}

func liteText(s string) string {
	if strings.ContainsAny(s, "\n\r\x00") {
		return "CAST(X'" + hex.EncodeToString([]byte(s)) + "' AS TEXT)"
	}
	return "'" + strings.ReplaceAll(s, "'", "''") + "'"
}

// ---- one run of sqlite3 --------------------------------------------------------------------------

// liteStep is one statement of a run; label names the output it gives (or "" for none read).
type liteStep struct {
	label string
	sql   string
	// soft: an error here does not stop the run (and is not the run's error)
	soft bool
}

// liteRun reads what one sqlite3 writes: rows in quote mode (with a header), between the
// markers that start each labelled step.
type liteRun struct {
	r       *liteRemote
	p       *liteProc
	out     *bufio.Reader
	mark    string
	held    string // a marker read ahead: the start of the next section
	ended   bool
	err     error
	ctx     context.Context
	unwatch func() bool
	once    sync.Once
}

// run starts sqlite3 with the steps; the caller reads the sections and closes it.
func (r *liteRemote) run(ctx context.Context, steps []liteStep, readOnly bool) (*liteRun, error) {
	if err := r.probe(ctx); err != nil {
		return nil, err
	}
	select {
	case r.sem <- struct{}{}:
	case <-ctx.Done():
		return nil, ctx.Err()
	}
	var nonce [8]byte
	_, _ = rand.Read(nonce[:])
	mark := "#nb" + hex.EncodeToString(nonce[:]) + " "
	var in strings.Builder
	in.WriteString(".bail on\n.timeout 5000\n.headers on\n.mode quote\n")
	if r.fk {
		in.WriteString("PRAGMA foreign_keys = ON;\n")
	} else {
		in.WriteString("PRAGMA foreign_keys = OFF;\n")
	}
	if readOnly {
		in.WriteString("PRAGMA query_only = 1;\n")
	}
	in.WriteString(".print " + mark + "start\n")
	for _, s := range steps {
		if s.label != "" {
			in.WriteString(".print " + mark + s.label + "\n")
		}
		if s.soft {
			in.WriteString(".bail off\n")
		}
		in.WriteString(s.sql + "\n;\n")
		if s.soft {
			in.WriteString(".bail on\n")
		}
	}
	in.WriteString(".print " + mark + "end\n")
	args := []string{"sqlite3", "-batch", "-init", "/dev/null"}
	if r.safe {
		args = append(args, "-safe")
	}
	if r.readOnly {
		args = append(args, "-readonly")
	}
	script := r.prelude() + "exec " + machine.Join(args...) + " " + r.shellPath() + "\n"
	p, err := r.start(ctx, script)
	if err != nil {
		<-r.sem
		return nil, err
	}
	go func() {
		_, _ = io.WriteString(p.stdin, in.String())
		_ = p.stdin.Close()
	}()
	run := &liteRun{r: r, p: p, out: bufio.NewReaderSize(p.stdout, 64<<10), mark: mark, ctx: ctx}
	run.unwatch = context.AfterFunc(ctx, p.stop)
	// anything a login shell printed comes before the start
	for {
		line, err := run.out.ReadString('\n')
		if strings.TrimSuffix(line, "\n") == mark+"start" {
			break
		}
		if err != nil {
			e := run.fail(err)
			run.close()
			return nil, e
		}
	}
	return run, nil
}

// close stops sqlite3 if it still runs and frees its place.
func (run *liteRun) close() {
	run.once.Do(func() {
		run.unwatch()
		if !run.ended {
			run.p.stop()
		}
		<-run.r.sem
	})
}

// fail says why the output ended early: what sqlite3 wrote to stderr, or that it was stopped.
func (run *liteRun) fail(err error) error {
	if run.err != nil {
		return run.err
	}
	select {
	case <-run.p.done:
	case <-time.After(3 * time.Second):
	}
	switch {
	case run.ctx.Err() != nil:
		run.err = run.ctx.Err()
	case errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF):
		run.err = run.r.error(run.p.stderr(), errors.New("sqlite3 stopped without a word"))
	default:
		run.err = err
	}
	return run.err
}

// next reads a marker (its label) or a row.
func (run *liteRun) next() (string, []any, error) {
	if run.err != nil {
		return "", nil, run.err
	}
	if l := run.held; l != "" {
		run.held = ""
		return l, nil, nil
	}
	b, err := run.out.Peek(1)
	if err != nil {
		return "", nil, run.fail(err)
	}
	if b[0] == '#' {
		line, err := run.out.ReadString('\n')
		if err != nil {
			return "", nil, run.fail(err)
		}
		label, ok := strings.CutPrefix(strings.TrimSuffix(line, "\n"), run.mark)
		if !ok {
			run.err = fmt.Errorf("sqlite3 wrote what was not expected: %.80q", line)
			return "", nil, run.err
		}
		return label, nil, nil
	}
	row, err := readQuoteRow(run.out)
	if err != nil {
		return "", nil, run.fail(err)
	}
	return "", row, nil
}

// to moves to the section label, skipping what comes before it.
func (run *liteRun) to(label string) error {
	for {
		l, _, err := run.next()
		if err != nil {
			return err
		}
		if l == label {
			return nil
		}
	}
}

// row gives the next row of the section; nil at its end.
func (run *liteRun) row() ([]any, error) {
	if run.held != "" {
		return nil, nil
	}
	l, row, err := run.next()
	if err != nil {
		return nil, err
	}
	if row == nil {
		run.held = l
	}
	return row, nil
}

// section gives the rows of the section label, without its header.
func (run *liteRun) section(label string) ([][]any, error) {
	if err := run.to(label); err != nil {
		return nil, err
	}
	var out [][]any
	head := true
	for {
		row, err := run.row()
		if err != nil || row == nil {
			return out, err
		}
		if !head {
			out = append(out, row)
		}
		head = false
	}
}

// finish reads to the end: the run went well.
func (run *liteRun) finish() error {
	if run.ended {
		return nil
	}
	if err := run.to("end"); err != nil {
		return err
	}
	run.ended = true
	return nil
}

// readQuoteRow reads one line of .mode quote: NULL, numbers, 'text' and X'blob', by commas.
func readQuoteRow(br *bufio.Reader) ([]any, error) {
	var row []any
	for {
		c, err := br.ReadByte()
		if err != nil {
			return nil, err
		}
		var v any
		switch {
		case c == '\'':
			s, err := readQuoted(br)
			if err != nil {
				return nil, err
			}
			v = s
		case (c == 'X' || c == 'x') && peekIs(br, '\''):
			_, _ = br.ReadByte()
			s, err := readQuoted(br)
			if err != nil {
				return nil, err
			}
			if v, err = hex.DecodeString(s); err != nil {
				return nil, err
			}
		default:
			_ = br.UnreadByte()
			var tok strings.Builder
			for {
				c, err := br.ReadByte()
				if err != nil {
					return nil, err
				}
				if c == ',' || c == '\n' {
					_ = br.UnreadByte()
					break
				}
				tok.WriteByte(c)
			}
			v = liteNumber(tok.String())
		}
		row = append(row, v)
		c, err = br.ReadByte()
		if err != nil {
			return nil, err
		}
		if c == '\n' {
			return row, nil
		}
		if c != ',' {
			return nil, fmt.Errorf("sqlite3 wrote a row that could not be read (%q)", c)
		}
	}
}

func peekIs(br *bufio.Reader, c byte) bool {
	b, err := br.Peek(1)
	return err == nil && b[0] == c
}

// readQuoted reads the rest of a quoted value: two quotes in a row are one.
func readQuoted(br *bufio.Reader) (string, error) {
	var b strings.Builder
	for {
		s, err := br.ReadString('\'')
		if err != nil {
			return "", err
		}
		b.WriteString(s[:len(s)-1])
		if !peekIs(br, '\'') {
			return b.String(), nil
		}
		_, _ = br.ReadByte()
		b.WriteByte('\'')
	}
}

// liteNumber reads a bare value: NULL, an integer, a real, or else the text itself.
func liteNumber(s string) any {
	if s == "NULL" {
		return nil
	}
	if n, err := strconv.ParseInt(s, 10, 64); err == nil {
		return n
	}
	if f, err := strconv.ParseFloat(s, 64); err == nil {
		return f
	}
	return s
}

// ---- statements --------------------------------------------------------------------------------

// selects says a statement may stand as a view, so its columns can be learnt without rows.
func selects(q string) bool {
	ws := words(q, lexFor(SQLite))
	return len(ws) > 0 && (ws[0].text == "SELECT" || ws[0].text == "WITH" || ws[0].text == "VALUES")
}

// query runs a statement that gives rows; pre are writes of the transaction that come first
// (in BEGIN … ROLLBACK).
func (r *liteRemote) query(ctx context.Context, q string, readOnly bool, pre []string) (*liteRows, error) {
	if err := r.guard(q); err != nil {
		return nil, err
	}
	var steps []liteStep
	view := ""
	if selects(q) {
		// a temporary view names the columns, even of no rows (sqlite3 writes no header then)
		var b [6]byte
		_, _ = rand.Read(b[:])
		view = "nb_cols_" + hex.EncodeToString(b[:])
		steps = append(steps,
			liteStep{sql: "CREATE TEMP VIEW " + view + " AS " + q, soft: true},
			liteStep{label: "cols", sql: "SELECT name FROM pragma_table_info('" + view + "')", soft: true},
			liteStep{sql: "DROP VIEW IF EXISTS temp." + view, soft: true})
	}
	if readOnly {
		steps = append(steps, liteStep{sql: "PRAGMA query_only = 1"})
	}
	if len(pre) > 0 {
		steps = append(steps, liteStep{sql: "BEGIN"})
		for _, s := range pre {
			steps = append(steps, liteStep{sql: s})
		}
	}
	steps = append(steps, liteStep{label: "q", sql: q})
	run, err := r.run(ctx, steps, false)
	if err != nil {
		return nil, err
	}
	rows := &liteRows{run: run}
	if view != "" {
		cols, err := run.section("cols")
		if err != nil {
			run.close()
			return nil, err
		}
		for _, c := range cols {
			if len(c) == 1 {
				rows.cols = append(rows.cols, fmt.Sprint(c[0]))
			}
		}
	}
	if err := run.to("q"); err != nil {
		run.close()
		return nil, err
	}
	head, err := run.row()
	if err != nil {
		run.close()
		return nil, err
	}
	if head != nil {
		rows.cols = rows.cols[:0]
		for _, h := range head {
			rows.cols = append(rows.cols, fmt.Sprint(h))
		}
	}
	return rows, nil
}

// exec runs a statement and says how many rows it changed; pre as in query.
func (r *liteRemote) exec(ctx context.Context, q string, readOnly bool, pre []string, dry bool) (driver.Result, error) {
	if err := r.guard(q); err != nil {
		return nil, err
	}
	var steps []liteStep
	if readOnly {
		steps = append(steps, liteStep{sql: "PRAGMA query_only = 1"})
	}
	if dry || len(pre) > 0 {
		steps = append(steps, liteStep{sql: "BEGIN"})
		for _, s := range pre {
			steps = append(steps, liteStep{sql: s})
		}
	}
	steps = append(steps,
		liteStep{label: "t0", sql: "SELECT total_changes()"},
		liteStep{label: "x", sql: q},
		liteStep{label: "n", sql: "SELECT changes(), total_changes(), last_insert_rowid()"})
	if dry || len(pre) > 0 {
		steps = append(steps, liteStep{sql: "ROLLBACK"})
	}
	run, err := r.run(ctx, steps, false)
	if err != nil {
		return nil, err
	}
	defer run.close()
	t0, err := run.section("t0")
	if err != nil {
		return nil, err
	}
	n, err := run.section("n")
	if err != nil {
		return nil, err
	}
	if err := run.finish(); err != nil {
		return nil, err
	}
	res := liteResult{}
	if len(n) == 1 && len(n[0]) == 3 && len(t0) == 1 && len(t0[0]) == 1 {
		if n[0][1] != t0[0][0] {
			res.n, _ = n[0][0].(int64)
		}
		res.id, _ = n[0][2].(int64)
	}
	return res, nil
}

// commit runs a transaction's writes again, for good.
func (r *liteRemote) commit(writes []string) error {
	if len(writes) == 0 {
		return nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Minute)
	defer cancel()
	steps := []liteStep{{sql: "BEGIN"}}
	for _, s := range writes {
		steps = append(steps, liteStep{sql: s})
	}
	steps = append(steps, liteStep{sql: "COMMIT"})
	run, err := r.run(ctx, steps, false)
	if err != nil {
		return err
	}
	defer run.close()
	return run.finish()
}

// apply runs grid edits as one sqlite3, in BEGIN … COMMIT. After each UPDATE or DELETE, a
// statement that fails unless changes() is 1 stops sqlite3 (-bail) before the COMMIT, so
// nothing is changed.
func (r *liteRemote) apply(ctx context.Context, bs []built, shown []string) ([]int64, error) {
	steps := []liteStep{{sql: "BEGIN"}}
	for i, b := range bs {
		q, err := liteInline(b.sql, liteArgs(b.args))
		if err != nil {
			return nil, err
		}
		if err := r.guard(q); err != nil {
			return nil, err
		}
		steps = append(steps, liteStep{label: fmt.Sprintf("x%d", i), sql: q}, liteStep{label: fmt.Sprintf("n%d", i), sql: "SELECT changes()"})
		if !strings.HasPrefix(b.sql, "INSERT") {
			// abs() of the smallest integer is an error: "integer overflow"
			steps = append(steps, liteStep{label: fmt.Sprintf("k%d", i), sql: "SELECT CASE changes() WHEN 1 THEN 1 ELSE abs(-9223372036854775807 - 1) END"})
		}
	}
	steps = append(steps, liteStep{sql: "COMMIT"})
	run, err := r.run(ctx, steps, false)
	if err != nil {
		return nil, err
	}
	defer run.close()
	var out []int64
	for i, b := range bs {
		if err := run.to(fmt.Sprintf("x%d", i)); err != nil {
			return nil, err
		}
		rows, err := run.section(fmt.Sprintf("n%d", i))
		if err != nil {
			return nil, fmt.Errorf("%s: %w", shown[i], err)
		}
		var n int64 = -1
		if len(rows) == 1 && len(rows[0]) == 1 {
			n, _ = rows[0][0].(int64)
		}
		if !strings.HasPrefix(b.sql, "INSERT") && n != 1 {
			return nil, fmt.Errorf("%s would change %d rows, not 1: nothing was changed", shown[i], n)
		}
		out = append(out, n)
	}
	if err := run.finish(); err != nil {
		return nil, err
	}
	return out, nil
}

func liteArgs(args []any) []driver.NamedValue {
	out := make([]driver.NamedValue, len(args))
	for i, a := range args {
		out[i] = driver.NamedValue{Ordinal: i + 1, Value: a}
	}
	return out
}

// ---- database/sql ------------------------------------------------------------------------------

type liteResult struct{ n, id int64 }

func (r liteResult) LastInsertId() (int64, error) { return r.id, nil }
func (r liteResult) RowsAffected() (int64, error) { return r.n, nil }

type liteRows struct {
	run  *liteRun
	cols []string
	done bool
}

func (rs *liteRows) Columns() []string { return rs.cols }

func (rs *liteRows) Close() error {
	rs.run.close()
	return nil
}

func (rs *liteRows) Next(dest []driver.Value) error {
	if rs.done {
		return io.EOF
	}
	row, err := rs.run.row()
	if err != nil {
		return err
	}
	if row == nil {
		rs.done = true
		if err := rs.run.finish(); err != nil {
			return err
		}
		return io.EOF
	}
	for i := range dest {
		dest[i] = nil
		if i < len(row) {
			dest[i] = row[i]
		}
	}
	return nil
}

type liteSSHConnector struct{ r *liteRemote }

func (c liteSSHConnector) Connect(ctx context.Context) (driver.Conn, error) {
	if err := c.r.probe(ctx); err != nil {
		return nil, err
	}
	return &liteSSHConn{r: c.r}, nil
}

func (c liteSSHConnector) Driver() driver.Driver { return liteSSHDriver{} }

type liteSSHDriver struct{}

func (liteSSHDriver) Open(string) (driver.Conn, error) {
	return nil, errors.New("open it through its connector")
}

// liteSSHConn is a connection of the pool: it holds nothing on the server, only a transaction's
// writes until they are committed.
type liteSSHConn struct {
	r  *liteRemote
	tx *liteSSHTx
}

type liteSSHTx struct {
	c        *liteSSHConn
	readOnly bool
	writes   []string
}

func (t *liteSSHTx) Commit() error {
	t.c.tx = nil
	return t.c.r.commit(t.writes)
}

func (t *liteSSHTx) Rollback() error {
	t.c.tx = nil
	return nil
}

func (c *liteSSHConn) Prepare(q string) (driver.Stmt, error) { return &liteSSHStmt{c: c, q: q}, nil }
func (c *liteSSHConn) Close() error                          { return nil }
func (c *liteSSHConn) Begin() (driver.Tx, error) {
	return c.BeginTx(context.Background(), driver.TxOptions{})
}

func (c *liteSSHConn) BeginTx(_ context.Context, opts driver.TxOptions) (driver.Tx, error) {
	c.tx = &liteSSHTx{c: c, readOnly: opts.ReadOnly}
	return c.tx, nil
}

// CheckNamedValue takes every value: it is written into the SQL.
func (c *liteSSHConn) CheckNamedValue(*driver.NamedValue) error { return nil }

func (c *liteSSHConn) QueryContext(ctx context.Context, q string, args []driver.NamedValue) (driver.Rows, error) {
	q, err := liteInline(q, args)
	if err != nil {
		return nil, err
	}
	var pre []string
	ro := false
	if c.tx != nil {
		pre, ro = c.tx.writes, c.tx.readOnly
	}
	rows, err := c.r.query(ctx, q, ro, pre)
	if err == nil && c.tx != nil && !ro && Classify(q, SQLite).Writes() {
		// … RETURNING: it ran in BEGIN … ROLLBACK, kept for the commit
		c.tx.writes = append(c.tx.writes, q)
	}
	return rows, err
}

func (c *liteSSHConn) ExecContext(ctx context.Context, q string, args []driver.NamedValue) (driver.Result, error) {
	q, err := liteInline(q, args)
	if err != nil {
		return nil, err
	}
	if c.tx == nil {
		return c.r.exec(ctx, q, false, nil, false)
	}
	if c.tx.readOnly {
		return c.r.exec(ctx, q, true, nil, false)
	}
	// in a transaction: run it in BEGIN … ROLLBACK to count, keep it for the commit
	res, err := c.r.exec(ctx, q, false, c.tx.writes, true)
	if err == nil {
		c.tx.writes = append(c.tx.writes, q)
	}
	return res, err
}

type liteSSHStmt struct {
	c *liteSSHConn
	q string
}

func (s *liteSSHStmt) Close() error  { return nil }
func (s *liteSSHStmt) NumInput() int { return -1 }

func (s *liteSSHStmt) Exec(args []driver.Value) (driver.Result, error) {
	return s.c.ExecContext(context.Background(), s.q, named(args))
}

func (s *liteSSHStmt) Query(args []driver.Value) (driver.Rows, error) {
	return s.c.QueryContext(context.Background(), s.q, named(args))
}

func named(args []driver.Value) []driver.NamedValue {
	out := make([]driver.NamedValue, len(args))
	for i, a := range args {
		out[i] = driver.NamedValue{Ordinal: i + 1, Value: a}
	}
	return out
}

// newRemoteSQLite opens a file on a server: sqlite3 there is found and the file read once.
func newRemoteSQLite(ctx context.Context, c Connection, start liteStart, st *Store) (*sqlEngine, error) {
	r := newLiteRemote(c, start)
	timeout := time.Duration(c.Reach.TimeoutSec) * time.Second
	if timeout == 0 {
		timeout = 15 * time.Second
	}
	db := sql.OpenDB(liteSSHConnector{r})
	e, err := startSQLEngine(ctx, c, db, timeout, st)
	if err != nil {
		return nil, err
	}
	e.remote = r
	e.ver += " · sqlite3 " + r.cli + " on the server"
	return e, nil
}
