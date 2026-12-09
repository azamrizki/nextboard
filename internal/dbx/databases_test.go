package dbx

import (
	"context"
	"net"
	"os"
	"slices"
	"strings"
	"testing"
)

func TestMigrateDatabases(t *testing.T) {
	for _, tc := range []struct {
		name string
		c    Connection
		want DatabaseSel
		main string
	}{
		{"mysql show all", Connection{Driver: MySQL, Database: "shop", ShowAll: true}, DatabaseSel{Mode: DatabasesAll, ShowSystem: true}, "shop"},
		{"mysql no database", Connection{Driver: MySQL}, DatabaseSel{Mode: DatabasesAll, ShowSystem: true}, ""},
		{"mysql one", Connection{Driver: MariaDB, Database: "shop"}, DatabaseSel{Mode: DatabasesOnly, List: []string{"shop"}}, "shop"},
		{"postgres one", Connection{Driver: Postgres, Database: "billing"}, DatabaseSel{Mode: DatabasesOnly, List: []string{"billing"}}, "billing"},
		{"postgres default", Connection{Driver: Postgres}, DatabaseSel{Mode: DatabasesOnly, List: []string{"postgres"}}, "postgres"},
		{"redis", Connection{Driver: Redis, ShowAll: true}, DatabaseSel{}, ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			c := tc.c
			migrateDatabases(&c)
			if c.Databases.Mode != tc.want.Mode || !slices.Equal(c.Databases.List, tc.want.List) || c.Databases.ShowSystem != tc.want.ShowSystem || c.ShowAll {
				t.Errorf("got %+v showAll=%v, want %+v", c.Databases, c.ShowAll, tc.want)
			}
			if c.MainDatabase() != tc.main {
				t.Errorf("main %q, want %q", c.MainDatabase(), tc.main)
			}
		})
	}
}

func TestNormalizeDatabases(t *testing.T) {
	c := Connection{Driver: Postgres, Databases: DatabaseSel{Mode: DatabasesOnly, List: []string{" billing ", "archive", "billing", ""}}}
	if err := normalize(&c); err != nil {
		t.Fatal(err)
	}
	// the main database is one of those shown
	if !slices.Equal(c.Databases.List, []string{"billing", "archive"}) || c.Database != "billing" {
		t.Errorf("got %+v main %q", c.Databases, c.Database)
	}
	c = Connection{Driver: MySQL, Database: "gone", Databases: DatabaseSel{Mode: DatabasesOnly, List: []string{"shop", "crm"}}}
	if err := normalize(&c); err != nil || c.Database != "shop" {
		t.Errorf("main %q %v", c.Database, err)
	}
	c = Connection{Driver: MySQL, Databases: DatabaseSel{Mode: DatabasesOnly}}
	if err := normalize(&c); err == nil {
		t.Error("MySQL with none chosen and no main database passed")
	}
	c = Connection{Driver: MySQL, Databases: DatabaseSel{Mode: "some"}}
	if err := normalize(&c); err == nil {
		t.Error("an unknown mode passed")
	}
	c = Connection{Driver: MySQL, Databases: DatabaseSel{Mode: DatabasesAll, List: []string{"x"}}}
	if err := normalize(&c); err != nil || c.Databases.List != nil {
		t.Errorf("all keeps no list: %+v %v", c.Databases, err)
	}
}

func TestShowsAndPick(t *testing.T) {
	only := Connection{Driver: MySQL, Database: "shop", Databases: DatabaseSel{Mode: DatabasesOnly, List: []string{"shop", "crm"}}}
	for name, want := range map[string]bool{"": true, "shop": true, "crm": true, "wordpress": false, "information_schema": true} {
		if only.Shows(name) != want {
			t.Errorf("Shows(%q) = %v", name, !want)
		}
	}
	server := []DBInfo{{Name: "crm"}, {Name: "information_schema", System: true}, {Name: "shop"}, {Name: "wordpress"}}
	got := pickDatabases(only, server)
	if len(got) != 2 || got[0].Name != "shop" || !got[0].Main || got[1].Name != "crm" || got[1].Main {
		t.Errorf("only: %+v", got)
	}
	gone := only
	gone.Databases.List = []string{"shop", "old"}
	if got := pickDatabases(gone, server); len(got) != 2 || !got[1].Missing || got[1].Bytes != -1 {
		t.Errorf("missing: %+v", got)
	}
	all := Connection{Driver: MySQL, Databases: DatabaseSel{Mode: DatabasesAll}}
	if got := pickDatabases(all, server); len(got) != 3 {
		t.Errorf("all without system: %+v", got)
	}
	all.Databases.ShowSystem = true
	if got := pickDatabases(all, server); len(got) != 4 {
		t.Errorf("all with system: %+v", got)
	}
	pg := Connection{Driver: Postgres, Databases: DatabaseSel{Mode: DatabasesAll}}
	if !pg.Shows("anything") || IsSystemDB(Postgres, "postgres") {
		t.Error("PostgreSQL shows every database with all, and hides none as system")
	}
}

func realPassword(t *testing.T, d Driver) string {
	f := strings.Fields(os.Getenv(map[Driver]string{MySQL: "NEXTBOARD_DB_TEST_MYSQL", Postgres: "NEXTBOARD_DB_TEST_POSTGRES"}[d]))
	if len(f) != 4 {
		t.Skip("no real server")
	}
	return f[2]
}

func TestRealDatabases(t *testing.T) {
	ctx := context.Background()
	t.Run("mysql", func(t *testing.T) {
		e := realEngine(t, MySQL, Security{}, Limits{TimeoutSec: 10, PageSize: 100})
		if _, err := e.db.ExecContext(ctx, "CREATE DATABASE IF NOT EXISTS nbtest_other"); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _, _ = e.db.ExecContext(context.Background(), "DROP DATABASE IF EXISTS nbtest_other") })
		if _, err := e.db.ExecContext(ctx, "CREATE TABLE IF NOT EXISTS nbtest_other.notes (id int PRIMARY KEY)"); err != nil {
			t.Fatal(err)
		}
		dbs, err := e.Databases(ctx)
		if err != nil {
			t.Fatal(err)
		}
		seen := map[string]DBInfo{}
		for _, d := range dbs {
			seen[d.Name] = d
		}
		if _, ok := seen["nbtest"]; !ok || seen["nbtest_other"].Tables != 1 || !seen["mysql"].System {
			t.Errorf("databases %+v", dbs)
		}
		sc, err := e.Schema(ctx, "nbtest_other")
		if err != nil || sc.Database != "nbtest_other" || len(sc.Tables) != 1 || sc.Tables[0].Name != "notes" {
			t.Errorf("schema of the other database %+v %v", sc, err)
		}
	})
	t.Run("postgres", func(t *testing.T) {
		e := realEngine(t, Postgres, Security{}, Limits{TimeoutSec: 10, PageSize: 100})
		_, _ = e.db.ExecContext(ctx, "DROP DATABASE IF EXISTS nbtest_other WITH (FORCE)")
		if _, err := e.db.ExecContext(ctx, "CREATE DATABASE nbtest_other"); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _, _ = e.db.ExecContext(context.Background(), "DROP DATABASE IF EXISTS nbtest_other WITH (FORCE)") })
		dbs, err := e.Databases(ctx)
		if err != nil {
			t.Fatal(err)
		}
		var names []string
		for _, d := range dbs {
			names = append(names, d.Name)
		}
		if !slices.Contains(names, "nbtest") || !slices.Contains(names, "nbtest_other") || slices.Contains(names, "template0") {
			t.Errorf("databases %v", names)
		}
		var dl net.Dialer
		l := &live{c: e.c, sql: e, dial: dl.DialContext, pw: realPassword(t, Postgres)}
		defer func() { l.sql = nil; l.close() }()
		other, err := l.other(ctx, "nbtest_other", nil)
		if err != nil {
			t.Fatal(err)
		}
		if again, _ := l.other(ctx, "nbtest_other", nil); again != other {
			t.Error("the other database's pool is opened again")
		}
		mustRun(t, other, "CREATE SCHEMA audit; CREATE TABLE audit.events (id int PRIMARY KEY)")
		sc, err := other.Schema(ctx, "audit")
		if err != nil || sc.Database != "nbtest_other" || !slices.Contains(sc.Schemas, "audit") || len(sc.Tables) != 1 {
			t.Errorf("schema of the other database %+v %v", sc, err)
		}
		// the main database does not see it
		if sc, _ := e.Schema(ctx, ""); sc.Database != "nbtest" || slices.Contains(sc.Schemas, "audit") {
			t.Errorf("main database %+v", sc)
		}
	})
}
