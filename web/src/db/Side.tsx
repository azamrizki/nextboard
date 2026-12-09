// The Databases side view (docs/API-db.md; mockups 1, 2 and 4, db-multi-database 1): the project's
// connections as cards, each unfolded into a tree as DBeaver's: its databases (those it shows),
// on PostgreSQL their schemas, then tables, views and routines; several at once. Then the saved
// queries and the chosen connection's history; a Redis connection with its databases and server.
// Picking something opens it as an editor tab. On a phone the same list, as cards (mockup 7).

import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { errorMessage } from '../api';
import { Button } from '../components/Button';
import { Icon } from '../components/Icon';
import { Menu, type MenuEntry } from '../components/Menu';
import { toast } from '../components/Toast';
import { dbApi } from './api';
import { DriverMark, EnvTag, useConfirmRunner } from './Confirm';
import { connWhere, useMachineName } from './where';
import { EditConnection, NewConnection } from './ConnectionDialog';
import { bumpSchema, useConnections, useQueries, useSchemaRev, useStatus } from './store';
import type { DbTarget } from './tabs';
import { isFile, isKV, type Connection, type DbInfo, type HistoryItem, type KVInfo, type Schema } from './types';

export function compactNum(n: number): string {
  if (n < 0) return '';
  if (n < 1000) return String(n);
  if (n < 1e6) return `${(n / 1000).toFixed(n < 1e4 ? 1 : 0)}k`;
  return `${(n / 1e6).toFixed(n < 1e7 ? 1 : 0)}M`;
}

const SEL_KEY = (pid: string) => `nb.db.side.${pid}`;
const SHUT_KEY = (pid: string) => `nb.db.side.folded.${pid}`;
const OPEN_KEY = (pid: string) => `nb.db.side.open.${pid}`;

export interface DbSideProps {
  projectId: string;
  /** the tab in front: its connection is chosen, its table marked */
  active?: DbTarget;
  onOpen: (t: DbTarget, sql?: string) => void;
  /** a phone: cards, as its mockup */
  phone?: boolean;
}

export function DbSide({ projectId, active, onOpen, phone }: DbSideProps) {
  const { list, loaded } = useConnections(projectId);
  const [sel, setSel] = useState<string>(() => {
    try {
      return localStorage.getItem(SEL_KEY(projectId)) ?? '';
    } catch {
      return '';
    }
  });
  // the connections unfolded into their databases, several at once; none kept: the chosen one
  const [unfolded, setUnfolded] = useState<Record<string, boolean>>(() => {
    try {
      const kept = localStorage.getItem(OPEN_KEY(projectId));
      if (kept) return JSON.parse(kept) as Record<string, boolean>;
      // the older single fold of the chosen connection
      return localStorage.getItem(SHUT_KEY(projectId)) === '1' ? { [localStorage.getItem(SEL_KEY(projectId)) ?? '']: false } : {};
    } catch {
      return {};
    }
  });
  const [creating, setCreating] = useState(false);
  const [editing, setEditing] = useState('');
  const machineName = useMachineName();
  const chosen = list.find((c) => c.id === sel) ?? list[0];
  const isOpen = (id: string) => unfolded[id] ?? id === chosen?.id;
  const setOpen = (id: string, v: boolean) => setUnfolded((u) => ({ ...u, [id]: v }));

  // the tab in front chooses its connection, unfolded
  const activeConn = active && active.kind !== 'home' ? active.conn : '';
  const lastActive = useRef(activeConn);
  useEffect(() => {
    if (activeConn && activeConn !== lastActive.current) {
      setSel(activeConn);
      setOpen(activeConn, true);
    }
    lastActive.current = activeConn;
  }, [activeConn]);
  useEffect(() => {
    try {
      localStorage.setItem(OPEN_KEY(projectId), JSON.stringify(unfolded));
    } catch {
      /* kept in this page */
    }
  }, [projectId, unfolded]);
  useEffect(() => {
    try {
      if (sel) localStorage.setItem(SEL_KEY(projectId), sel);
    } catch {
      /* the choice lives in this page */
    }
  }, [projectId, sel]);

  const choose = (c: Connection) => {
    // the chosen one (by a click or its tab, not only by being first) folds or unfolds; another is
    // chosen and unfolded, and a Redis connection's keys open
    if (c.id === sel && list.some((x) => x.id === sel)) {
      setOpen(c.id, !isOpen(c.id));
      return;
    }
    setSel(c.id);
    setOpen(c.id, true);
    if (isKV(c.driver)) onOpen({ kind: 'keys', conn: c.id });
  };

  const menu = (): MenuEntry[] => [
    { label: 'New connection', icon: 'plus', onSelect: () => setCreating(true) },
    ...(chosen && !isKV(chosen.driver) ? [{ label: `New SQL editor on ${chosen.name}`, icon: 'fileCode' as const, onSelect: () => onOpen({ kind: 'query', conn: chosen.id, id: '' }) }] : []),
    ...(chosen ? [{ label: `Edit ${chosen.name}`, icon: 'pencil' as const, onSelect: () => setEditing(chosen.id) }] : []),
  ];

  return (
    <section className={`db-side ${phone ? 'is-phone' : ''}`} aria-label="Databases">
      <header className="db-side-h">
        <b>Databases</b>
        <Button size="sm" variant="ghost" iconOnly icon="plus" aria-label="New connection" title="New connection" onClick={() => setCreating(true)} />
        <Menu label="Databases actions" items={menu} />
      </header>
      <div className="db-side-body">
        {phone && <div className="db-cap">Connections</div>}
        {loaded && list.length === 0 && (
          <div className="db-side-empty">
            <Icon name="database" />
            <p>Connect MySQL, MariaDB, PostgreSQL, Redis or Valkey: directly, over a machine of this project or through an SSH tunnel.</p>
            <Button size="sm" variant="primary" icon="plus" onClick={() => setCreating(true)}>
              New connection
            </Button>
          </div>
        )}
        <div className="db-conns" role="list">
          {list.map((c) => (
            <div key={c.id} className="db-conn-item" role="listitem">
              <ConnCard c={c} on={chosen?.id === c.id} expanded={isOpen(c.id)} onChoose={() => choose(c)} onEdit={() => setEditing(c.id)} onNewQuery={() => onOpen({ kind: 'query', conn: c.id, id: '' })} machineName={machineName} phone={phone} />
              {isOpen(c.id) && !isKV(c.driver) && <SqlTree c={c} active={active} onOpen={onOpen} phone={phone} onEdit={() => setEditing(c.id)} />}
              {isOpen(c.id) && isKV(c.driver) && <KvTree c={c} active={active} onOpen={onOpen} />}
            </div>
          ))}
          {phone && list.length > 0 && (
            <button type="button" className="db-new-conn" onClick={() => setCreating(true)}>
              <Icon name="plus" /> New connection
            </button>
          )}
        </div>
        <SavedQueries projectId={projectId} conns={list} active={active} onOpen={onOpen} phone={phone} />
        {chosen && isOpen(chosen.id) && !isKV(chosen.driver) && !phone && <History c={chosen} onOpen={(sql) => onOpen({ kind: 'query', conn: chosen.id, id: '' }, sql)} />}
      </div>
      {creating && <NewConnection projectId={projectId} onClose={() => setCreating(false)} onDone={(c) => choose(c)} />}
      {editing && list.find((c) => c.id === editing) && <EditConnection conn={list.find((c) => c.id === editing)!} onClose={() => setEditing('')} />}
    </section>
  );
}

function ConnCard(p: { c: Connection; on: boolean; expanded: boolean; onChoose: () => void; onEdit: () => void; onNewQuery: () => void; machineName: (id: string) => string; phone?: boolean }) {
  const { c } = p;
  const st = useStatus(c.id);
  const kv = isKV(c.driver);
  const menu = (): MenuEntry[] => [
    ...(kv ? [] : [{ label: 'New SQL editor', icon: 'fileCode' as const, onSelect: p.onNewQuery }]),
    { label: 'Edit connection', icon: 'pencil', onSelect: p.onEdit, shortcut: 'F4' },
    { label: 'Disconnect', icon: 'power', onSelect: () => void dbApi.disconnect(c.id).catch((e) => toast.error(errorMessage(e))) },
  ];
  const where = connWhere(c, st?.version, p.machineName);
  return (
    <div className={`db-conn ${p.on ? 'is-on' : ''}`}>
      <button
        type="button"
        className="db-conn-btn"
        aria-current={p.on ? 'true' : undefined}
        aria-expanded={p.expanded}
        onClick={p.onChoose}
        onKeyDown={(e) => e.key === 'F4' && (e.preventDefault(), p.onEdit())}
        title={st?.error ? `${c.name}: ${st.error}` : `${c.name} · ${where}`}
      >
        <Icon name={p.expanded ? 'chevronDown' : 'chevronRight'} className="db-conn-chev" />
        <DriverMark driver={c.driver} size={p.phone ? 'lg' : undefined} />
        <span className="db-conn-text">
          <span className="db-conn-name">
            <span className="truncate">{c.name}</span>
            {c.security.readOnly && <Icon name="lock" className="db-conn-lock" aria-label="read-only" />}
            {st?.error && <span className="dot dot-danger" aria-label="cannot connect" />}
          </span>
          <span className="db-conn-sub truncate">{where}</span>
        </span>
        <EnvTag env={c.env} />
      </button>
      <Menu label={`Actions for ${c.name}`} items={menu} className="db-conn-menu" />
    </div>
  );
}

function Section({ id, label, count, open, onToggle, children, extra, depth: d }: { id: string; label: string; count?: string | number; open: boolean; onToggle: () => void; children: ReactNode; extra?: ReactNode; depth?: number }) {
  return (
    <div className="db-sec" data-sec={id}>
      <button type="button" className="db-sec-h" aria-expanded={open} onClick={onToggle} style={d !== undefined ? depth(d) : undefined}>
        <Icon name={open ? 'chevronDown' : 'chevronRight'} />
        <span>{label}</span>
        {extra}
        {count !== undefined && <span className="db-sec-n">{count}</span>}
      </button>
      {open && <div className="db-sec-body">{children}</div>}
    </div>
  );
}

function useShut(key: string, init: Record<string, boolean>) {
  const [shut, setShut] = useState<Record<string, boolean>>(() => {
    try {
      return { ...init, ...(JSON.parse(localStorage.getItem(key) ?? '{}') as Record<string, boolean>) };
    } catch {
      return init;
    }
  });
  const toggle = (id: string) =>
    setShut((s) => {
      const n = { ...s, [id]: !s[id] };
      try {
        localStorage.setItem(key, JSON.stringify(n));
      } catch {
        /* kept in this page */
      }
      return n;
    });
  return [shut, toggle] as const;
}

const SYSTEM_KEY = '\u0000system';

/** A database's tables, views and routines, a schema's on PostgreSQL. */
interface Place {
  database: string;
  schema: string;
}

function SqlTree({ c, active, onOpen, phone, onEdit }: { c: Connection; active?: DbTarget; onOpen: DbSideProps['onOpen']; phone?: boolean; onEdit: () => void }) {
  const [dbs, setDbs] = useState<DbInfo[] | null>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [q, setQ] = useState('');
  const rev = useSchemaRev(c.id);
  const [run, dialog] = useConfirmRunner(c);

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const r = await run(() => dbApi.databases(c.id));
      if (r) setDbs(r.databases);
      else setError('The password is needed to connect.');
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setLoading(false);
    }
  }, [c.id, run]);

  useEffect(() => {
    void load();
    // again when the connection or its tables change
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [c.id, c.updatedAt, rev]);

  const user = (dbs ?? []).filter((d) => !d.system || d.main);
  const system = (dbs ?? []).filter((d) => d.system && !d.main);
  const node = (d: DbInfo) => <DbNode key={d.name} c={c} d={d} q={q} active={active} onOpen={onOpen} run={run} onEdit={onEdit} rev={rev} />;
  return (
    <div className="db-tree" role="tree" aria-label={`${c.name} schema`}>
      {!phone && (dbs?.length ?? 0) > 0 && (
        <label className="db-filter-in">
          <Icon name="search" />
          <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Filter databases and tables" aria-label="Filter databases and tables" />
        </label>
      )}
      {loading && !dbs && (
        <div className="db-side-msg">
          <span className="spinner" /> Connecting…
        </div>
      )}
      {error && (
        <div className="db-side-msg is-err">
          <span>{error}</span>
          <Button size="sm" variant="ghost" icon="refresh" onClick={() => void load()}>
            Retry
          </Button>
        </div>
      )}
      {dbs && dbs.length === 0 && <div className="db-side-msg">No database to show: choose some in the connection’s Databases.</div>}
      {user.map(node)}
      {system.length > 0 && <SystemGroup c={c} count={system.length} q={q}>{system.map(node)}</SystemGroup>}
      {dialog}
    </div>
  );
}

function SystemGroup({ c, count, q, children }: { c: Connection; count: number; q: string; children: ReactNode }) {
  const [open, toggle] = useFold(`${c.id}/${SYSTEM_KEY}`, false);
  return (
    <>
      <button type="button" className="db-node is-dim" style={depth(1)} aria-expanded={open || !!q} onClick={toggle}>
        <Icon name={open || q ? 'chevronDown' : 'chevronRight'} className="db-node-chev" />
        <Icon name="database" />
        <span className="truncate">System databases</span>
        <span className="db-it-n">{count}</span>
      </button>
      {(open || q) && children}
    </>
  );
}

// the folds of the databases and schemas, kept in this browser
const FOLD_KEY = 'nb.db.side.folds';

function useFold(id: string, init: boolean): [boolean, () => void, (v: boolean) => void] {
  const [open, setOpenState] = useState<boolean>(() => {
    try {
      const v = (JSON.parse(localStorage.getItem(FOLD_KEY) ?? '{}') as Record<string, boolean>)[id];
      return v ?? init;
    } catch {
      return init;
    }
  });
  const set = useCallback(
    (v: boolean) => {
      setOpenState(v);
      try {
        const all = JSON.parse(localStorage.getItem(FOLD_KEY) ?? '{}') as Record<string, boolean>;
        all[id] = v;
        localStorage.setItem(FOLD_KEY, JSON.stringify(all));
      } catch {
        /* kept in this page */
      }
    },
    [id],
  );
  return [open, () => set(!open), set];
}

const depth = (d: number) => ({ '--d': d }) as CSSProperties;

function bytesText(n: number): string {
  if (n < 0) return '';
  if (n < 1024 * 1024) return `${Math.max(1, Math.round(n / 1024))} KB`;
  if (n < 1024 ** 3) return `${Math.round(n / 1024 ** 2)} MB`;
  return `${(n / 1024 ** 3).toFixed(1)} GB`;
}

interface NodeProps {
  c: Connection;
  q: string;
  active?: DbTarget;
  onOpen: DbSideProps['onOpen'];
  run: ReturnType<typeof useConfirmRunner>[0];
  rev: number;
}

function DbNode({ c, d, q, active, onOpen, run, onEdit, rev }: NodeProps & { d: DbInfo; onEdit: () => void }) {
  const pg = c.driver === 'postgres';
  const [open, toggle, setOpen] = useFold(`${c.id}/${d.name}`, !!d.main);
  const [sc, setSc] = useState<Schema | null>(null);
  const [error, setError] = useState('');
  const match = (n: string) => !q || n.toLowerCase().includes(q.toLowerCase());
  const hit = match(d.name);

  useEffect(() => {
    if (!open || d.missing) return;
    let live = true;
    setError('');
    // MySQL: the database is the schema; PostgreSQL: its schemas and the first one's tables
    void run(() => (pg ? dbApi.schema(c.id, '', d.name) : dbApi.schema(c.id, d.name)))
      .then((r) => live && r?.schema && setSc(r.schema))
      .catch((e) => live && setError(errorMessage(e)));
    return () => {
      live = false;
    };
  }, [open, c.id, d.name, d.missing, pg, run, rev]);

  // a filter shows a database by its name, or by the tables it has loaded
  const objHit = !!sc && [...(sc.tables ?? []), ...(sc.views ?? [])].some((t) => match(t.name));
  if (q && !hit && !(open && (objHit || pg))) return null;

  const newEditor = () => onOpen({ kind: 'query', conn: c.id, id: '', database: d.name });
  const save = async (patch: Partial<Connection>, done: string) => {
    try {
      await dbApi.replace(c.id, { ...c, ...patch }, {});
      toast.success(done);
    } catch (e) {
      toast.error(errorMessage(e));
    }
  };
  const menu = (): MenuEntry[] => [
    { label: 'New SQL editor here', icon: 'fileCode', onSelect: newEditor, disabled: d.missing },
    { label: 'Refresh', icon: 'refresh', onSelect: () => bumpSchema(c.id) },
    ...(d.main ? [] : [{ label: 'Make it the main database', icon: 'star' as const, onSelect: () => void save({ database: d.name }, `${d.name} is the main database`) }]),
    ...(c.databases?.mode === 'only' && !d.main
      ? [{ label: 'Hide from the list', icon: 'eyeOff' as const, onSelect: () => void save({ databases: { ...c.databases, mode: 'only', list: (c.databases?.list ?? []).filter((x) => x !== d.name) } }, `${d.name} is hidden`) }]
      : []),
    { label: 'Copy name', icon: 'copy', onSelect: () => void navigator.clipboard?.writeText(d.name) },
    // a SQLite file is one database
    ...(isFile(c.driver) ? [] : ['sep' as const, { label: 'Choose databases…', icon: 'pencil' as const, onSelect: onEdit }]),
  ];
  const tip = d.missing ? `${d.name} is not on the server` : [d.tables >= 0 ? `${d.tables} tables` : '', bytesText(d.bytes)].filter(Boolean).join(' · ');
  const showOpen = open || (!!q && !hit && objHit);
  return (
    <>
      <div className={`db-node-row ${d.missing || d.system ? 'is-dim' : ''}`}>
        <button
          type="button"
          className="db-node"
          style={depth(1)}
         
          aria-expanded={d.missing ? undefined : showOpen}
          aria-label={`Database ${d.name}`}
          onClick={() => !d.missing && toggle()}
          onKeyDown={(e) => e.key === 'ArrowRight' && setOpen(true)}
          title={tip || undefined}
        >
          <Icon name={showOpen ? 'chevronDown' : 'chevronRight'} className="db-node-chev" />
          <Icon name="database" className="db-node-db" />
          <span className="truncate">{d.name}</span>
          {d.main && <span className="db-main-tag">main</span>}
          {d.missing && <span className="db-it-n">not found</span>}
          {!d.missing && !showOpen && d.tables >= 0 && <span className="db-it-n">{d.tables}</span>}
        </button>
        <Menu label={`Actions for ${d.name}`} items={menu} className="db-node-menu" />
      </div>
      {showOpen && error && <div className="db-side-msg is-err" style={depth(2)}>{error}</div>}
      {showOpen && !sc && !error && (
        <div className="db-side-msg" style={depth(2)}>
          <span className="spinner" /> Loading…
        </div>
      )}
      {showOpen && sc && !pg && <Objects c={c} sc={sc} at={{ database: d.name, schema: d.name }} d={2} q={hit ? '' : q} active={active} onOpen={onOpen} />}
      {showOpen &&
        sc &&
        pg &&
        (sc.schemas ?? sc.databases ?? []).map((s) => <SchemaNode key={s} c={c} database={d.name} schema={s} first={s === sc.current ? sc : null} q={hit ? '' : q} active={active} onOpen={onOpen} run={run} rev={rev} />)}
    </>
  );
}

function SchemaNode({ c, database, schema, first, q, active, onOpen, run, rev }: NodeProps & { database: string; schema: string; first: Schema | null }) {
  const [open, toggle] = useFold(`${c.id}/${database}/${schema}`, !!first);
  const [sc, setSc] = useState<Schema | null>(first);
  const [error, setError] = useState('');
  const match = (n: string) => !q || n.toLowerCase().includes(q.toLowerCase());
  useEffect(() => setSc(first), [first]);
  useEffect(() => {
    if (!open || first) return;
    let live = true;
    void run(() => dbApi.schema(c.id, schema, database))
      .then((r) => live && r?.schema && setSc(r.schema))
      .catch((e) => live && setError(errorMessage(e)));
    return () => {
      live = false;
    };
  }, [open, first, c.id, database, schema, run, rev]);
  const hit = match(schema);
  const objHit = !!sc && [...(sc.tables ?? []), ...(sc.views ?? [])].some((t) => match(t.name));
  if (q && !hit && !objHit) return null;
  const showOpen = open || (!!q && objHit);
  return (
    <>
      <button type="button" className="db-node" style={depth(2)} aria-expanded={showOpen} aria-label={`Schema ${schema}`} onClick={toggle}>
        <Icon name={showOpen ? 'chevronDown' : 'chevronRight'} className="db-node-chev" />
        <Icon name="folder" className="db-node-schema" />
        <span className="truncate">{schema}</span>
        {sc && !showOpen && <span className="db-it-n">{sc.tables?.length ?? 0}</span>}
      </button>
      {showOpen && error && <div className="db-side-msg is-err" style={depth(3)}>{error}</div>}
      {showOpen && sc && <Objects c={c} sc={sc} at={{ database, schema }} d={3} q={hit ? '' : q} active={active} onOpen={onOpen} />}
    </>
  );
}

function Objects({ c, sc, at, d, q, active, onOpen }: { c: Connection; sc: Schema; at: Place; d: number; q: string; active?: DbTarget; onOpen: DbSideProps['onOpen'] }) {
  const pg = c.driver === 'postgres';
  const key = `${c.id}/${at.database}/${at.schema}`;
  const [tablesOpen, toggleTables] = useFold(`${key}/tables`, true);
  const [viewsOpen, toggleViews] = useFold(`${key}/views`, false);
  const [routinesOpen, toggleRoutines] = useFold(`${key}/routines`, false);
  const match = (n: string) => !q || n.toLowerCase().includes(q.toLowerCase());
  const dbOf = pg ? { database: at.database } : {};
  const isOn = (name: string) =>
    active?.kind === 'table' &&
    active.conn === c.id &&
    active.table === name &&
    active.schema === at.schema &&
    !active.filter &&
    (!pg || (active.database ?? c.database ?? 'postgres') === at.database);

  const items = (k: 'tables' | 'views' | 'routines', icon: 'table' | 'eye' | 'braces') =>
    (sc[k] ?? [])
      .filter((t) => match(t.name))
      .map((t) => (
        <button
          key={t.name}
          type="button"
         
          className={`db-it ${k !== 'routines' && isOn(t.name) ? 'is-on' : ''}`}
          style={depth(d + 1)}
          onClick={() =>
            k === 'routines'
              ? onOpen({ kind: 'query', conn: c.id, id: '', database: at.database }, pg ? `SELECT ${t.name}();` : `CALL ${t.name}();`)
              : onOpen({ kind: 'table', conn: c.id, schema: at.schema, table: t.name, ...dbOf })
          }
          title={t.rows >= 0 && k === 'tables' ? `≈${t.rows.toLocaleString()} rows` : t.type}
        >
          <Icon name={icon} />
          <span className="truncate">{t.name}</span>
          {k === 'tables' && t.rows >= 0 && <span className="db-it-n">{compactNum(t.rows)}</span>}
        </button>
      ));
  const views = items('views', 'eye');
  const routines = items('routines', 'braces');
  return (
    <>
      <Section id="tables" label="Tables" count={sc.tables?.length ?? 0} open={tablesOpen || !!q} onToggle={toggleTables} depth={d}>
        {items('tables', 'table')}
        {(sc.tables?.length ?? 0) === 0 && (
          <div className="db-side-msg" style={depth(d + 1)}>
            No table in {at.schema || 'this database'}.
          </div>
        )}
      </Section>
      {(sc.views?.length ?? 0) > 0 && (!q || views.length > 0) && (
        <Section id="views" label="Views" count={sc.views!.length} open={viewsOpen || !!q} onToggle={toggleViews} depth={d}>
          {views}
        </Section>
      )}
      {(sc.routines?.length ?? 0) > 0 && !q && (
        <Section id="routines" label={pg ? 'Functions' : 'Routines'} count={sc.routines!.length} open={routinesOpen} onToggle={toggleRoutines} depth={d}>
          {routines}
        </Section>
      )}
    </>
  );
}

function KvTree({ c, active, onOpen }: { c: Connection; active?: DbTarget; onOpen: DbSideProps['onOpen'] }) {
  const [info, setInfo] = useState<KVInfo | null>(null);
  const [error, setError] = useState('');
  const [shut, toggle] = useShut('nb.db.side.shut', {});
  const [run, dialog] = useConfirmRunner(c);
  useEffect(() => {
    let live = true;
    void run(() => dbApi.schema(c.id))
      .then((r) => live && setInfo(r?.kv ?? null))
      .catch((e) => live && setError(errorMessage(e)));
    return () => {
      live = false;
    };
  }, [c.id, run]);
  const dbs = info ? Object.entries(info.dbs).sort((a, b) => Number(a[0]) - Number(b[0])) : [];
  return (
    <div className="db-tree" aria-label={`${c.name} server`}>
      {error && <div className="db-side-msg is-err">{error}</div>}
      {!info && !error && (
        <div className="db-side-msg">
          <span className="spinner" /> Connecting…
        </div>
      )}
      {info && (
        <>
          <Section id="kvdbs" label="Databases" count={`${dbs.length} with keys`} open={!shut.kvdbs} onToggle={() => toggle('kvdbs')}>
            {dbs.map(([n, keys]) => (
              <button key={n} type="button" className={`db-it ${active?.kind === 'keys' && active.conn === c.id && (active.db ?? c.redisDb ?? 0) === Number(n) ? 'is-on' : ''}`} onClick={() => onOpen({ kind: 'keys', conn: c.id, db: Number(n) })}>
                <Icon name="database" />
                <span>db{n}</span>
                <span className="db-it-n">{keys.toLocaleString()} keys</span>
              </button>
            ))}
          </Section>
          <Section id="kvserver" label="Server" open={!shut.kvserver} onToggle={() => toggle('kvserver')}>
            <div className="db-it is-static">
              <Icon name="chartBar" />
              <span>Memory</span>
              <span className="db-it-n">{info.memory}</span>
            </div>
            <div className="db-it is-static">
              <Icon name="server" />
              <span>Clients</span>
              <span className="db-it-n">{info.clients}</span>
            </div>
            <div className="db-it is-static">
              <Icon name="clock" />
              <span>Slow log</span>
              <span className="db-it-n">{info.slowLog}</span>
            </div>
          </Section>
        </>
      )}
      {dialog}
    </div>
  );
}

function SavedQueries({ projectId, conns, active, onOpen, phone }: { projectId: string; conns: Connection[]; active?: DbTarget; onOpen: DbSideProps['onOpen']; phone?: boolean }) {
  const queries = useQueries(projectId);
  const [shut, toggle] = useShut('nb.db.side.shut', {});
  const sqlConns = useMemo(() => conns.filter((c) => !isKV(c.driver)), [conns]);
  if (queries.length === 0) return null;
  const body = queries.map((q) => {
    const c = conns.find((x) => x.id === q.connectionId) ?? sqlConns[0];
    const on = active?.kind === 'query' && active.id === q.id;
    return (
      <div key={q.id} className="db-it-row">
        <button type="button" className={`db-it ${on ? 'is-on' : ''}`} disabled={!c} onClick={() => c && onOpen({ kind: 'query', conn: c.id, id: q.id })} title={q.sql.slice(0, 400)}>
          <Icon name="file" />
          <span className="truncate">{q.name}.sql</span>
          {phone && c && <span className="db-it-n">{c.name}</span>}
        </button>
        {!phone && (
          <button type="button" className="db-it-x" aria-label={`Delete ${q.name}`} onClick={() => void dbApi.deleteQuery(projectId, q.id).catch((e) => toast.error(errorMessage(e)))}>
            <Icon name="trash" />
          </button>
        )}
      </div>
    );
  });
  if (phone)
    return (
      <>
        <div className="db-cap">Saved queries</div>
        <div className="db-conns">{body}</div>
      </>
    );
  return (
    <Section id="saved" label="Saved queries" count={queries.length} open={!shut.saved} onToggle={() => toggle('saved')}>
      {body}
    </Section>
  );
}

function History({ c, onOpen }: { c: Connection; onOpen: (sql: string) => void }) {
  const [shut, toggle] = useShut('nb.db.side.shut', { history: true });
  const [items, setItems] = useState<HistoryItem[] | null>(null);
  const rev = useSchemaRev(c.id);
  useEffect(() => {
    if (shut.history) return;
    let live = true;
    void dbApi
      .history(c.id, 40)
      .then((r) => live && setItems(r.items))
      .catch(() => live && setItems([]));
    return () => {
      live = false;
    };
  }, [c.id, shut.history, rev]);
  const today = new Date().toDateString();
  const day = items?.[0] ? (new Date(items[0].at).toDateString() === today ? 'Today' : '') : '';
  return (
    <Section id="history" label="History" open={!shut.history} onToggle={() => toggle('history')} extra={day ? <span className="db-sec-n">{day}</span> : undefined}>
      {items?.length === 0 && <div className="db-side-msg">Nothing ran yet.</div>}
      {items?.map((h, i) => (
        <button key={i} type="button" className={`db-it db-hist ${h.error ? 'is-err' : ''}`} onClick={() => onOpen(h.sql)} title={`${h.ms} ms${h.who ? ' · ' + h.who : ''}\n${h.sql.slice(0, 600)}`}>
          <Icon name="history" />
          <span className="mono truncate">{h.sql.replace(/\s+/g, ' ')}</span>
          <span className="db-it-n">{new Date(h.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false })}</span>
        </button>
      ))}
    </Section>
  );
}
