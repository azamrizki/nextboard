package dbx

import (
	"strings"
	"testing"
)

func TestCheckValues(t *testing.T) {
	for _, c := range []struct {
		def, col, values string
		ok           bool
	}{
		// PostgreSQL, as pg_get_constraintdef(oid, true) writes Laravel's enum()
		{`CHECK (status::text = ANY (ARRAY['pending'::character varying, 'paid'::character varying]::text[]))`, "status", "pending|paid", true},
		// without pretty printing
		{`CHECK (((status)::text = ANY ((ARRAY['pending'::character varying, 'it''s'::character varying])::text[])))`, "status", "pending|it's", true},
		{`CHECK (kind = ANY (ARRAY['a'::text, 'b'::text]))`, "kind", "a|b", true},
		// MySQL and MariaDB
		{"(`status` in (_utf8mb4'pending',_utf8mb4'paid'))", "status", "pending|paid", true},
		{"`status` in ('a','b\\'c')", "status", "a|b'c", true},
		// MySQL 8's CHECK_CLAUSE, its quotes escaped once more
		{myCheckClause("(`kind` in (_utf8mb4\\'small\\',_utf8mb4\\'it\\\\\\'s big\\'))"), "kind", "small|it's big", true},
		// SQLite, as Laravel writes it
		{`check ("status" in ('pending', 'paid'))`, "status", "pending|paid", true},
		// a column whose name holds "check" or "in"
		{"(`checkout_domain` in ('x'))", "checkout_domain", "x", true},
		// not a list
		{`CHECK (total > 0::numeric)`, "", "", false},
		{`CHECK (status::text = ANY (ARRAY['a'::text]) AND total > 0)`, "", "", false},
		{`CHECK (status IN ('a') OR status IS NULL)`, "", "", false},
		{`CHECK (a = 'x')`, "", "", false},
		{`CHECK (status IN ('a`, "", "", false},
	} {
		col, values, ok := checkValues(c.def)
		if ok != c.ok || col != c.col || strings.Join(values, "|") != c.values && c.ok {
			t.Errorf("%s: %q %q %v", c.def, col, values, ok)
		}
	}
}

func TestApplyChecks(t *testing.T) {
	cols := []Column{{Name: "status", Type: "character varying(255)"}, {Name: "kind", Type: "enum('x')", Values: []string{"x"}}, {Name: "n", Type: "integer"}}
	applyChecks(cols, []string{
		`CHECK (status::text = ANY (ARRAY['a'::character varying, 'b'::character varying]::text[]))`,
		"(`kind` in ('y'))",
		"(`n` in ('1'))",
	})
	if strings.Join(cols[0].Values, ",") != "a,b" || cols[0].ValuesFrom != "check" {
		t.Errorf("status %+v", cols[0])
	}
	if strings.Join(cols[1].Values, ",") != "x" || cols[1].ValuesFrom != "" {
		t.Errorf("an enum keeps its values: %+v", cols[1])
	}
	if cols[2].Values != nil {
		t.Errorf("a number's CHECK is not a list: %+v", cols[2])
	}
}
