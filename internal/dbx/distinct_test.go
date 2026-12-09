package dbx

import (
	"context"
	"errors"
	"fmt"
	"testing"
)

func TestSQLiteDistinct(t *testing.T) {
	f := liteFile(t)
	mustRun(t, liteLocal(t, f, Security{AutoCommit: true}), `CREATE TABLE pets (kind text, age integer);
INSERT INTO pets (kind, age) VALUES ('cat', 1), ('cat', 2), ('cat', 3), ('dog', 1), ('dog', 2), (NULL, 1), (NULL, 4), (NULL, 5), ('Catfish', 1), ('50%', 1)`)
	for name, e := range liteEngines(t, f, Security{}) {
		t.Run(name, func(t *testing.T) {
			testLiteDistinct(t, e)
		})
	}
}

// distinctText writes a page as "value:count …", NULL for a null.
func distinctText(p *DistinctPage) string {
	s := ""
	for i, v := range p.Values {
		if i > 0 {
			s += " "
		}
		if v.Value == nil {
			s += fmt.Sprintf("NULL:%d", v.Count)
		} else {
			s += fmt.Sprintf("%v:%d", v.Value, v.Count)
		}
	}
	return s
}

func testLiteDistinct(t *testing.T, e *sqlEngine) {
	ctx := context.Background()
	cases := []struct {
		name string
		rq   DistinctRequest
		want string
		more bool
	}{
		// the most frequent first, then by value; NULL is a value too
		{"all", DistinctRequest{Table: "pets", Column: "kind"}, "NULL:3 cat:3 dog:2 50%:1 Catfish:1", false},
		{"filters", DistinctRequest{Table: "pets", Column: "kind", Filters: []Filter{{Column: "age", Op: "=", Value: "1"}}}, "NULL:1 50%:1 Catfish:1 cat:1 dog:1", false},
		{"where", DistinctRequest{Schema: "main", Table: "pets", Column: "kind", Where: "age > 1"}, "NULL:2 cat:2 dog:1", false},
		{"search any case", DistinctRequest{Table: "pets", Column: "kind", Search: "CAT"}, "cat:3 Catfish:1", false},
		{"search a %", DistinctRequest{Table: "pets", Column: "kind", Search: "%"}, "50%:1", false},
		{"search and filter", DistinctRequest{Table: "pets", Column: "kind", Search: "cat", Filters: []Filter{{Column: "age", Op: ">", Value: "1"}}}, "cat:2", false},
		{"limit", DistinctRequest{Table: "pets", Column: "kind", Limit: 2}, "NULL:3 cat:3", true},
		{"limit just enough", DistinctRequest{Table: "pets", Column: "kind", Limit: 5}, "NULL:3 cat:3 dog:2 50%:1 Catfish:1", false},
		{"numbers", DistinctRequest{Table: "pets", Column: "age", Limit: 1}, "1:5", true},
	}
	for _, c := range cases {
		p, err := e.Distinct(ctx, c.rq)
		if err != nil {
			t.Errorf("%s: %v", c.name, err)
			continue
		}
		if got := distinctText(p); got != c.want || p.More != c.more {
			t.Errorf("%s: %q more %v, want %q more %v", c.name, got, p.More, c.want, c.more)
		}
	}
	if p, err := e.Distinct(ctx, DistinctRequest{Table: "pets", Column: "kind", Search: "nothing"}); err != nil || p.Values == nil || len(p.Values) != 0 {
		t.Errorf("no values: %+v %v", p, err)
	}
	if _, err := e.Distinct(ctx, DistinctRequest{Table: "pets", Column: "nope"}); !errors.Is(err, ErrInvalid) {
		t.Errorf("unknown column: %v", err)
	}
	if _, err := e.Distinct(ctx, DistinctRequest{Table: "pets", Column: "kind", Filters: []Filter{{Column: "nope", Op: "null"}}}); !errors.Is(err, ErrInvalid) {
		t.Errorf("unknown filter column: %v", err)
	}
}
