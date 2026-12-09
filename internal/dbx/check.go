package dbx

import (
	"database/sql"
	"regexp"
	"strings"
)

// A CHECK that lists a column's values, as an enum would: Laravel's enum() on PostgreSQL and
// SQLite is a varchar with CHECK (status IN ('a', 'b')). The grid offers those values as a list.

var (
	checkCast    = regexp.MustCompile(`::[a-z_]+(\[\])?`)
	checkCharset = regexp.MustCompile(`([(,\s])_[a-z0-9]+'`)
	checkAny     = regexp.MustCompile(`^([a-z0-9_$]+)=anyarray\[('\?',)*'\?'\]$`)
	checkIn      = regexp.MustCompile(`^([a-z0-9_$]+)in('\?',)*'\?'$`)
	checkWord    = regexp.MustCompile(`(?i)^check[\s(]`)
)

// checkValues reads a CHECK of one column against a list of strings: PostgreSQL's
// "CHECK ((status)::text = ANY (ARRAY['a'::character varying, …]::text[]))", MySQL's
// "(`status` in (_utf8mb4'a',_utf8mb4'b'))", SQLite's "check (\"status\" in ('a', 'b'))". It gives
// the column (lower case) and the values in their order; ok false for any other condition.
func checkValues(def string) (column string, values []string, ok bool) {
	var skel strings.Builder
	s := strings.TrimSpace(def)
	if checkWord.MatchString(s) {
		s = s[len("check"):]
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		if c != '\'' {
			skel.WriteByte(c)
			continue
		}
		var b strings.Builder
		j := i + 1
		for ; j < len(s); j++ {
			if s[j] == '\\' && j+1 < len(s) {
				b.WriteByte(s[j+1])
				j++
				continue
			}
			if s[j] == '\'' {
				if j+1 < len(s) && s[j+1] == '\'' {
					b.WriteByte('\'')
					j++
					continue
				}
				break
			}
			b.WriteByte(s[j])
		}
		if j >= len(s) {
			return "", nil, false
		}
		values = append(values, b.String())
		skel.WriteString("'?'")
		i = j
	}
	k := checkCharset.ReplaceAllString(strings.ToLower(skel.String()), "$1'")
	k = strings.NewReplacer(" ", "", "\t", "", "\n", "", "\r", "", "(", "", ")", "", "`", "", `"`, "").Replace(k)
	k = checkCast.ReplaceAllString(k, "")
	if m := checkAny.FindStringSubmatch(k); m != nil {
		return m[1], values, len(values) > 0
	}
	if m := checkIn.FindStringSubmatch(k); m != nil {
		return m[1], values, len(values) > 0
	}
	return "", nil, false
}

// applyChecks gives a text column without values the ones its CHECK lists.
func applyChecks(cols []Column, defs []string) {
	for _, def := range defs {
		name, values, ok := checkValues(def)
		if !ok {
			continue
		}
		for i := range cols {
			c := &cols[i]
			if strings.ToLower(c.Name) != name || len(c.Values) > 0 || !textType(c.Type) {
				continue
			}
			c.Values = values
			c.ValuesFrom = "check"
		}
	}
}

// textType: a column that holds text (a CHECK on a number is a range, not a list).
func textType(t string) bool {
	t = strings.ToLower(t)
	for _, w := range []string{"char", "text", "string", "clob"} {
		if strings.Contains(t, w) {
			return true
		}
	}
	return false
}

// scanStrings reads a one-column result and closes it.
func scanStrings(rows *sql.Rows) []string {
	defer rows.Close()
	var out []string
	for rows.Next() {
		var s string
		if rows.Scan(&s) == nil {
			out = append(out, s)
		}
	}
	return out
}

// myCheckClause undoes the escaping MySQL puts on a CHECK_CLAUSE's quotes
// ("_utf8mb4\'it\\\'s\'" for 'it\'s'); MariaDB writes the clause plain.
func myCheckClause(s string) string {
	if !strings.Contains(s, `\'`) {
		return s
	}
	var b strings.Builder
	for i := 0; i < len(s); i++ {
		if s[i] == '\\' && i+1 < len(s) {
			i++
		}
		b.WriteByte(s[i])
	}
	return b.String()
}
