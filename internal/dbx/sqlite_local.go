package dbx

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"errors"
	"net/url"
	"os"

	"modernc.org/sqlite"
)

// A SQLite file on This PC is opened in the hub with modernc.org/sqlite (pure Go: releases are
// built without cgo).

// liteDSN is the URI of a file: read-write (never created) or read-only, a 5 s busy timeout and
// the foreign keys checked when on.
func liteDSN(c Connection) string {
	q := url.Values{}
	q.Set("mode", "rw")
	if c.Security.ReadOnly {
		q.Set("mode", "ro")
	}
	q.Add("_pragma", "busy_timeout(5000)")
	if On(c.ForeignKeys) {
		q.Add("_pragma", "foreign_keys(1)")
	} else {
		q.Add("_pragma", "foreign_keys(0)")
	}
	u := url.URL{Scheme: "file", Path: expandHome(c.File), RawQuery: q.Encode()}
	return u.String()
}

// openLocalSQLite opens a pool to a file on This PC. Nothing is opened until ping.
func openLocalSQLite(c Connection) (*sql.DB, error) {
	if _, err := os.Stat(expandHome(c.File)); err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, invalid("%s: no such file on This PC", c.File)
		}
		return nil, err
	}
	conn, err := sqlite.NewConnector(liteDSN(c))
	if err != nil {
		return nil, err
	}
	return sql.OpenDB(liteLocalConnector{conn}), nil
}

// liteLocalConnector hands out connections whose read-only transactions are read-only for SQLite
// too (PRAGMA query_only), so a write the classifier missed is refused.
type liteLocalConnector struct{ driver.Connector }

func (c liteLocalConnector) Connect(ctx context.Context) (driver.Conn, error) {
	conn, err := c.Connector.Connect(ctx)
	if err != nil {
		return nil, err
	}
	return &liteLocalConn{Conn: conn}, nil
}

type liteLocalConn struct{ driver.Conn }

func (c *liteLocalConn) exec(ctx context.Context, q string) error {
	_, err := c.Conn.(driver.ExecerContext).ExecContext(ctx, q, nil)
	return err
}

func (c *liteLocalConn) BeginTx(ctx context.Context, opts driver.TxOptions) (driver.Tx, error) {
	b := c.Conn.(driver.ConnBeginTx)
	if !opts.ReadOnly {
		return b.BeginTx(ctx, opts)
	}
	if err := c.exec(ctx, "PRAGMA query_only = 1"); err != nil {
		return nil, err
	}
	tx, err := b.BeginTx(ctx, driver.TxOptions{Isolation: opts.Isolation})
	if err != nil {
		_ = c.exec(context.Background(), "PRAGMA query_only = 0")
		return nil, err
	}
	return liteROTx{tx, c}, nil
}

type liteROTx struct {
	driver.Tx
	c *liteLocalConn
}

func (t liteROTx) Commit() error {
	err := t.Tx.Commit()
	_ = t.c.exec(context.Background(), "PRAGMA query_only = 0")
	return err
}

func (t liteROTx) Rollback() error {
	err := t.Tx.Rollback()
	_ = t.c.exec(context.Background(), "PRAGMA query_only = 0")
	return err
}

func (c *liteLocalConn) PrepareContext(ctx context.Context, q string) (driver.Stmt, error) {
	return c.Conn.(driver.ConnPrepareContext).PrepareContext(ctx, q)
}

func (c *liteLocalConn) ExecContext(ctx context.Context, q string, args []driver.NamedValue) (driver.Result, error) {
	return c.Conn.(driver.ExecerContext).ExecContext(ctx, q, args)
}

func (c *liteLocalConn) QueryContext(ctx context.Context, q string, args []driver.NamedValue) (driver.Rows, error) {
	return c.Conn.(driver.QueryerContext).QueryContext(ctx, q, args)
}

func (c *liteLocalConn) Ping(ctx context.Context) error {
	if p, ok := c.Conn.(driver.Pinger); ok {
		return p.Ping(ctx)
	}
	return nil
}

func (c *liteLocalConn) ResetSession(ctx context.Context) error {
	if r, ok := c.Conn.(driver.SessionResetter); ok {
		return r.ResetSession(ctx)
	}
	return nil
}

func (c *liteLocalConn) IsValid() bool {
	if v, ok := c.Conn.(driver.Validator); ok {
		return v.IsValid()
	}
	return true
}

func (c *liteLocalConn) CheckNamedValue(nv *driver.NamedValue) error {
	if ch, ok := c.Conn.(driver.NamedValueChecker); ok {
		return ch.CheckNamedValue(nv)
	}
	return driver.ErrSkip
}
