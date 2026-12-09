package dbx

import (
	"context"
	"errors"
	"fmt"
	"net"
	"path"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/azamrizki/nextboard/internal/machine"
)

// idle times: a pool closes after this long unused; a tunnel that opens a port for tools stays
// longer, as tools use it without the hub knowing.
const (
	idleClose      = 10 * time.Minute
	idleTunnelPort = 30 * time.Minute
	sessionIdle    = 30 * time.Minute
)

// ErrPasswordNeeded: the connection does not keep its password and none was given since the
// hub started.
var ErrPasswordNeeded = errors.New("password_needed")

type live struct {
	c   Connection
	tun *tunnel
	sql *sqlEngine
	kv  *kvEngine
	at  time.Time
	ver string
	ms  int64

	// the other databases of a PostgreSQL server, each its own pool over the same way in
	dial   DialFunc
	pw     string
	mu     sync.Mutex
	others map[string]*otherDB
}

// otherDB is the pool of a PostgreSQL database other than the main one.
type otherDB struct {
	e  *sqlEngine
	at time.Time
}

// maxOtherDBs bounds the other databases open at once; the least recently used closes first.
const maxOtherDBs = 8

func (l *live) close() {
	if l.sql != nil {
		l.sql.close()
	}
	l.mu.Lock()
	for n, o := range l.others {
		o.e.close()
		delete(l.others, n)
	}
	l.mu.Unlock()
	if l.kv != nil {
		l.kv.close()
	}
	if l.tun != nil {
		l.tun.close(nil)
	}
}

func (l *live) used() time.Time {
	t := l.at
	if l.tun != nil {
		if u := time.Unix(0, l.tun.used.Load()); u.After(t) {
			t = u
		}
	}
	return t
}

// Service holds the open connections of every project.
type Service struct {
	Store *Store
	// Machine gives a machine of the hub by id, for connections reached through one.
	Machine func(id string) (machine.Host, bool)

	mu        sync.Mutex
	live      map[string]*live
	opening   map[string]*sync.Mutex
	passwords map[string]string
	stop      chan struct{}
	once      sync.Once
}

// NewService makes the service of a store.
func NewService(st *Store) *Service {
	return &Service{Store: st, live: map[string]*live{}, opening: map[string]*sync.Mutex{}, passwords: map[string]string{}, stop: make(chan struct{})}
}

// Start reaps idle connections.
func (s *Service) Start() {
	go func() {
		t := time.NewTicker(time.Minute)
		defer t.Stop()
		for {
			select {
			case <-s.stop:
				return
			case <-t.C:
				s.reap()
			}
		}
	}()
}

// Close closes every connection.
func (s *Service) Close() {
	s.once.Do(func() { close(s.stop) })
	s.mu.Lock()
	for id, l := range s.live {
		l.close()
		delete(s.live, id)
	}
	s.mu.Unlock()
}

func (s *Service) reap() {
	s.mu.Lock()
	defer s.mu.Unlock()
	for id, l := range s.live {
		idle := idleClose
		if l.tun != nil && l.tun.ln != nil {
			idle = idleTunnelPort
		}
		if l.tun != nil && !l.tun.alive() || time.Since(l.used()) > idle {
			l.close()
			delete(s.live, id)
			continue
		}
		if l.sql != nil {
			l.sql.reap(sessionIdle)
		}
		l.reapOthers(idleClose)
	}
}

// reapOthers closes the other databases unused for idle.
func (l *live) reapOthers(idle time.Duration) {
	l.mu.Lock()
	defer l.mu.Unlock()
	for n, o := range l.others {
		o.e.reap(sessionIdle)
		if time.Since(o.at) > idle && o.e.idle() {
			o.e.close()
			delete(l.others, n)
		}
	}
}

// other gives the pool of another PostgreSQL database, opening it the first time.
func (l *live) other(ctx context.Context, name string, st *Store) (*sqlEngine, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if o := l.others[name]; o != nil {
		o.at = time.Now()
		return o.e, nil
	}
	if len(l.others) >= maxOtherDBs {
		var oldest string
		for n, o := range l.others {
			if o.e.idle() && (oldest == "" || o.at.Before(l.others[oldest].at)) {
				oldest = n
			}
		}
		if oldest == "" {
			return nil, fmt.Errorf("%d other databases hold an open transaction: finish one first", len(l.others))
		}
		l.others[oldest].e.close()
		delete(l.others, oldest)
	}
	c := l.c
	c.Database = name
	e, err := newSQLEngine(ctx, c, l.pw, l.dial, st)
	if err != nil {
		return nil, err
	}
	if l.others == nil {
		l.others = map[string]*otherDB{}
	}
	l.others[name] = &otherDB{e: e, at: time.Now()}
	return e, nil
}

// Drop closes a connection (its settings changed, or it was removed).
func (s *Service) Drop(id string) {
	s.mu.Lock()
	l := s.live[id]
	delete(s.live, id)
	delete(s.passwords, id)
	s.mu.Unlock()
	if l != nil {
		l.close()
	}
}

// SetPassword keeps a password in memory for a connection that does not save it.
func (s *Service) SetPassword(id, pw string) {
	s.mu.Lock()
	s.passwords[id] = pw
	s.mu.Unlock()
	s.Drop2(id)
}

// Drop2 closes the live connection but keeps the password given in memory.
func (s *Service) Drop2(id string) {
	s.mu.Lock()
	l := s.live[id]
	delete(s.live, id)
	s.mu.Unlock()
	if l != nil {
		l.close()
	}
}

func (s *Service) lockOpening(id string) func() {
	s.mu.Lock()
	m := s.opening[id]
	if m == nil {
		m = &sync.Mutex{}
		s.opening[id] = m
	}
	s.mu.Unlock()
	m.Lock()
	return m.Unlock
}

// dialer builds how the hub reaches a connection's database, opening its tunnel if it has one.
func (s *Service) dialer(ctx context.Context, c Connection, sec opened) (DialFunc, *tunnel, []HopResult, error) {
	timeout := time.Duration(c.Reach.TimeoutSec) * time.Second
	switch c.Reach.Kind {
	case ReachMachine:
		if s.Machine == nil {
			return nil, nil, nil, errors.New("no machines")
		}
		h, ok := s.Machine(c.Reach.MachineID)
		if !ok {
			return nil, nil, nil, fmt.Errorf("the machine %s is not there anymore", c.Reach.MachineID)
		}
		return func(ctx context.Context, _, addr string) (net.Conn, error) {
			conn, err := machine.Dial(ctx, h, addr)
			if errors.Is(err, machine.ErrForwardingDisabled) {
				return nil, errors.New("the machine's SSH server refuses port forwarding (AllowTcpForwarding no)")
			}
			if errors.Is(err, machine.ErrNotConnected) {
				return nil, errors.New("the machine is not connected: connect it in Machines first")
			}
			if err != nil {
				return nil, err
			}
			return deadlined(conn), nil
		}, nil, nil, nil
	case ReachSSH:
		var hops []hopCfg
		if c.Reach.ConfigHost != "" {
			var err error
			if hops, err = hopsFromConfig(c.Reach.ConfigHost); err != nil {
				return nil, nil, nil, err
			}
		} else {
			for i, h := range c.Reach.Hops {
				hc := hopCfg{Hop: h}
				if i < len(sec.HopSecrets) {
					hc.secret = sec.HopSecrets[i]
				}
				if i < len(sec.HopKeys) {
					hc.key = sec.HopKeys[i]
				}
				hops = append(hops, hc)
			}
		}
		remote := net.JoinHostPort(orDefault(c.Reach.RemoteHost, c.Host), strconv.Itoa(orInt(c.Reach.RemotePort, c.Port)))
		t, res, err := openTunnel(ctx, hops, remote, timeout, time.Duration(c.Reach.KeepAliveSec)*time.Second)
		if err != nil {
			return nil, nil, res, err
		}
		return func(ctx context.Context, n, _ string) (net.Conn, error) { return t.dial(ctx, n, remote) }, t, res, nil
	}
	d := net.Dialer{Timeout: timeout, KeepAlive: 30 * time.Second}
	return d.DialContext, nil, nil, nil
}

func orInt(v, d int) int {
	if v == 0 {
		return d
	}
	return v
}

func (s *Service) openLive(ctx context.Context, c Connection, sec opened) (*live, []HopResult, error) {
	start := time.Now()
	dial, tun, hops, err := s.dialer(ctx, c, sec)
	if err != nil {
		return nil, hops, err
	}
	l := &live{c: c, tun: tun, at: time.Now(), dial: dial, pw: sec.Password}
	if c.Driver.IsSQL() {
		var e *sqlEngine
		if c.Driver == SQLite && c.Reach.Kind != ReachDirect {
			e, err = s.remoteSQLite(ctx, c, tun)
		} else {
			e, err = newSQLEngine(ctx, c, sec.Password, dial, s.Store)
		}
		if err != nil {
			l.close()
			return nil, hops, err
		}
		l.sql, l.ver = e, e.ver
	} else {
		e, err := newKVEngine(ctx, c, sec.Password, dial)
		if err != nil {
			l.close()
			return nil, hops, err
		}
		l.kv, l.ver = e, e.ver
	}
	l.ms = time.Since(start).Milliseconds()
	return l, hops, nil
}

// remoteSQLite opens a SQLite file on a server, with the server's sqlite3: on a machine of the
// hub, or at the end of the connection's own SSH tunnel.
func (s *Service) remoteSQLite(ctx context.Context, c Connection, tun *tunnel) (*sqlEngine, error) {
	var start liteStart
	switch {
	case c.Reach.Kind == ReachMachine:
		if s.Machine == nil {
			return nil, errors.New("no machines")
		}
		h, ok := s.Machine(c.Reach.MachineID)
		if !ok {
			return nil, fmt.Errorf("the machine %s is not there anymore", c.Reach.MachineID)
		}
		start = machineStart(h)
	case tun != nil:
		start = tunnelStart(tun)
	default:
		return nil, errors.New("no way to the server")
	}
	return newRemoteSQLite(ctx, c, start, s.Store)
}

func (s *Service) get(ctx context.Context, id string) (*live, error) {
	c, ok := s.Store.Get(id)
	if !ok {
		return nil, ErrNotFound
	}
	s.mu.Lock()
	l := s.live[id]
	s.mu.Unlock()
	if l != nil && l.c.UpdatedAt.Equal(c.UpdatedAt) && (l.tun == nil || l.tun.alive()) {
		l.at = time.Now()
		return l, nil
	}
	unlock := s.lockOpening(id)
	defer unlock()
	s.mu.Lock()
	l = s.live[id]
	s.mu.Unlock()
	if l != nil && l.c.UpdatedAt.Equal(c.UpdatedAt) && (l.tun == nil || l.tun.alive()) {
		return l, nil
	}
	if l != nil {
		l.close()
	}
	sec, err := s.Store.secrets(id)
	if err != nil {
		return nil, err
	}
	if !c.SavePassword && c.User != "" {
		s.mu.Lock()
		pw, ok := s.passwords[id]
		s.mu.Unlock()
		if !ok {
			return nil, ErrPasswordNeeded
		}
		sec.Password = pw
	}
	l, _, err = s.openLive(ctx, c, sec)
	if err != nil {
		return nil, err
	}
	if c.Reach.Kind == ReachSSH && c.Reach.OpenLocal && l.tun != nil {
		if err := l.tun.listen(c.Reach.LocalPort); err != nil {
			l.close()
			return nil, err
		}
	}
	s.mu.Lock()
	s.live[id] = l
	s.mu.Unlock()
	return l, nil
}

// SQL gives the open SQL engine of a connection.
func (s *Service) SQL(ctx context.Context, id string) (*sqlEngine, error) {
	l, err := s.get(ctx, id)
	if err != nil {
		return nil, err
	}
	if l.sql == nil {
		return nil, invalid("not an SQL connection")
	}
	return l.sql, nil
}

// SQLFor gives the engine of a connection's database and the schema to use there. database ""
// is the main one; on MySQL a database is a schema, and schema alone (older callers) names it.
// A database the connection does not show is refused.
func (s *Service) SQLFor(ctx context.Context, c Connection, database, schema string) (*sqlEngine, string, error) {
	if c.Driver != Postgres {
		if database == "" {
			database = schema
		}
		if !c.Shows(database) {
			return nil, "", notShown(c, database)
		}
		e, err := s.SQL(ctx, c.ID)
		return e, database, err
	}
	if !c.Shows(database) {
		return nil, "", notShown(c, database)
	}
	l, err := s.get(ctx, c.ID)
	if err != nil {
		return nil, "", err
	}
	if l.sql == nil {
		return nil, "", invalid("not an SQL connection")
	}
	if database == "" || database == l.c.MainDatabase() {
		return l.sql, schema, nil
	}
	e, err := l.other(ctx, database, s.Store)
	return e, schema, err
}

func notShown(c Connection, database string) error {
	return invalid("%q is not shown on the connection %s: choose it in the connection's Databases", database, c.Name)
}

// Databases lists the databases a connection shows, the main one marked; chosen ones the server
// does not have are marked missing.
func (s *Service) Databases(ctx context.Context, c Connection) ([]DBInfo, error) {
	e, err := s.SQL(ctx, c.ID)
	if err != nil {
		return nil, err
	}
	all, err := e.Databases(ctx)
	if err != nil {
		return nil, err
	}
	return pickDatabases(c, all), nil
}

// pickDatabases keeps the databases of a server the connection shows.
func pickDatabases(c Connection, all []DBInfo) []DBInfo {
	main := c.MainDatabase()
	out := []DBInfo{}
	if c.Databases.Mode == DatabasesOnly {
		for _, n := range c.Databases.List {
			d := DBInfo{Name: n, Bytes: -1, Tables: -1, Missing: true}
			for _, x := range all {
				if x.Name == n {
					d = x
				}
			}
			out = append(out, d)
		}
	} else {
		for _, d := range all {
			if !d.System || c.Databases.ShowSystem || d.Name == main {
				out = append(out, d)
			}
		}
	}
	for i := range out {
		out[i].Main = out[i].Name == main
	}
	return out
}

// KV gives the open key-value engine of a connection.
func (s *Service) KV(ctx context.Context, id string) (*kvEngine, error) {
	l, err := s.get(ctx, id)
	if err != nil {
		return nil, err
	}
	if l.kv == nil {
		return nil, invalid("not a key-value connection")
	}
	return l.kv, nil
}

// Status is what the hub knows of a connection right now.
type Status struct {
	Connected bool   `json:"connected"`
	Version   string `json:"version,omitempty"`
	Since     string `json:"since,omitempty"`
	Tunnel    bool   `json:"tunnel"`
	LocalPort int    `json:"localPort,omitempty"`
	// PasswordNeeded: the password is asked, as it is not saved
	PasswordNeeded bool   `json:"passwordNeeded,omitempty"`
	Error          string `json:"error,omitempty"`
}

// StatusOf says whether a connection is open, without opening it.
func (s *Service) StatusOf(id string) Status {
	c, ok := s.Store.Get(id)
	if !ok {
		return Status{}
	}
	s.mu.Lock()
	l := s.live[id]
	_, havePW := s.passwords[id]
	s.mu.Unlock()
	st := Status{PasswordNeeded: !c.SavePassword && c.User != "" && !havePW}
	if l == nil {
		return st
	}
	st.Connected, st.Version, st.Since = true, l.ver, l.at.UTC().Format(time.RFC3339)
	if l.tun != nil {
		st.Tunnel = true
		st.Connected = l.tun.alive()
		if l.tun.ln != nil {
			st.LocalPort = c.Reach.LocalPort
		}
		if err, ok := l.tun.err.Load().(error); ok && err != nil {
			st.Error = err.Error()
		}
	}
	return st
}

// TestResult is how a test of a connection's settings went.
type TestResult struct {
	OK      bool        `json:"ok"`
	Version string      `json:"version,omitempty"`
	MS      int64       `json:"ms"`
	Hops    []HopResult `json:"hops,omitempty"`
	Tables  int         `json:"tables"`
	Keys    int64       `json:"keys"`
	// Databases of the server (SQL), every one, for choosing those the connection shows
	Databases []DBInfo      `json:"databases,omitempty"`
	Error     string        `json:"error,omitempty"`
	HostKey   *HostKeyError `json:"hostKey,omitempty"`
}

// Test opens a connection with unsaved settings (secrets from sec, else those kept for id),
// says how it went and closes it.
func (s *Service) Test(ctx context.Context, c Connection, sec Secrets, id string) (*TestResult, error) {
	if err := normalize(&c); err != nil {
		return nil, err
	}
	var o opened
	if id != "" {
		kept, err := s.Store.secrets(id)
		if err == nil {
			o = kept
		}
		s.mu.Lock()
		if pw, ok := s.passwords[id]; ok && o.Password == "" {
			o.Password = pw
		}
		s.mu.Unlock()
	}
	if sec.Password != nil {
		o.Password = *sec.Password
	}
	for len(o.HopSecrets) < len(c.Reach.Hops) {
		o.HopSecrets = append(o.HopSecrets, "")
	}
	for len(o.HopKeys) < len(c.Reach.Hops) {
		o.HopKeys = append(o.HopKeys, "")
	}
	o.HopSecrets, o.HopKeys = o.HopSecrets[:len(c.Reach.Hops)], o.HopKeys[:len(c.Reach.Hops)]
	for i := range c.Reach.Hops {
		if i < len(sec.HopSecrets) && sec.HopSecrets[i] != nil {
			o.HopSecrets[i] = *sec.HopSecrets[i]
		}
		if i < len(sec.HopKeys) && sec.HopKeys[i] != nil {
			o.HopKeys[i] = *sec.HopKeys[i]
		}
	}
	c.ID = ""
	start := time.Now()
	l, hops, err := s.openLive(ctx, c, o)
	r := &TestResult{Hops: hops, MS: time.Since(start).Milliseconds()}
	if err != nil {
		var hk *HostKeyError
		if errors.As(err, &hk) {
			r.HostKey = hk
		}
		r.Error = Friendly(err)
		return r, nil
	}
	defer l.close()
	r.OK, r.Version = true, l.ver
	if l.sql != nil {
		if sc, err := l.sql.Schema(ctx, ""); err == nil {
			r.Tables = len(sc.Tables)
		}
		if dbs, err := l.sql.Databases(ctx); err == nil {
			r.Databases = dbs
		}
	}
	if l.kv != nil {
		r.Keys, _ = l.kv.rc.DBSize(ctx).Result()
	}
	return r, nil
}

// Friendly turns driver errors into what to do about them.
func Friendly(err error) string {
	m := err.Error()
	low := strings.ToLower(m)
	switch {
	case strings.Contains(low, "connection refused"):
		return m + ": nothing listens there. Is the server running, and is the host and port as the hub (or the SSH host) sees it?"
	case strings.Contains(low, "i/o timeout") || strings.Contains(low, "deadline exceeded"):
		return m + ": no answer. A firewall, a wrong address, or the database only listens on the server itself: use the SSH tab"
	case strings.Contains(low, "access denied") || strings.Contains(low, "password authentication failed") || strings.Contains(low, "wrongpass") || strings.Contains(low, "noauth"):
		return m + ": check the user name and the password"
	case strings.Contains(low, "unable to authenticate"):
		return m + ": the SSH server refused the key or the password"
	case strings.Contains(low, "no such host"):
		return m + ": the host name is not known from here; behind a tunnel, it is looked up by the SSH host"
	case strings.Contains(low, "unable to open database file"):
		return m + ": check the path, and that the file and its folder may be read (and written, unless read-only)"
	case strings.Contains(low, "file is not a database"):
		return m + ": the file is not a SQLite database, or it is encrypted"
	case strings.Contains(low, "database is locked"):
		return m + ": another program is writing to the file; try again"
	case strings.Contains(low, "readonly database"):
		return m + ": the file (or its folder) may not be written, or the connection opens it read-only"
	}
	return m
}

// ---- masking for agents --------------------------------------------------------------------------

// Masked says which result columns an agent must not see, by the connection's patterns
// ("*password*", "email", "users.email": a table.column pattern masks that column wherever it shows).
func Masked(patterns []string, cols []ResultColumn) []bool {
	out := make([]bool, len(cols))
	for i, c := range cols {
		name := strings.ToLower(c.Name)
		for _, p := range patterns {
			p = strings.ToLower(strings.TrimSpace(p))
			if p == "" {
				continue
			}
			if j := strings.LastIndexByte(p, '.'); j >= 0 && !strings.ContainsAny(p[:j], "*?") {
				p = p[j+1:]
			}
			if ok, _ := path.Match(p, name); ok {
				out[i] = true
				break
			}
		}
	}
	return out
}

// MaskRows replaces the masked cells of rows with •••.
func MaskRows(mask []bool, rows [][]any) {
	for _, r := range rows {
		for i := range r {
			if i < len(mask) && mask[i] && r[i] != nil {
				r[i] = "•••"
			}
		}
	}
}
