package dbx

import (
	"context"
	"database/sql"
	"fmt"
	"sort"
	"strings"
)

// ---- SQLite ----------------------------------------------------------------------------------

// liteDialect is SQLite's: a file is one database ("main"), with no schemas and no routines.
// Its queries take ? parameters only, as the sqlite3 command line over SSH inlines them.
type liteDialect struct{}

func (liteDialect) quote(s string) string { return `"` + strings.ReplaceAll(s, `"`, `""`) + `"` }
func (liteDialect) param(int) string      { return "?" }
func (liteDialect) limit(n, off int) string {
	return fmt.Sprintf(" LIMIT %d OFFSET %d", n, off)
}

// useSQL: there is nothing to switch to, the database is named in each statement.
func (liteDialect) useSQL(string) string                      { return "" }
func (liteDialect) threadID(context.Context, *sql.Conn) int64 { return 0 }
func (liteDialect) killSQL(int64) string                      { return "" }

func (liteDialect) version(ctx context.Context, q querier) (string, error) {
	var v string
	err := q.QueryRowContext(ctx, "SELECT sqlite_version()").Scan(&v)
	return "SQLite " + v, err
}

// liteDB is the database a schema names: main when none.
func liteDB(schema string) string { return orDefault(schema, "main") }

func (d liteDialect) databases(ctx context.Context, q querier) ([]DBInfo, error) {
	rows, err := q.QueryContext(ctx, "SELECT name FROM pragma_database_list ORDER BY seq")
	if err != nil {
		return nil, err
	}
	var names []string
	for _, n := range scanStrings(rows) {
		if n != "temp" {
			names = append(names, n)
		}
	}
	var out []DBInfo
	for _, n := range names {
		di := DBInfo{Name: n, Bytes: -1, Tables: -1}
		_ = q.QueryRowContext(ctx, "SELECT count(*) FROM "+d.quote(n)+".sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'").Scan(&di.Tables)
		_ = q.QueryRowContext(ctx, "SELECT c.page_count * s.page_size FROM pragma_page_count(?) c, pragma_page_size(?) s", n, n).Scan(&di.Bytes)
		out = append(out, di)
	}
	return out, nil
}

func (d liteDialect) schema(ctx context.Context, q querier, c Connection, current string) (*Schema, error) {
	current = liteDB(current)
	out := &Schema{Databases: []string{"main"}, Current: current, Database: current}
	if dbs, err := d.databases(ctx, q); err == nil && len(dbs) > 0 {
		out.Databases = nil
		for _, x := range dbs {
			out.Databases = append(out.Databases, x.Name)
		}
	}
	rows, err := q.QueryContext(ctx, "SELECT name, type, COALESCE(sql, '') FROM "+d.quote(current)+".sqlite_master WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' ORDER BY name")
	if err != nil {
		return nil, err
	}
	var counted []string
	for rows.Next() {
		var o Object
		var ddl string
		if rows.Scan(&o.Name, &o.Type, &ddl) != nil {
			continue
		}
		o.Rows = -1
		if o.Type == "view" {
			out.Views = append(out.Views, o)
			continue
		}
		up := strings.ToUpper(ddl)
		if !strings.Contains(up, "WITHOUT ROWID") && !strings.HasPrefix(up, "CREATE VIRTUAL") {
			counted = append(counted, o.Name)
		}
		out.Tables = append(out.Tables, o)
	}
	rows.Close()
	// the largest rowid is a quick estimate of the rows, all tables in one statement
	if n := len(counted); n > 0 && n <= 500 {
		var parts []string
		for _, t := range counted {
			parts = append(parts, "SELECT "+literal(SQLite, t)+", (SELECT max(rowid) FROM "+qualified(d, current, t)+")")
		}
		if rows, err := q.QueryContext(ctx, strings.Join(parts, " UNION ALL ")); err == nil {
			est := map[string]int64{}
			for rows.Next() {
				var name string
				var n sql.NullInt64
				if rows.Scan(&name, &n) == nil {
					est[name] = n.Int64
				}
			}
			rows.Close()
			for i, t := range out.Tables {
				if n, ok := est[t.Name]; ok {
					out.Tables[i].Rows = n
				}
			}
		}
	}
	return out, nil
}

func (d liteDialect) table(ctx context.Context, q querier, schema, name string) (*TableInfo, error) {
	db := liteDB(schema)
	t := &TableInfo{Schema: schema, Name: name, Rows: -1}
	rows, err := q.QueryContext(ctx, `SELECT name, type, "notnull", dflt_value, pk FROM pragma_table_info(?, ?) ORDER BY cid`, name, db)
	if err != nil {
		return nil, err
	}
	pkAt := map[int]string{}
	for rows.Next() {
		var c Column
		var notNull, pk int
		var def sql.NullString
		if rows.Scan(&c.Name, &c.Type, &notNull, &def, &pk) != nil {
			continue
		}
		c.Nullable = notNull == 0
		if def.Valid {
			c.Default = &def.String
		}
		if pk > 0 {
			pkAt[pk] = c.Name
			c.Key = "PRI"
		}
		t.Columns = append(t.Columns, c)
	}
	rows.Close()
	if len(t.Columns) == 0 {
		return nil, fmt.Errorf("%w: no table %s.%s", ErrNotFound, db, name)
	}
	for i := 1; i <= len(pkAt); i++ {
		t.PrimaryKey = append(t.PrimaryKey, pkAt[i])
	}
	var ddl string
	_ = q.QueryRowContext(ctx, "SELECT COALESCE(sql, '') FROM "+d.quote(db)+".sqlite_master WHERE name = ? AND type IN ('table', 'view')", name).Scan(&ddl)
	// an INTEGER PRIMARY KEY is the rowid: it numbers itself and is never NULL
	if len(t.PrimaryKey) == 1 && !strings.Contains(strings.ToUpper(ddl), "WITHOUT ROWID") {
		for i := range t.Columns {
			if c := &t.Columns[i]; c.Name == t.PrimaryKey[0] && strings.EqualFold(c.Type, "INTEGER") {
				c.Extra, c.Nullable = "auto_increment", false
			}
		}
	}
	applyChecks(t.Columns, liteChecks(ddl))

	pkIndex := false
	rows, err = q.QueryContext(ctx, `SELECT name, "unique", origin FROM pragma_index_list(?, ?) ORDER BY seq`, name, db)
	if err == nil {
		type ix struct {
			name, origin string
			unique       bool
		}
		var list []ix
		for rows.Next() {
			var x ix
			var u int
			if rows.Scan(&x.name, &u, &x.origin) == nil {
				x.unique = u != 0
				list = append(list, x)
			}
		}
		rows.Close()
		for _, x := range list {
			idx := Index{Name: x.name, Unique: x.unique, Primary: x.origin == "pk", Kind: "btree"}
			if r, err := q.QueryContext(ctx, `SELECT COALESCE(name, '(expression)') FROM pragma_index_info(?, ?) ORDER BY seqno`, x.name, db); err == nil {
				idx.Columns = scanStrings(r)
			}
			pkIndex = pkIndex || idx.Primary
			t.Indexes = append(t.Indexes, idx)
		}
	}
	if !pkIndex && len(t.PrimaryKey) > 0 {
		// a rowid primary key has no index of its own: show it as one, as other servers do
		t.Indexes = append([]Index{{Name: "PRIMARY", Columns: t.PrimaryKey, Unique: true, Primary: true, Kind: "btree"}}, t.Indexes...)
	}
	keyOf := map[string]string{}
	for _, ix := range t.Indexes {
		for i, c := range ix.Columns {
			switch {
			case ix.Primary:
				keyOf[c] = "PRI"
			case ix.Unique && len(ix.Columns) == 1 && keyOf[c] == "":
				keyOf[c] = "UNI"
			case i == 0 && keyOf[c] == "":
				keyOf[c] = "MUL"
			}
		}
	}
	for i := range t.Columns {
		t.Columns[i].Key = keyOf[t.Columns[i].Name]
	}

	t.ForeignKeys = d.fks(ctx, q, db, name, false)
	t.ReferencedBy = d.fks(ctx, q, db, name, true)

	var b strings.Builder
	if ddl != "" {
		b.WriteString(ddl + ";\n")
	}
	if rows, err := q.QueryContext(ctx, "SELECT sql FROM "+d.quote(db)+".sqlite_master WHERE type IN ('index', 'trigger') AND tbl_name = ? AND sql IS NOT NULL ORDER BY type, name", name); err == nil {
		for _, s := range scanStrings(rows) {
			b.WriteString(s + ";\n")
		}
	}
	t.DDL = b.String()
	if !strings.Contains(strings.ToUpper(ddl), "WITHOUT ROWID") {
		var n sql.NullInt64
		if q.QueryRowContext(ctx, "SELECT max(rowid) FROM "+qualified(d, db, name)).Scan(&n) == nil {
			t.Rows = n.Int64
		}
	}
	return t, nil
}

// fks gives the foreign keys of a table, or those of other tables that point to it (incoming).
// SQLite does not name them: they are called table_fkN.
func (d liteDialect) fks(ctx context.Context, q querier, db, name string, incoming bool) []ForeignKey {
	var rows *sql.Rows
	var err error
	const cols = `m.name, f.id, f."table", f."from", COALESCE(f."to", '')`
	if incoming {
		rows, err = q.QueryContext(ctx, "SELECT "+cols+" FROM "+d.quote(db)+`.sqlite_master m JOIN pragma_foreign_key_list(m.name, ?) f WHERE m.type = 'table' AND f."table" = ? COLLATE NOCASE ORDER BY m.name, f.id, f.seq`, db, name)
	} else {
		rows, err = q.QueryContext(ctx, "SELECT "+cols+" FROM (SELECT ? AS name) m JOIN pragma_foreign_key_list(m.name, ?) f ORDER BY f.id, f.seq", name, db)
	}
	if err != nil {
		return nil
	}
	defer rows.Close()
	var out []ForeignKey
	idx := map[string]int{}
	for rows.Next() {
		var from, ref, col, to string
		var id int
		if rows.Scan(&from, &id, &ref, &col, &to) != nil {
			continue
		}
		key := fmt.Sprintf("%s|%d", from, id)
		i, ok := idx[key]
		if !ok {
			fk := ForeignKey{Name: fmt.Sprintf("%s_fk%d", from, id), RefSchema: db, RefTable: ref}
			if incoming {
				fk.RefTable = from
			}
			out = append(out, fk)
			i = len(out) - 1
			idx[key] = i
		}
		if incoming {
			out[i].Columns = append(out[i].Columns, to)
			out[i].RefCols = append(out[i].RefCols, col)
		} else {
			out[i].Columns = append(out[i].Columns, col)
			out[i].RefCols = append(out[i].RefCols, to)
		}
	}
	rows.Close()
	// REFERENCES parent with no column names points at the parent's primary key
	for i := range out {
		parent, cols := out[i].RefTable, &out[i].RefCols
		if incoming {
			parent, cols = name, &out[i].Columns
		}
		if !slicesEmpty(*cols) {
			continue
		}
		pr, err := q.QueryContext(ctx, `SELECT name FROM pragma_table_info(?, ?) WHERE pk > 0 ORDER BY pk`, parent, db)
		if err != nil {
			continue
		}
		if pk := scanStrings(pr); len(pk) == len(*cols) {
			*cols = pk
		}
	}
	sort.SliceStable(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	return out
}

// slicesEmpty says every name of a list is empty.
func slicesEmpty(l []string) bool {
	for _, s := range l {
		if s != "" {
			return false
		}
	}
	return true
}

// liteChecks gives the CHECK clauses of a CREATE TABLE, each as "check (…)": a column's
// (Laravel's enum(): "status" varchar check ("status" in ('a', 'b'))) and the table's.
func liteChecks(ddl string) []string {
	var out []string
	o := lexFor(SQLite)
	for _, w := range words(ddl, o) {
		if w.text != "CHECK" {
			continue
		}
		i := w.pos + len(w.raw)
		for i < len(ddl) && (ddl[i] == ' ' || ddl[i] == '\t' || ddl[i] == '\n' || ddl[i] == '\r') {
			i++
		}
		if i >= len(ddl) || ddl[i] != '(' {
			continue
		}
		if end := closeParen(ddl, i); end > i {
			out = append(out, "check "+ddl[i:end])
		}
	}
	return out
}

// closeParen gives the index just past the ) that closes the ( at i, outside strings and quoted
// names; -1 when it does not close.
func closeParen(s string, i int) int {
	depth := 0
	for i < len(s) {
		switch c := s[i]; {
		case c == '\'' || c == '"' || c == '`':
			i = skipQuoted(s, i, c, false)
			continue
		case c == '[':
			i = skipBracket(s, i)
			continue
		case c == '(':
			depth++
		case c == ')':
			depth--
			if depth == 0 {
				return i + 1
			}
		}
		i++
	}
	return -1
}
