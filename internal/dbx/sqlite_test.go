package dbx

import (
	"bytes"
	"context"
	"database/sql"
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/azamrizki/nextboard/internal/machine"
)

const liteShop = `CREATE TABLE users (id integer primary key autoincrement not null, name varchar(80) not null, email varchar(255) unique, city text);
CREATE TABLE orders (id integer primary key autoincrement not null, user_id integer not null, "status" varchar check ("status" in ('pending', 'paid', 'it''s')) not null default 'pending', total numeric, note text, data blob, created_at datetime, foreign key("user_id") references "users"("id") on delete cascade);
CREATE INDEX orders_status ON orders (status);
CREATE TABLE tags (a text, b text, PRIMARY KEY (a, b)) WITHOUT ROWID;
CREATE VIEW paid AS SELECT * FROM orders WHERE status = 'paid';
CREATE TRIGGER orders_note AFTER INSERT ON orders WHEN new.note = 'trigger' BEGIN UPDATE orders SET note = 'fired' WHERE id = new.id; END;
INSERT INTO users (name, email, city) VALUES ('Ani', 'ani@example.com', 'Jakarta'), ('Budi', NULL, 'Bandung');
INSERT INTO orders (user_id, status, total, note, data) VALUES (1, 'paid', 249000, 'a;b', X'00ff41'), (1, 'pending', 89.5, '50% off', NULL), (2, 'paid', 1120000, 'line1
line2', NULL)`

// liteFile makes the shop in a new file.
func liteFile(t *testing.T) string {
	t.Helper()
	f := filepath.Join(t.TempDir(), "shop.sqlite")
	if err := os.WriteFile(f, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	e := liteLocal(t, f, Security{})
	mustRun(t, e, liteShop)
	return f
}

func liteConn(t *testing.T, f string, sec Security) Connection {
	t.Helper()
	c := Connection{ID: "db_lite", Name: "shop", Driver: SQLite, File: f}
	if err := normalize(&c); err != nil {
		t.Fatal(err)
	}
	c.Security = sec
	return c
}

func liteLocal(t *testing.T, f string, sec Security) *sqlEngine {
	t.Helper()
	e, err := newSQLEngine(context.Background(), liteConn(t, f, sec), "", nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(e.close)
	return e
}

// shellStart runs the script with /bin/sh on This PC, as the server's shell would.
func shellStart(env ...string) liteStart {
	return func(_ context.Context, script string) (*liteProc, error) {
		cmd := exec.Command("/bin/sh", "-c", script)
		cmd.Env = append(os.Environ(), env...)
		stdin, err := cmd.StdinPipe()
		if err != nil {
			return nil, err
		}
		pr, pw := io.Pipe()
		cmd.Stdout = pw
		tail := &liteTail{}
		cmd.Stderr = tail
		if err := cmd.Start(); err != nil {
			return nil, err
		}
		done := make(chan struct{})
		go func() {
			_ = cmd.Wait()
			pw.Close()
			close(done)
		}()
		return &liteProc{stdin: stdin, stdout: pr, stderr: tail.String, stop: func() { _ = cmd.Process.Kill() }, done: done}, nil
	}
}

func needSQLite3(t *testing.T) {
	t.Helper()
	if _, err := exec.LookPath("sqlite3"); err != nil {
		t.Skip("no sqlite3 here")
	}
}

func liteCLI(t *testing.T, f string, sec Security, start liteStart) *sqlEngine {
	t.Helper()
	e, err := newRemoteSQLite(context.Background(), liteConn(t, f, sec), start, nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(e.close)
	return e
}

// liteEngines are the same file opened in the hub and through sqlite3 (when there is one).
func liteEngines(t *testing.T, f string, sec Security) map[string]*sqlEngine {
	out := map[string]*sqlEngine{"local": liteLocal(t, f, sec)}
	if _, err := exec.LookPath("sqlite3"); err == nil {
		out["sqlite3"] = liteCLI(t, f, sec, shellStart())
	}
	return out
}

func TestSQLiteSchemaAndTables(t *testing.T) {
	f := liteFile(t)
	for name, e := range liteEngines(t, f, Security{}) {
		t.Run(name, func(t *testing.T) {
			testLiteSchema(t, e)
		})
	}
}

func testLiteSchema(t *testing.T, e *sqlEngine) {
	ctx := context.Background()
	if !strings.HasPrefix(e.Version(), "SQLite 3.") {
		t.Errorf("version %q", e.Version())
	}
	sc, err := e.Schema(ctx, "")
	if err != nil {
		t.Fatal(err)
	}
	var names []string
	for _, o := range sc.Tables {
		names = append(names, o.Name)
		if o.Name == "orders" && o.Rows != 3 {
			t.Errorf("orders ≈%d rows", o.Rows)
		}
	}
	if strings.Join(names, ",") != "orders,tags,users" || len(sc.Views) != 1 || sc.Views[0].Name != "paid" || len(sc.Routines) != 0 {
		t.Fatalf("schema %+v", sc)
	}
	if sc.Current != "main" || strings.Join(sc.Databases, ",") != "main" {
		t.Errorf("databases %q %q", sc.Databases, sc.Current)
	}
	dbs, err := e.Databases(ctx)
	if err != nil || len(dbs) != 1 || dbs[0].Name != "main" || dbs[0].Tables != 3 || dbs[0].Bytes <= 0 {
		t.Errorf("databases %+v %v", dbs, err)
	}

	ti, err := e.Table(ctx, "main", "orders")
	if err != nil {
		t.Fatal(err)
	}
	col := map[string]Column{}
	for _, c := range ti.Columns {
		col[c.Name] = c
	}
	if c := col["id"]; c.Key != "PRI" || c.Extra != "auto_increment" || c.Nullable || c.Type != "INTEGER" {
		t.Errorf("id %+v", c)
	}
	if c := col["status"]; strings.Join(c.Values, "|") != "pending|paid|it's" || c.ValuesFrom != "check" || c.Nullable || c.Default == nil || *c.Default != "'pending'" || c.Key != "MUL" {
		t.Errorf("status (Laravel's enum) %+v", c)
	}
	if c := col["created_at"]; c.Type != "datetime" || !c.Nullable || c.Values != nil {
		t.Errorf("created_at %+v", c)
	}
	if strings.Join(ti.PrimaryKey, ",") != "id" || ti.Rows != 3 {
		t.Errorf("key %v rows %d", ti.PrimaryKey, ti.Rows)
	}
	if len(ti.ForeignKeys) != 1 || ti.ForeignKeys[0].RefTable != "users" || ti.ForeignKeys[0].Columns[0] != "user_id" || ti.ForeignKeys[0].RefCols[0] != "id" {
		t.Errorf("fks %+v", ti.ForeignKeys)
	}
	var ix []string
	for _, i := range ti.Indexes {
		ix = append(ix, i.Name)
	}
	if strings.Join(ix, ",") != "PRIMARY,orders_status" {
		t.Errorf("indexes %v", ix)
	}
	if !strings.Contains(ti.DDL, "CREATE TABLE orders") || !strings.Contains(ti.DDL, "CREATE INDEX orders_status") || !strings.Contains(ti.DDL, "CREATE TRIGGER orders_note") {
		t.Errorf("ddl %s", ti.DDL)
	}

	u, err := e.Table(ctx, "", "users")
	if err != nil {
		t.Fatal(err)
	}
	if len(u.ReferencedBy) != 1 || u.ReferencedBy[0].RefTable != "orders" || u.ReferencedBy[0].Columns[0] != "id" || u.ReferencedBy[0].RefCols[0] != "user_id" {
		t.Errorf("referenced by %+v", u.ReferencedBy)
	}
	for _, c := range u.Columns {
		if c.Name == "email" && c.Key != "UNI" {
			t.Errorf("email %+v", c)
		}
	}
	tags, err := e.Table(ctx, "", "tags")
	if err != nil || strings.Join(tags.PrimaryKey, ",") != "a,b" || tags.Columns[0].Extra != "" || tags.Rows != -1 {
		t.Errorf("tags %+v %v", tags, err)
	}
	if _, err := e.Table(ctx, "", "nope"); !errors.Is(err, ErrNotFound) {
		t.Errorf("no table: %v", err)
	}
}

func TestSQLiteRowsApplyExport(t *testing.T) {
	needed := []string{"local", "sqlite3"}
	for _, name := range needed {
		t.Run(name, func(t *testing.T) {
			if name == "sqlite3" {
				needSQLite3(t)
			}
			f := liteFile(t)
			e := liteEngines(t, f, Security{AutoCommit: true})[name]
			testLiteRows(t, e)
		})
	}
}

func testLiteRows(t *testing.T, e *sqlEngine) {
	ctx := context.Background()
	// a % in a filter is a %, not any text
	p, err := e.Rows(ctx, RowsRequest{Table: "orders", Filters: []Filter{{Column: "note", Op: "contains", Value: "50%"}}})
	if err != nil || len(p.Rows) != 1 || p.Total != 1 {
		t.Fatalf("contains 50%%: %+v %v", p, err)
	}
	p, err = e.Rows(ctx, RowsRequest{Schema: "main", Table: "orders", Sort: []Sort{{Column: "total", Desc: true}}, Limit: 2, Offset: 1})
	if err != nil || len(p.Rows) != 2 || p.Total != 3 || len(p.Columns) != 7 {
		t.Fatalf("page: %+v %v", p, err)
	}
	if cellNum(p.Rows[0][0]) != 1 || p.Rows[1][4] != "50% off" || cellNum(p.Rows[1][0]) != 2 {
		t.Errorf("sorted by total desc, from the second: %v", p.Rows)
	}
	p, _ = e.Rows(ctx, RowsRequest{Table: "orders", Filters: []Filter{{Column: "id", Op: "=", Value: "1"}}})
	if bin, ok := p.Rows[0][5].(map[string]any); !ok || bin["$bin"] != "00ff41" {
		t.Errorf("blob %#v", p.Rows[0][5])
	}
	p, _ = e.Rows(ctx, RowsRequest{Table: "orders", Filters: []Filter{{Column: "id", Op: "=", Value: "3"}}})
	if p.Rows[0][4] != "line1\nline2" {
		t.Errorf("text over lines %q", p.Rows[0][4])
	}
	// no rows still names the columns
	p, err = e.Rows(ctx, RowsRequest{Table: "orders", Filters: []Filter{{Column: "status", Op: "=", Value: "none"}}})
	if err != nil || len(p.Rows) != 0 || len(p.Columns) != 7 || p.Columns[2].Name != "status" || p.Total != 0 {
		t.Fatalf("empty page: %+v %v", p, err)
	}

	// edits: all or nothing, each UPDATE and DELETE one row
	res, err := e.Apply(ctx, ApplyRequest{Table: "orders", Confirmed: true, Changes: []Change{
		{Op: "insert", Set: map[string]any{"user_id": 2.0, "status": "pending", "note": "it's\nnew", "total": 10.0}},
		{Op: "update", Key: map[string]any{"id": 2.0}, Set: map[string]any{"status": "paid"}},
		{Op: "delete", Key: map[string]any{"id": 3.0}},
	}})
	if err != nil || len(res.Affected) != 3 || res.Affected[1] != 1 || res.Affected[2] != 1 {
		t.Fatalf("apply %+v %v", res, err)
	}
	if !strings.Contains(res.SQL[0], `'it''s`) || strings.Contains(res.SQL[0], `\\`) {
		t.Errorf("shown %q", res.SQL[0])
	}
	p, _ = e.Rows(ctx, RowsRequest{Table: "orders", Sort: []Sort{{Column: "id"}}})
	if p.Total != 3 || p.Rows[1][2] != "paid" || p.Rows[2][4] != "it's\nnew" || cellNum(p.Rows[2][1]) != 2 {
		t.Fatalf("after apply %v", p.Rows)
	}
	_, err = e.Apply(ctx, ApplyRequest{Table: "orders", Confirmed: true, Changes: []Change{
		{Op: "insert", Set: map[string]any{"user_id": 1.0}},
		{Op: "update", Key: map[string]any{"id": 99.0}, Set: map[string]any{"note": "x"}},
	}})
	if err == nil || !strings.Contains(err.Error(), "would change 0 rows, not 1") {
		t.Fatalf("a key with no row: %v", err)
	}
	if p, _ := e.Rows(ctx, RowsRequest{Table: "orders"}); p.Total != 3 {
		t.Errorf("the insert of a failed apply stayed: %d rows", p.Total)
	}
	// the CHECK and the foreign key are the database's
	if _, err := e.Apply(ctx, ApplyRequest{Table: "orders", Confirmed: true, Changes: []Change{{Op: "update", Key: map[string]any{"id": 1.0}, Set: map[string]any{"status": "lost"}}}}); err == nil || !strings.Contains(err.Error(), "CHECK") {
		t.Errorf("CHECK: %v", err)
	}
	if _, err := e.Apply(ctx, ApplyRequest{Table: "orders", Confirmed: true, Changes: []Change{{Op: "insert", Set: map[string]any{"user_id": 77.0}}}}); err == nil || !strings.Contains(err.Error(), "FOREIGN KEY") {
		t.Errorf("foreign key: %v", err)
	}
	if _, err := e.Apply(ctx, ApplyRequest{Table: "users", Confirmed: true, Changes: []Change{{Op: "insert"}}}); err == nil || !strings.Contains(err.Error(), "NOT NULL") {
		t.Errorf("DEFAULT VALUES: %v", err)
	}

	var b bytes.Buffer
	if err := e.Export(ctx, ExportRequest{Rows: &RowsRequest{Table: "users", Sort: []Sort{{Column: "id"}}}, Format: "sql"}, &b); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(b.String(), `INSERT INTO "users" ("id", "name", "email", "city") VALUES ('1', 'Ani', 'ani@example.com', 'Jakarta');`) || !strings.Contains(b.String(), "NULL") {
		t.Errorf("sql export %s", b.String())
	}
	b.Reset()
	if err := e.Export(ctx, ExportRequest{SQL: "SELECT name FROM users ORDER BY id", Format: "csv"}, &b); err != nil || b.String() != "name\nAni\nBudi\n" {
		t.Errorf("csv export %q %v", b.String(), err)
	}

	// the editor
	out, err := e.Run(ctx, RunOpts{SQL: "SELECT count(*) AS n FROM orders; PRAGMA table_info(users); UPDATE users SET city = 'Depok' WHERE id = 2"})
	if err != nil || len(out) != 3 || out[0].Error != "" || cellNum(out[0].Rows[0][0]) != 3 || len(out[1].Rows) != 4 || out[1].Kind != KindRead || out[2].Affected != 1 {
		t.Fatalf("run %+v %v", out, err)
	}
	out, _ = e.Run(ctx, RunOpts{SQL: "SELECT * FROM nope"})
	if !strings.Contains(out[0].Error, "no such table: nope") || strings.Contains(out[0].Error, "line") {
		t.Errorf("error %q", out[0].Error)
	}
	// a trigger is one statement
	out, err = e.Run(ctx, RunOpts{SQL: "CREATE TRIGGER t2 AFTER DELETE ON users BEGIN DELETE FROM orders WHERE user_id = old.id; SELECT 1; END; SELECT 2"})
	if err != nil || len(out) != 2 || out[0].Error != "" || out[0].Kind != KindDDL {
		t.Fatalf("trigger %+v %v", out, err)
	}
	// DELETE without WHERE waits for Commit or Roll back
	var ce *ConfirmError
	if _, err := e.Run(ctx, RunOpts{Session: "tab", SQL: "DELETE FROM tags"}); !errors.As(err, &ce) || ce.Code != "confirm_name" {
		t.Fatalf("no WHERE: %v", err)
	}
	mustRun(t, e, "INSERT INTO tags VALUES ('a', 'b'), ('c', 'd')")
	out, err = e.Run(ctx, RunOpts{Session: "tab", SQL: "DELETE FROM tags", ConfirmName: "shop"})
	if err != nil || !out[0].Pending || out[0].Affected != 2 {
		t.Fatalf("pending %+v %v", out, err)
	}
	if err := e.Finish("tab", false); err != nil {
		t.Fatal(err)
	}
	if out := mustRun(t, e, "SELECT count(*) FROM tags"); cellNum(out[0].Rows[0][0]) != 2 {
		t.Errorf("rolled back: %v", out[0].Rows)
	}
	out, _ = e.Run(ctx, RunOpts{Session: "tab", SQL: "DROP TABLE tags", ConfirmName: "shop"})
	if !out[0].Pending {
		t.Fatalf("DROP waits: %+v", out[0])
	}
	if err := e.Finish("tab", true); err != nil {
		t.Fatal(err)
	}
	if out, _ := e.Run(ctx, RunOpts{SQL: "SELECT * FROM tags"}); !strings.Contains(out[0].Error, "no such table") {
		t.Errorf("dropped: %+v", out[0])
	}
}

func TestSQLiteReadOnly(t *testing.T) {
	f := liteFile(t)
	for name, e := range liteEngines(t, f, Security{ReadOnly: true}) {
		t.Run(name, func(t *testing.T) {
			ctx := context.Background()
			var ro *ReadOnlyError
			if _, err := e.Run(ctx, RunOpts{SQL: "DELETE FROM users WHERE id = 1"}); !errors.As(err, &ro) {
				t.Errorf("delete: %v", err)
			}
			// the file itself is open read-only
			tx, err := e.db.BeginTx(ctx, nil)
			if err != nil {
				t.Fatal(err)
			}
			defer tx.Rollback()
			if _, err := tx.ExecContext(ctx, "UPDATE users SET city = 'x'"); err == nil || !strings.Contains(err.Error(), "readonly") {
				t.Errorf("a write on a read-only file: %v", err)
			}
		})
	}
	// a read-only transaction refuses a write the classifier would miss
	for name, e := range liteEngines(t, f, Security{}) {
		t.Run(name+" read-only tx", func(t *testing.T) {
			ctx := context.Background()
			tx, err := e.db.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
			if err != nil {
				t.Fatal(err)
			}
			if _, err := tx.ExecContext(ctx, "UPDATE users SET city = 'x'"); err == nil {
				t.Error("a write in a read-only transaction ran")
			}
			_ = tx.Rollback()
			// and the connection is writable again after it
			if out := mustRun(t, e, "UPDATE users SET city = 'Bogor' WHERE id = 1"); out[0].Affected != 1 {
				t.Errorf("after a read-only transaction: %+v", out[0])
			}
		})
	}
}

func TestSQLiteOverTheCLI(t *testing.T) {
	needSQLite3(t)
	ctx := context.Background()
	f := liteFile(t)
	e := liteCLI(t, f, Security{}, shellStart())
	if !strings.Contains(e.Version(), "sqlite3 3.") || !strings.Contains(e.Version(), "on the server") {
		t.Errorf("version %q", e.Version())
	}
	// no transaction across runs
	if _, err := e.Run(ctx, RunOpts{Session: "tab", SQL: "BEGIN; UPDATE users SET city = 'x' WHERE id = 1"}); err == nil || !strings.Contains(err.Error(), "over SSH") {
		t.Errorf("BEGIN: %v", err)
	}
	// sqlite3 would run a line starting with . as its own command
	out, _ := e.Run(ctx, RunOpts{SQL: "SELECT 1\n.shell echo nope"})
	if !strings.Contains(out[0].Error, `start with "."`) {
		t.Errorf("dot line: %+v", out[0])
	}
	out, _ = e.Run(ctx, RunOpts{SQL: "SELECT 'it''s"})
	if !strings.Contains(out[0].Error, "does not close") {
		t.Errorf("open quote: %+v", out[0])
	}
	// safe mode (3.37+) refuses the shell's file functions; older ones are refused here
	out, _ = e.Run(ctx, RunOpts{SQL: "SELECT writefile('x.txt', 'y')"})
	if out[0].Error == "" {
		t.Errorf("writefile ran: %+v", out[0])
	}
	e.remote.safe = false
	if err := e.remote.guard("SELECT readfile ('/etc/passwd')"); err == nil {
		t.Error("readfile passed the guard")
	}
	if err := e.remote.guard("SELECT edit, readfile FROM t"); err != nil {
		t.Errorf("columns named like functions: %v", err)
	}
	e.remote.safe = true
	// a statement is stopped on the server when cancelled
	done := make(chan []Result)
	go func() {
		out, _ := e.Run(ctx, RunOpts{Session: "long", SQL: "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c) SELECT count(*) FROM c"})
		done <- out
	}()
	time.Sleep(300 * time.Millisecond)
	if !e.Cancel("long") {
		t.Error("nothing to cancel")
	}
	select {
	case out := <-done:
		if out[0].Error != "stopped" {
			t.Errorf("cancelled: %+v", out[0])
		}
	case <-time.After(5 * time.Second):
		t.Fatal("still running after cancel")
	}
	// what sqlite3 says when it is not there, or the file is not
	if _, err := newRemoteSQLite(ctx, liteConn(t, f, Security{}), shellStart("PATH=/nonexistent"), nil); err == nil || err.Error() != "sqlite3 is not installed on the server" {
		t.Errorf("no sqlite3: %v", err)
	}
	if _, err := newRemoteSQLite(ctx, liteConn(t, f+".gone", Security{}), shellStart(), nil); err == nil || !strings.Contains(err.Error(), "no such file on the server") {
		t.Errorf("no file: %v", err)
	}
}

func TestSQLiteLocalFile(t *testing.T) {
	c := Connection{Driver: SQLite, File: "/home/me/app/db.sqlite"}
	if err := normalize(&c); err != nil || c.Name != "db.sqlite" || c.Database != "main" || c.Host != "" || c.Port != 0 || !On(c.ForeignKeys) || strings.Join(c.Databases.List, ",") != "main" {
		t.Errorf("normalize %+v %v", c, err)
	}
	for _, bad := range []string{"", "db.sqlite", "-readonly", "/a\nb"} {
		if err := normalize(&Connection{Driver: SQLite, File: bad}); err == nil {
			t.Errorf("%q passed", bad)
		}
	}
	// on a server a path may be relative to the home folder
	if err := normalize(&Connection{Driver: SQLite, File: "app/db.sqlite", Reach: Reach{Kind: ReachMachine, MachineID: "m_1"}}); err != nil {
		t.Error(err)
	}
	if _, err := newSQLEngine(context.Background(), liteConn(t, filepath.Join(t.TempDir(), "none.db"), Security{}), "", nil, nil); err == nil || !strings.Contains(err.Error(), "no such file") {
		t.Errorf("a missing file: %v", err)
	}
	f := filepath.Join(t.TempDir(), "text.db")
	_ = os.WriteFile(f, []byte("not a database at all, not at all, no"), 0o600)
	if _, err := newSQLEngine(context.Background(), liteConn(t, f, Security{}), "", nil, nil); err == nil || !strings.Contains(Friendly(err), "not a SQLite database") {
		t.Errorf("not a database: %v", err)
	}
}

func TestSQLiteClassifyAndSplit(t *testing.T) {
	for _, c := range []struct {
		sql  string
		kind Kind
	}{
		{"PRAGMA user_version", KindRead},
		{"PRAGMA table_info(users)", KindRead},
		{"pragma main.index_list('users')", KindRead},
		{"PRAGMA foreign_keys = OFF", KindWrite},
		{"PRAGMA journal_mode(WAL)", KindWrite},
		{"PRAGMA optimize", KindWrite},
		{"EXPLAIN QUERY PLAN SELECT 1", KindRead},
		{"SELECT [a;b] FROM t", KindRead},
	} {
		if k := Classify(c.sql, SQLite).Kind; k != c.kind {
			t.Errorf("%s: %s", c.sql, k)
		}
	}
	got := Split("CREATE TEMP TRIGGER x AFTER INSERT ON t BEGIN UPDATE t SET a = 1; DELETE FROM u; END; SELECT [x;y] FROM t; SELECT 'a\\'; SELECT 2", SQLite)
	if len(got) != 4 || !strings.HasSuffix(got[0], "END") || got[1] != "SELECT [x;y] FROM t" || got[2] != `SELECT 'a\'` {
		t.Errorf("split %q", got)
	}
}

func TestSQLiteLiterals(t *testing.T) {
	q, err := liteInline("SELECT * FROM t WHERE a = ? AND b = '?' AND [c?] = ? -- ?\nAND d IN (?, ?, ?)", liteArgs([]any{"it's", 2.0, nil, []byte{1, 2}, "a\nb"}))
	if err != nil || q != "SELECT * FROM t WHERE a = 'it''s' AND b = '?' AND [c?] = 2.0 -- ?\nAND d IN (NULL, X'0102', CAST(X'610a62' AS TEXT))" {
		t.Errorf("%q %v", q, err)
	}
	if _, err := liteInline("SELECT ?", liteArgs([]any{1, 2})); err == nil {
		t.Error("too many arguments passed")
	}
	if literal(SQLite, `a\b`) != `'a\b'` {
		t.Errorf("a backslash is plain in SQLite: %s", literal(SQLite, `a\b`))
	}
}

func TestSQLiteDetect(t *testing.T) {
	got := fromEnv(parseEnv("APP_ENV=local\nDB_CONNECTION=sqlite\n# DB_DATABASE=x\n"))
	if len(got) != 1 || got[0].c.Driver != SQLite || got[0].c.File != "" || liteEnvFile("/home/me/app", got[0].c.File) != "/home/me/app/database/database.sqlite" {
		t.Errorf("default file %+v", got)
	}
	got = fromEnv(parseEnv("DB_CONNECTION=sqlite\nDB_DATABASE=/srv/app/db.sqlite\n"))
	if len(got) != 1 || got[0].c.File != "/srv/app/db.sqlite" {
		t.Errorf("full path %+v", got)
	}
	if liteEnvFile("/home/me/app", "storage/x.db") != "/home/me/app/storage/x.db" {
		t.Error("relative path")
	}
	if got := fromEnv(parseEnv("DB_CONNECTION=sqlite\nDB_DATABASE=:memory:\n")); len(got) != 0 {
		t.Errorf(":memory: %+v", got)
	}
	if c, _, ok := fromURL("sqlite:///srv/app/db.sqlite"); !ok || c.Driver != SQLite || c.File != "/srv/app/db.sqlite" {
		t.Errorf("url %+v", c)
	}
}

// TestSQLiteThroughAMachine reaches the file through a machine of the hub (This PC here: the
// same pipe a server's machine gives).
func TestSQLiteThroughAMachine(t *testing.T) {
	needSQLite3(t)
	ctx := context.Background()
	f := liteFile(t)
	s, _ := testStore(t)
	svc := NewService(s)
	defer svc.Close()
	svc.Machine = func(id string) (machine.Host, bool) {
		if id != machine.LocalID {
			return nil, false
		}
		return machine.NewLocal(machine.Config{}), true
	}
	c, err := s.Add(Connection{ProjectID: "p_ab12cd34ef", Driver: SQLite, File: f, Reach: Reach{Kind: ReachMachine, MachineID: machine.LocalID}}, Secrets{})
	if err != nil {
		t.Fatal(err)
	}
	e, err := svc.SQL(ctx, c.ID)
	if err != nil {
		t.Fatal(err)
	}
	if e.remote == nil || !strings.Contains(e.Version(), "on the server") {
		t.Fatalf("not through sqlite3: %q", e.Version())
	}
	p, err := e.Rows(ctx, RowsRequest{Table: "users", Sort: []Sort{{Column: "id"}}})
	if err != nil || p.Total != 2 || p.Rows[0][1] != "Ani" {
		t.Fatalf("rows %+v %v", p, err)
	}
	if _, err := e.Apply(ctx, ApplyRequest{Table: "users", Confirmed: true, Changes: []Change{{Op: "update", Key: map[string]any{"id": 2.0}, Set: map[string]any{"city": "Bogor"}}}}); err != nil {
		t.Fatal(err)
	}
	if out := mustRun(t, e, "SELECT city FROM users WHERE id = 2"); out[0].Rows[0][0] != "Bogor" {
		t.Errorf("after apply %v", out[0].Rows)
	}
}
