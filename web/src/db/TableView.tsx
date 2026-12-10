// A table of an SQL connection (docs/API-db.md; mockups 1, 7 and 8): its rows with filter chips,
// a raw WHERE, a sort and pages, SmartDB's Ask bar when SmartDB is on; its structure, indexes and
// relations. Cells edit by their column's type (cellType.ts, CellEditor.tsx); edits stay pending
// until Save (Ctrl S) runs them in one transaction, and a value that does not fit holds Save back;
// Review SQL shows the statements first; Ctrl Z and Ctrl Y step back and forth through them. Rows
// picked by their number get a bar of bulk actions, and Tab shows them as records (mockup
// db-table-editor, sections 7 and 8). On a phone the rows are a list and a row a sheet.

import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent as RKeyboardEvent } from 'react';
import { errorMessage } from '../api';
import { Button } from '../components/Button';
import { Icon, type IconName } from '../components/Icon';
import { Menu } from '../components/Menu';
import { Modal } from '../components/Modal';
import { toast } from '../components/Toast';
import { dbApi, downloadExport, type RowsRequest } from './api';
import { boolOf, checkValue, editText, sendValue, specOf, type ColumnSpec } from './cellType';
import { FieldEditor } from './CellEditor';
import { AdvancedCopy } from './ClipDialogs';
import { copyText, DEFAULT_COPY, formatCopy, quickCopy, quoteIdent, sqlLiteral, type CopyFormat, type CopySource } from './clip';
import { useConfirmRunner } from './Confirm';
import { cellText, DataGrid, DELETE_ROW, isNumType, numText, pillTone, type GridColumn, type GridFilters, type Put } from './DataGrid';
import { DistinctPicker } from './DistinctPicker';
import { useFkSources, type FkSource } from './fkLookup';
import { GridPopover } from './GridMenus';
import { loadLayout, visibleOrder } from './gridLayout';
import { fmt, keyLetter, mod } from '../lib/keys';
import { useLayout } from '../lib/layout';
import { QueryBar } from './QueryBar';
import { RecordView } from './RecordView';
import { compactNum } from './Side';
import { useSchemaRev } from './store';
import type { Cell, Change, Column, Connection, Filter, ForeignKey, RowsPage, Sort, TableInfo } from './types';

const OPS: { op: string; label: string; values?: boolean; none?: boolean }[] = [
  { op: '=', label: '=' },
  { op: '!=', label: '≠' },
  { op: '>', label: '>' },
  { op: '>=', label: '≥' },
  { op: '<', label: '<' },
  { op: '<=', label: '≤' },
  { op: 'contains', label: 'contains' },
  { op: 'starts', label: 'starts with' },
  { op: 'ends', label: 'ends with' },
  { op: 'like', label: 'like' },
  { op: 'in', label: 'in', values: true },
  { op: 'not in', label: 'not in', values: true },
  { op: 'between', label: 'between', values: true },
  { op: 'null', label: 'is null', none: true },
  { op: 'not null', label: 'is not null', none: true },
];

type View = 'data' | 'structure' | 'indexes' | 'relations';
const VIEWS: { id: View; label: string; icon: IconName }[] = [
  { id: 'data', label: 'Data', icon: 'table' },
  { id: 'structure', label: 'Structure', icon: 'layout' },
  { id: 'indexes', label: 'Indexes', icon: 'key' },
  { id: 'relations', label: 'Relations', icon: 'link' },
];

export interface TableViewProps {
  conn: Connection;
  /** PostgreSQL: the table's database ("" the main one) */
  database?: string;
  schema: string;
  table: string;
  /** a phone or a narrow card: rows as a list, a row as a sheet */
  compact?: boolean;
  /** a board card: the toolbar is its head's */
  card?: boolean;
  /** opens another table (a foreign key followed), with a filter */
  onOpenTable?: (schema: string, table: string, filter?: Filter) => void;
  initialFilter?: Filter;
  onSmart?: () => void;
  smartOn?: boolean;
}

const opLabel = (op: string) => OPS.find((o) => o.op === op)?.label ?? op;

/** A type as a header says it: enum('a','b') is "enum", set(…) "set". */
export const shortType = (t: string) => t.replace(/^(enum|set)\s*\(.*\)$/i, '$1');

/** "bigint · PK", "bigint → users", "varchar(255) · null": a column under its name. */
/** The edits not saved yet: a page's rows edited and deleted, rows added. */
export interface Work {
  edits: Map<number, Record<string, unknown>>;
  deleted: Set<number>;
  added: Record<string, unknown>[];
}
const NO_WORK: Work = { edits: new Map(), deleted: new Set(), added: [] };

/**
 * Edits not saved belong to rows of the page they were made on, by their place in it. When the
 * page is loaded again (the table changed elsewhere) they move to the same rows by primary key; a
 * row no longer there takes its edits with it (lost). Null when nothing moves.
 */
export function followRows(w: Work, old: RowsPage, next: RowsPage, pk: string[]): { work: Work; lost: number } | null {
  if (!pk.length || (!w.edits.size && !w.deleted.size)) return null;
  const keyAt = (pg: RowsPage) => {
    const is = pk.map((k) => pg.columns.findIndex((c) => c.name === k));
    return (r: number) => JSON.stringify(is.map((i) => (i >= 0 ? pg.rows[r]?.[i] : null)));
  };
  const oldKey = keyAt(old);
  const newKey = keyAt(next);
  const place = new Map(next.rows.map((_, r) => [newKey(r), r]));
  let lost = 0;
  let moved = false;
  const edits = new Map<number, Record<string, unknown>>();
  w.edits.forEach((set, r) => {
    const to = place.get(oldKey(r));
    if (to === undefined) lost++;
    else edits.set(to, set);
    moved ||= to !== r;
  });
  const deleted = new Set<number>();
  w.deleted.forEach((r) => {
    const to = place.get(oldKey(r));
    if (to === undefined) {
      if (!w.edits.has(r)) lost++;
    } else deleted.add(to);
    moved ||= to !== r;
  });
  return moved ? { work: { ...w, edits, deleted }, lost } : null;
}

function subOf(col: Column | undefined, fk: ForeignKey | undefined, fallback?: string): string {
  if (!col) return fallback ?? '';
  const parts = [fk ? `${shortType(col.type)} → ${fk.refTable}` : shortType(col.type)];
  if (col.key === 'PRI') parts.push('PK');
  else if (col.nullable) parts.push('null');
  return parts.join(' · ');
}

export function TableView({ conn, database = '', schema, table, compact, card, onOpenTable, initialFilter, onSmart, smartOn }: TableViewProps) {
  const [view, setView] = useState<View>('data');
  const [info, setInfo] = useState<TableInfo | null>(null);
  const [page, setPage] = useState<RowsPage | null>(null);
  const [filters, setFilters] = useState<Filter[]>(initialFilter ? [initialFilter] : []);
  const [where, setWhere] = useState('');
  const [whereOpen, setWhereOpen] = useState(false);
  const [sort, setSort] = useState<Sort[]>([]);
  const [offset, setOffset] = useState(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [selected, setSelected] = useState<number | null>(null);
  // the row's detail: opened from its number (or a phone's tap), then it follows the selected row
  const [detail, setDetail] = useState(false);
  const [work, setWork] = useState<Work>(NO_WORK);
  const { edits, deleted, added } = work;
  // each change keeps the state before it, for Ctrl Z; read through a ref so changes made in one
  // go build on each other
  const workRef = useRef(work);
  const undos = useRef<Work[]>([]);
  const redos = useRef<Work[]>([]);
  // rows picked by their number (new rows first), and the record view of them (Tab)
  const [rowSel, setRowSel] = useState<number[]>([]);
  const [record, setRecord] = useState(false);
  const [bulk, setBulk] = useState(false);
  const [copyDlg, setCopyDlg] = useState<CopySource | null>(null);
  const setBtn = useRef<HTMLButtonElement>(null);
  const [review, setReview] = useState<string[] | null>(null);
  const [ask, setAsk] = useState('');
  const [asking, setAsking] = useState(false);
  const [askNote, setAskNote] = useState('');
  const [exportOpen, setExportOpen] = useState(false);
  const rev = useSchemaRev(conn.id);
  const [run, confirmDialog] = useConfirmRunner(conn);
  const limit = conn.limits.pageSize || 100;
  const touch = useLayout().input === 'touch';

  useEffect(() => {
    let live = true;
    dbApi
      .table(conn.id, schema, table, database)
      .then((t) => live && setInfo(t))
      .catch((e) => live && setError(errorMessage(e)));
    return () => {
      live = false;
    };
  }, [conn.id, database, schema, table, rev]);

  const request = useCallback((): RowsRequest => ({ ...(database ? { database } : {}), schema, table, filters, where, sort, offset, limit }), [database, schema, table, filters, where, sort, offset, limit]);

  // the latest load wins: an earlier one answering late does not bring its page back
  const loads = useRef(0);
  const pageRef = useRef<RowsPage | null>(null);
  const pkRef = useRef<string[]>([]);

  const load = useCallback(async () => {
    const n = ++loads.current;
    setLoading(true);
    setError('');
    try {
      const p = await run(() => dbApi.rows(conn.id, request()));
      if (!p || n !== loads.current) return;
      follow(pageRef.current, p);
      pageRef.current = p;
      setPage(p);
    } catch (e) {
      if (n === loads.current) setError(errorMessage(e));
    } finally {
      if (n === loads.current) setLoading(false);
    }
    // follow reads refs only
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [conn.id, request, run]);

  // a page loaded meanwhile (the table changed elsewhere): the edits follow their rows by key
  const follow = (old: RowsPage | null, next: RowsPage) => {
    if (!old || old === next) return;
    const r = followRows(workRef.current, old, next, pkRef.current);
    if (!r) return;
    // the steps back held the old places
    undos.current = [];
    redos.current = [];
    workRef.current = r.work;
    setWork(r.work);
    if (r.lost) toast.error(`${r.lost} edited row${r.lost === 1 ? ' is' : 's are'} no longer on this page: ${r.lost === 1 ? 'its changes were' : 'their changes were'} dropped`);
  };

  useEffect(() => {
    void load();
    // a new page when what it shows changes
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [conn.id, database, schema, table, filters, where, sort, offset, rev]);

  // another page: other rows to pick
  useEffect(() => setRowSel([]), [page]);

  const pk = info?.primaryKey ?? [];
  pkRef.current = pk;
  const fks = useMemo(() => info?.foreignKeys ?? [], [info]);
  const fkSources = useFkSources(conn.id, database, schema, fks);
  // each column's editor and checks, by name (a table's own columns, else the result's type)
  const specs = useMemo(() => {
    const out = new Map<string, ColumnSpec>();
    for (const c of info?.columns ?? []) out.set(c.name, specOf(c, c.type, conn.driver));
    for (const c of page?.columns ?? []) if (!out.has(c.name)) out.set(c.name, specOf(undefined, c.type, conn.driver));
    return out;
  }, [info, page, conn.driver]);
  const columns: GridColumn[] = useMemo(() => {
    const byName = new Map((info?.columns ?? []).map((c) => [c.name, c]));
    return (page?.columns ?? []).map((c) => {
      const col = byName.get(c.name);
      const fk = fks.find((f) => f.columns.includes(c.name));
      return { name: c.name, type: col?.type ?? c.type, sub: subOf(col, fk, c.type), fk: !!fk, key: col?.key, values: col?.values, spec: specs.get(c.name), fkSource: fkSources.get(c.name) };
    });
  }, [page, info, fks, specs, fkSources]);

  const pending = edits.size + deleted.size + added.length;
  const canEdit = !conn.security.readOnly && pk.length > 0;

  // the values that do not fit their column: an edit, a new row's value, a new row's NOT NULL left
  // empty; Save waits for them
  const invalid = useMemo(() => {
    const out: string[] = [];
    edits.forEach((set, row) => {
      if (deleted.has(row)) return;
      for (const [col, v] of Object.entries(set)) {
        const sp = specs.get(col);
        const e = sp && checkValue(sp, v);
        if (e) out.push(`${col}: ${e}`);
      }
    });
    for (const set of added) {
      for (const [col, sp] of specs) {
        const e = col in set ? checkValue(sp, set[col]) : !sp.nullable && !sp.auto && !sp.hasDefault ? 'needs a value (NOT NULL)' : null;
        if (e) out.push(`${col}: ${e}`);
      }
    }
    return out;
  }, [edits, deleted, added, specs]);

  const keyOf = (row: number): Record<string, unknown> => {
    const out: Record<string, unknown> = {};
    for (const k of pk) {
      const i = page?.columns.findIndex((c) => c.name === k) ?? -1;
      out[k] = i >= 0 ? page?.rows[row][i] : null;
    }
    return out;
  };

  // values as the database takes them: a date as typed (7/12/2026) goes as 2026-12-07
  const sent = (set: Record<string, unknown>) => Object.fromEntries(Object.entries(set).map(([k, v]) => [k, sendValue(specs.get(k), v)]));

  const changes = (): Change[] => {
    const out: Change[] = [];
    edits.forEach((set, row) => {
      if (!deleted.has(row)) out.push({ op: 'update', key: keyOf(row), set: sent(set) });
    });
    added.forEach((set) => out.push({ op: 'insert', set: sent(set) }));
    deleted.forEach((row) => out.push({ op: 'delete', key: keyOf(row) }));
    return out;
  };

  const change = (f: (w: Work) => Work) => {
    const w = workRef.current;
    const n = f(w);
    if (n === w) return;
    undos.current.push(w);
    if (undos.current.length > 300) undos.current.shift();
    redos.current = [];
    workRef.current = n;
    setWork(n);
    // the new rows come first: their count moves the rows picked
    if (n.added.length !== w.added.length) setRowSel([]);
  };
  // back (or forth) to n: the state left goes on the other stack
  const restore = (n: Work, other: Work[]) => {
    other.push(workRef.current);
    if (n.added.length !== workRef.current.added.length) setRowSel([]);
    workRef.current = n;
    setWork(n);
  };
  const undo = () => {
    const w = undos.current.pop();
    if (w) restore(w, redos.current);
  };
  const redo = () => {
    const w = redos.current.pop();
    if (w) restore(w, undos.current);
  };
  // saved, or another table: nothing to step back to
  const reset = () => {
    undos.current = [];
    redos.current = [];
    workRef.current = NO_WORK;
    setWork(NO_WORK);
  };
  const discard = () => change(() => NO_WORK);

  // Another filter, order, page or a refresh brings other rows: changes not saved would land on
  // them, so they are saved or discarded first (DBeaver asks the same)
  const [leave, setLeave] = useState<{ go: () => void; busy?: boolean } | null>(null);
  const go = (f: () => void) => {
    const w = workRef.current;
    if (w.edits.size || w.deleted.size || w.added.length) setLeave({ go: f });
    else f();
  };

  const showSQL = async () => {
    try {
      const r = await dbApi.apply(conn.id, { database, schema, table, changes: changes(), preview: true });
      setReview(r.sql);
    } catch (e) {
      toast.error(errorMessage(e));
    }
  };

  // from Review SQL the owner has seen the statements: no second question
  const commit = useCallback(
    async (reviewed = false) => {
      if (invalid.length) {
        toast.error(`${invalid.length} value${invalid.length === 1 ? '' : 's'} to fix first: ${invalid[0]}`);
        return false;
      }
      try {
        const r = await run((a) => dbApi.apply(conn.id, { database, schema, table, changes: changes(), confirmed: reviewed || a.confirmed }));
        if (!r) return false;
        toast.success(`${r.sql.length} change${r.sql.length === 1 ? '' : 's'} saved`);
        reset();
        setReview(null);
        void load();
        return true;
      } catch (e) {
        toast.error(errorMessage(e));
        return false;
      }
    },
    // the changes are read when it runs
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [conn.id, database, schema, table, edits, deleted, added, run, load, invalid],
  );

  // Ctrl S saves, as the button says
  useEffect(() => {
    if (!pending) return;
    const key = (e: KeyboardEvent) => {
      if (mod(e) && keyLetter(e) === 's' && !e.shiftKey) {
        e.preventDefault();
        void commit();
      }
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, [pending, commit]);

  const colIndex = (col: string) => page?.columns.findIndex((c) => c.name === col) ?? -1;

  // values put in cells (r counts the new rows first); a value back to what the row holds is no edit
  const onPut = (cells: Put[], newRows?: Record<string, unknown>[]) =>
    change((w) => {
      const A = w.added.length;
      const edits = new Map(w.edits);
      let added = w.added;
      for (const { r, col, value } of cells) {
        if (r < A) {
          if (added === w.added) added = [...w.added];
          added[r] = { ...added[r], [col]: value };
          continue;
        }
        const row = r - A;
        const orig = page?.rows[row]?.[colIndex(col)];
        const e = { ...(edits.get(row) ?? {}) };
        const same =
          value === null || orig === null || orig === undefined
            ? value === null && orig === null
            : specs.get(col)?.kind === 'bool'
              ? boolOf(orig) === boolOf(value)
              : editText(orig) === editText(value) && typeof orig !== 'object';
        if (same) delete e[col];
        else e[col] = value;
        if (Object.keys(e).length) edits.set(row, e);
        else edits.delete(row);
      }
      if (newRows?.length) added = [...added, ...newRows];
      return { ...w, edits, added };
    });
  const onEdit = (row: number, col: string, value: unknown) => onPut([{ r: row + workRef.current.added.length, col, value }]);

  // the page's rows marked to be deleted on Save (all of them marked already: kept); new rows go
  const toggleDelete = (rows: number[]) =>
    change((w) => {
      const A = w.added.length;
      const mine = rows.filter((r) => r >= A).map((r) => r - A);
      const drop = new Set(rows.filter((r) => r < A));
      const deleted = new Set(w.deleted);
      const all = mine.length > 0 && mine.every((r) => deleted.has(r));
      for (const r of mine) {
        if (all) deleted.delete(r);
        else deleted.add(r);
      }
      return { ...w, deleted, added: drop.size ? w.added.filter((_, i) => !drop.has(i)) : w.added };
    });

  // a row's values as a new row: its own key (auto) and generated columns left to the database
  const duplicate = (rows: number[]) =>
    change((w) => {
      const A = w.added.length;
      const copies = rows.map((r) => {
        const rec: Record<string, unknown> = {};
        for (const [i, c] of (page?.columns ?? []).entries()) {
          const sp = specs.get(c.name);
          if (sp?.auto || sp?.kind === 'readonly') continue;
          let v: unknown;
          if (r < A) {
            if (!(c.name in w.added[r])) continue;
            v = w.added[r][c.name];
          } else {
            const e = w.edits.get(r - A);
            v = e && c.name in e ? e[c.name] : page?.rows[r - A]?.[i];
          }
          // a value the page cut short is not the row's: the database's default instead
          if (v !== null && typeof v === 'object' && ('$cut' in v || '$bin' in v)) continue;
          rec[c.name] = v;
        }
        return rec;
      });
      return { ...w, added: [...w.added, ...copies] };
    });

  const addRows = (rows: Record<string, unknown>[]) => change((w) => ({ ...w, added: [...w.added, ...rows] }));

  const toggleSort = (col: string, dir?: 'asc' | 'desc' | null) =>
    go(() => {
      const s = sort.find((x) => x.column === col);
      setOffset(0);
      if (dir === null) setSort([]);
      else if (dir) setSort([{ column: col, ...(dir === 'desc' ? { desc: true } : {}) }]);
      else if (!s) setSort([{ column: col }]);
      else if (!s.desc) setSort([{ column: col, desc: true }]);
      else setSort([]);
    });
  const addFilter = (f: Filter) =>
    go(() => {
      setFilters([...filters, f]);
      setOffset(0);
    });
  const setPageAt = (o: number) => go(() => setOffset(o));

  // the column menus' filters; a pick of distinct values is a list (IN), NULL with others a WHERE
  const setColFilters = (col: string, keep: (f: Filter) => boolean, add: Filter[]) =>
    go(() => {
      setFilters([...filters.filter((f) => f.column !== col || keep(f)), ...add]);
      setOffset(0);
    });
  const chosenOf = (col: string): (string | null)[] => [...filters.filter((f) => f.column === col && f.op === 'in').flatMap((f) => f.values ?? []), ...(filters.some((f) => f.column === col && f.op === 'null') ? [null] : [])];
  const applyDistinct = (col: string, values: (string | null)[]) => {
    const texts = values.filter((v): v is string => v !== null);
    const nul = values.length > texts.length;
    const other = (f: Filter) => f.op !== 'in' && f.op !== 'null';
    if (!texts.length) return setColFilters(col, other, nul ? [{ column: col, op: 'null' }] : []);
    if (!nul) return setColFilters(col, other, [{ column: col, op: 'in', values: texts }]);
    const q = quoteIdent(conn.driver, col);
    const cond = `(${q} IN (${texts.map((t) => sqlLiteral(conn.driver, specs.get(col), t)).join(', ')}) OR ${q} IS NULL)`;
    go(() => {
      setFilters(filters.filter((f) => f.column !== col || other(f)));
      setWhere(where ? `(${where}) AND ${cond}` : cond);
      setWhereOpen(true);
      setOffset(0);
    });
  };
  const gridFilters: GridFilters = {
    has: (col) => filters.some((f) => f.column === col),
    add: addFilter,
    clear: (col) => setColFilters(col, () => false, []),
    distinct: (col, close) => (
      <DistinctPicker
        connId={conn.id}
        request={{ ...(database ? { database } : {}), schema, table, column: col, filters: filters.filter((f) => f.column !== col), where }}
        pills={!!specs.get(col)?.values?.length}
        chosen={chosenOf(col)}
        onApply={(v) => (applyDistinct(col, v), close())}
        onCancel={close}
      />
    ),
  };

  // Ctrl Z, Ctrl Y (Ctrl Shift Z) outside a field
  const onKeys = (e: RKeyboardEvent) => {
    const t = e.target as HTMLElement;
    if (!mod(e) || e.altKey || t.closest('input, textarea, select, [contenteditable="true"], .cm-editor')) return;
    const k = e.key.toLowerCase();
    if (k === 'z' && !e.shiftKey) {
      e.preventDefault();
      undo();
    } else if (k === 'y' || (k === 'z' && e.shiftKey)) {
      e.preventDefault();
      redo();
    }
  };

  const layoutKey = `${conn.id}|${database}|${schema}.${table}`;
  const A = added.length;
  const valueOf = (r: number, i: number): unknown => {
    const name = page?.columns[i]?.name ?? '';
    if (r < A) return added[r][name] ?? null;
    const e = edits.get(r - A);
    return e && name in e ? e[name] : page?.rows[r - A]?.[i];
  };
  const keyAt = (r: number) => (r >= A && pk.length ? keyOf(r - A) : undefined);
  const picked = [...rowSel].sort((a, b) => a - b);

  // the picked rows' visible columns, for Advanced copy and Export
  const pickedSource = (): CopySource => {
    const names = (page?.columns ?? []).map((c) => c.name);
    const cols = visibleOrder(names, loadLayout(layoutKey));
    const keys = picked.map(keyAt);
    return {
      driver: conn.driver,
      schema,
      table,
      columns: cols.map((i) => ({ name: names[i], spec: specs.get(names[i]) })),
      rows: picked.map((r) => cols.map((i) => valueOf(r, i))),
      numbers: picked.map((r) => (r < A ? 0 : offset + r - A + 1)),
      keys: keys.every(Boolean) ? (keys as Record<string, unknown>[]) : undefined,
    };
  };
  const exportPicked = (format: CopyFormat, ext: string) => {
    const text = formatCopy(pickedSource(), { ...DEFAULT_COPY, format, header: true });
    const url = URL.createObjectURL(new Blob([text], { type: 'text/plain;charset=utf-8' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = `${table}-${picked.length}-rows.${ext}`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  };

  // the record view: the picked rows, else the current one; ◀ ▶ step one row through the page
  const recRows = picked.length ? picked : selected !== null && page && selected < page.rows.length ? [selected + A] : A + (page?.rows.length ?? 0) > 0 ? [0] : [];
  const step = (d: -1 | 1) => {
    const r = Math.max(0, Math.min(A + (page?.rows.length ?? 0) - 1, (recRows[0] ?? 0) + d));
    setRowSel([r]);
    if (r >= A) setSelected(r - A);
  };

  const askAI = async () => {
    if (!ask.trim()) return;
    setAsking(true);
    setAskNote('');
    try {
      const r = await dbApi.aiFilters(conn.id, { database, schema, table, text: ask });
      go(() => {
        setFilters(r.filters ?? []);
        setSort(r.sort ?? []);
        setWhere(r.where ?? '');
        setWhereOpen(!!r.where);
        setOffset(0);
        setAskNote(r.note ?? '');
      });
    } catch (e) {
      toast.error(errorMessage(e));
    } finally {
      setAsking(false);
    }
  };

  const followFk = (col: string, v: Cell) => {
    const fk = fks.find((f) => f.columns.includes(col));
    if (!fk || !onOpenTable) return;
    const refCol = fk.refColumns[fk.columns.indexOf(col)] ?? fk.refColumns[0];
    onOpenTable(fk.refSchema || schema, fk.refTable, { column: refCol, op: '=', value: cellText(v) });
  };

  const exportAs = async (format: 'csv' | 'json' | 'sql') => {
    setExportOpen(false);
    try {
      await downloadExport(conn.id, { database, rows: { database, schema, table, filters, where, sort }, format }, `${table}.${format}`);
    } catch (e) {
      toast.error(errorMessage(e));
    }
  };

  const total = page?.total ?? -1;
  const shownTo = (page?.rows.length ?? 0) + offset;
  const selectedRow = selected !== null && page ? page.rows[selected] : null;
  const views = compact ? VIEWS.filter((v) => v.id !== 'indexes') : VIEWS;
  const smartAsk = smartOn && conn.agents.askBar !== false;

  // the row's panel steps through the picked rows when it shows one of them, else the page's
  const pagePicked = picked.filter((r) => r >= A).map((r) => r - A);
  const stepList = pagePicked.length > 1 && selected !== null && pagePicked.includes(selected) ? pagePicked : (page?.rows ?? []).map((_, i) => i);
  const stepAt = selected === null ? -1 : stepList.indexOf(selected);
  const allDeleted = picked.length > 0 && picked.every((r) => r >= A && deleted.has(r - A));

  const copyPicked = async () => {
    const src = pickedSource();
    if (await copyText(quickCopy(src.columns.map((c) => c.name), src.rows, true))) toast.success(`Copied ${src.rows.length} row${src.rows.length === 1 ? '' : 's'}`);
    else toast.error('The browser did not let the copy through');
  };

  const bulkSet = (
    <BulkSet
      columns={columns.filter((c) => c.spec && c.spec.kind !== 'readonly')}
      n={picked.length}
      native={compact}
      onApply={(col, value) => {
        onPut(picked.filter((r) => r < A || !deleted.has(r - A)).map((r) => ({ r, col, value })));
        setBulk(false);
      }}
      onCancel={() => setBulk(false)}
    />
  );

  const detailEl =
    detail && selectedRow && page ? (
      <RowDetail
        table={table}
        info={info}
        columns={page.columns.map((c) => c.name)}
        row={selectedRow}
        pkValue={pk.length ? cellText(selectedRow[page.columns.findIndex((c) => c.name === pk[0])]) : String((selected ?? 0) + offset + 1)}
        edits={edits.get(selected!) ?? {}}
        specs={specs}
        fkSources={fkSources}
        editable={canEdit}
        deleted={deleted.has(selected!)}
        sheet={compact}
        step={stepAt < 0 ? undefined : { at: stepAt, of: stepList.length, go: (d) => stepList[stepAt + d] !== undefined && setSelected(stepList[stepAt + d]) }}
        onEdit={(col, v) => onEdit(selected!, col, v)}
        onDelete={() => toggleDelete([selected! + A])}
        onFollow={(col) => followFk(col, selectedRow[page.columns.findIndex((c) => c.name === col)])}
        onReferenced={(fk) => {
          // a table pointing here: its column (refColumns) holds our column's (columns) value
          const key = selectedRow[page.columns.findIndex((c) => c.name === fk.columns[0])];
          onOpenTable?.(fk.refSchema, fk.refTable, { column: fk.refColumns[0], op: '=', value: cellText(key) });
        }}
        onClose={() => setDetail(false)}
      />
    ) : null;

  return (
    <div className={`db-table ${compact ? 'is-compact' : ''} ${card ? 'is-card' : ''} ${touch && !compact ? 'is-touch' : ''}`} onKeyDown={onKeys}>
      <div className="db-tbar">
        <div className="db-seg" role="tablist" aria-label="Table view">
          {views.map((v) => (
            <button key={v.id} type="button" role="tab" aria-selected={view === v.id} className={view === v.id ? 'is-on' : ''} onClick={() => setView(v.id)}>
              {!compact && <Icon name={v.icon} />}
              {compact && v.id === 'structure' ? 'Columns' : v.label}
            </button>
          ))}
        </div>
        {!compact && !card && (
          <span className="db-tbar-meta truncate">
            {database ? `${database} · ` : ''}
            {schema ? `${schema}.` : ''}
            {table}
            {info && info.rows >= 0 ? ` · ≈${info.rows.toLocaleString()} rows` : ''}
          </span>
        )}
        <span className="db-spacer" />
        <Button size="sm" icon="refresh" onClick={() => go(() => void load())} loading={loading} aria-label="Refresh" title="Refresh">
          {compact ? '' : 'Refresh'}
        </Button>
        <div className="db-menu-wrap">
          <Button size="sm" icon="upload" onClick={() => setExportOpen((v) => !v)} aria-expanded={exportOpen} aria-label="Export" title="Export">
            {compact ? '' : 'Export'}
          </Button>
          {exportOpen && (
            <div className="db-menu" role="menu">
              {(['csv', 'json', 'sql'] as const).map((f) => (
                <button key={f} type="button" role="menuitem" onClick={() => void exportAs(f)}>
                  <b>{f.toUpperCase()}</b>
                  <span>{f === 'sql' ? 'INSERT statements' : f === 'csv' ? 'a spreadsheet' : 'an array of rows'}</span>
                </button>
              ))}
            </div>
          )}
        </div>
        {canEdit && view === 'data' && (
          <Button size="sm" icon="plus" onClick={() => addRows([{}])}>
            Row
          </Button>
        )}
        {onSmart && (
          <Button size="sm" icon="sparkle" className={`db-smart-btn ${smartOn ? 'is-on' : ''}`} onClick={onSmart} aria-pressed={!!smartOn} title="SmartDB: ask in your words">
            {compact ? '' : 'SmartDB'}
          </Button>
        )}
      </div>

      {view === 'data' && (
        <>
          {smartAsk && (
            <form className="db-askbar" onSubmit={(e) => (e.preventDefault(), void askAI())}>
              <Icon name="sparkle" />
              <input value={ask} onChange={(e) => setAsk(e.target.value)} placeholder="Ask for rows in your words: paid orders over 500 thousand, newest first" aria-label="Ask SmartDB for filters" />
              {asking ? <span className="spinner" aria-label="SmartDB is thinking" /> : <span className="db-askbar-k">Enter makes the filters</span>}
            </form>
          )}
          <div className="db-fbar">
            <Icon name="sliders" className="db-fbar-i" />
            {filters.map((f, i) => (
              <span key={i} className="db-fchip">
                {f.column} <span className="db-op">{opLabel(f.op)}</span>
                {f.values?.length ? <span className="db-val">{f.values.join(', ')}</span> : f.value !== undefined && f.value !== '' ? <span className="db-val">{f.value}</span> : null}
                <button type="button" aria-label={`Remove the filter on ${f.column}`} onClick={() => go(() => (setFilters(filters.filter((_, j) => j !== i)), setOffset(0)))}>
                  <Icon name="close" />
                </button>
              </span>
            ))}
            <FilterAdder columns={info?.columns.map((c) => c.name) ?? []} onAdd={addFilter} />
            {!compact && (
              <button type="button" className={`db-where-toggle ${whereOpen || where ? 'is-on' : ''}`} onClick={() => setWhereOpen(!whereOpen)}>
                WHERE …
              </button>
            )}
            {askNote && <span className="db-ask-note">✦ {askNote}</span>}
            <span className="db-spacer" />
            {sort[0] && (
              <button type="button" className="db-sortchip" onClick={() => toggleSort(sort[0].column)} title="Change the order">
                <Icon name="sort" />
                {sort[0].column} <span className="db-op">{sort[0].desc ? 'desc' : 'asc'}</span>
              </button>
            )}
          </div>
          {(whereOpen || where) && (
            <form
              className="db-where"
              onSubmit={(e) => {
                e.preventDefault();
                const w = ((new FormData(e.currentTarget).get('where') as string) ?? '').trim();
                go(() => (setWhere(w), setOffset(0)));
              }}
            >
              <span className="db-where-k">WHERE</span>
              <input name="where" defaultValue={where} key={where} aria-label="A WHERE condition" placeholder="user_id IN (SELECT id FROM users WHERE city = 'Jakarta')" />
              <Button size="sm" type="submit">
                Apply
              </Button>
              {where && (
                <Button size="sm" variant="ghost" onClick={() => go(() => (setWhere(''), setWhereOpen(false), setOffset(0)))}>
                  Clear
                </Button>
              )}
            </form>
          )}
          {bulk && !compact && (
            <GridPopover anchor={setBtn} label={`Set a value in ${picked.length} rows`} width={320} onClose={() => setBulk(false)}>
              {bulkSet}
            </GridPopover>
          )}
          {bulk && compact && (
            <Modal title={`Set a value in ${picked.length} row${picked.length === 1 ? '' : 's'}`} icon="pencil" size="sm" className="db-row-sheet" onClose={() => setBulk(false)}>
              {bulkSet}
            </Modal>
          )}
          {compact && pagePicked.length > 0 && page && (
            <div className="db-pickbar" role="toolbar" aria-label="Picked rows">
              <Button size="sm" variant="ghost" iconOnly icon="close" aria-label="Clear the picked rows" onClick={() => setRowSel([])} />
              <b>{pagePicked.length} picked</b>
              <span className="db-spacer" />
              <Button size="sm" variant="ghost" onClick={() => setRowSel(page.rows.map((_, i) => i + A))}>
                All
              </Button>
            </div>
          )}
          {copyDlg && <AdvancedCopy source={copyDlg} onClose={() => setCopyDlg(null)} />}
          <div className="db-table-body">
            {error ? (
              <div className="db-error" role="alert">
                {error}
              </div>
            ) : compact && page ? (
              <RowList
                info={info}
                page={page}
                pk={pk}
                deleted={deleted}
                picked={new Set(pagePicked)}
                onPick={(i) => setRowSel(rowSel.includes(i + A) ? rowSel.filter((r) => r !== i + A) : [...rowSel, i + A])}
                onOpen={(i) => (setSelected(i), setDetail(true))}
              />
            ) : (
              <>
                {record && page && (
                  <RecordView
                    label={`${table} as records`}
                    columns={columns}
                    rows={page.rows}
                    added={added}
                    edits={edits}
                    deleted={deleted}
                    show={recRows}
                    first={offset + 1}
                    editable={canEdit}
                    onPut={onPut}
                    onGrid={() => setRecord(false)}
                    onStep={recRows.length === 1 ? step : undefined}
                    where={recRows.length === 1 ? `${recRows[0] + 1} / ${A + page.rows.length}` : undefined}
                  />
                )}
                <DataGrid
                  label={`${table} rows`}
                  hidden={record && !!page}
                  touch={touch}
                  columns={columns}
                  rows={page?.rows ?? []}
                  first={offset + 1}
                  editable={canEdit}
                  edits={edits}
                  deleted={deleted}
                  added={added}
                  selected={selected}
                  onSelect={setSelected}
                  onOpenRow={() => setDetail(true)}
                  onPut={onPut}
                  onToggleDelete={toggleDelete}
                  onDuplicate={duplicate}
                  onNewRow={() => addRows([{}])}
                  onAddRows={addRows}
                  onFk={onOpenTable ? followFk : undefined}
                  sort={sort}
                  onSort={toggleSort}
                  rowSel={rowSel}
                  onRowSel={setRowSel}
                  onRecord={() => setRecord(true)}
                  layoutKey={layoutKey}
                  copy={{ driver: conn.driver, schema, table, keyOf: keyAt }}
                  filters={gridFilters}
                />
              </>
            )}
            {!compact && detailEl}
            {!compact && picked.length > 0 && !record && (
              <div className="db-bulk" role="toolbar" aria-label="Picked rows">
                <Icon name="selectAll" />
                <b>
                  {picked.length} row{picked.length === 1 ? '' : 's'} picked
                </b>
                {canEdit && (
                  <>
                    <Button size="sm" icon="pencil" ref={setBtn} onClick={() => setBulk(true)} aria-expanded={bulk}>
                      Set value…
                    </Button>
                    <Button size="sm" icon="duplicate" onClick={() => duplicate(picked)} title={fmt('Mod+D')}>
                      Duplicate
                    </Button>
                    {picked.every((r) => r >= A && deleted.has(r - A)) ? (
                      <Button size="sm" icon="undo" onClick={() => toggleDelete(picked)}>
                        Keep
                      </Button>
                    ) : (
                      <Button size="sm" variant="danger-ghost" icon="trash" onClick={() => toggleDelete(picked)} title={`${fmt(DELETE_ROW)}: deleted on Save`}>
                        Delete
                      </Button>
                    )}
                    <span className="db-bulk-sep" />
                  </>
                )}
                <Button size="sm" icon="copy" onClick={() => setCopyDlg(pickedSource())} title={fmt('Mod+Shift+C')}>
                  Advanced copy
                </Button>
                <Menu
                  label="Export the picked rows"
                  triggerLabel="Export"
                  icon="upload"
                  items={[
                    { label: 'CSV', meta: 'a spreadsheet', onSelect: () => exportPicked('csv', 'csv') },
                    { label: 'JSON', meta: 'an array of rows', onSelect: () => exportPicked('json', 'json') },
                    { label: 'SQL', meta: 'INSERT statements', onSelect: () => exportPicked('insert', 'sql') },
                    { label: 'Markdown', meta: 'a table', onSelect: () => exportPicked('markdown', 'md') },
                  ]}
                />
                <Button size="sm" icon="rows" onClick={() => setRecord(true)}>
                  Record <kbd className="db-kbd">Tab</kbd>
                </Button>
                <span className="db-spacer" />
                <Button size="sm" variant="ghost" onClick={() => setRowSel([])}>
                  Clear
                </Button>
              </div>
            )}
          </div>
          {compact && pagePicked.length > 0 && (
            <div className="db-phone-acts" role="toolbar" aria-label="Actions on the picked rows">
              {canEdit && (
                <button type="button" onClick={() => setBulk(true)}>
                  <Icon name="pencil" />
                  Set value
                </button>
              )}
              <button type="button" onClick={() => void copyPicked()}>
                <Icon name="copy" />
                Copy
              </button>
              <button type="button" onClick={() => (setSelected(pagePicked[0]), setDetail(true))}>
                <Icon name="rows" />
                Record
              </button>
              {canEdit && (
                <button type="button" className={allDeleted ? '' : 'is-danger'} onClick={() => toggleDelete(picked)}>
                  <Icon name={allDeleted ? 'undo' : 'trash'} />
                  {allDeleted ? 'Keep' : 'Delete'}
                </button>
              )}
            </div>
          )}
          {compact && detailEl}
          <div className="db-foot">
            {pending > 0 ? (
              <>
                <Button size="sm" variant="ghost" iconOnly icon="undo" aria-label={`Undo (${fmt('Mod+Z')})`} title={`Undo (${fmt('Mod+Z')})`} disabled={!undos.current.length} onClick={undo} />
                <Button size="sm" variant="ghost" iconOnly icon="redo" aria-label={`Redo (${fmt('Mod+Y')})`} title={`Redo (${fmt('Mod+Y')})`} disabled={!redos.current.length} onClick={redo} />
                <span className="db-changes">
                  <Icon name="pencil" />
                  {pending} change{pending === 1 ? '' : 's'}
                  {!compact && `: ${[edits.size && `${edits.size} edited`, added.length && `${added.length} new`, deleted.size && `${deleted.size} deleted`].filter(Boolean).join(' · ')}`}
                </span>
                <Button size="sm" icon="eye" onClick={() => void showSQL()}>
                  Review SQL
                </Button>
                <Button size="sm" variant="ghost" onClick={discard}>
                  Discard
                </Button>
                {invalid.length > 0 && (
                  <span className="db-bad-n" title={invalid.slice(0, 8).join('\n')}>
                    <Icon name="alertCircle" />
                    {invalid.length} invalid value{invalid.length === 1 ? '' : 's'}
                  </span>
                )}
                <Button size="sm" variant="primary" icon="check" disabled={invalid.length > 0} title={invalid.length ? 'Fix the red values first' : undefined} onClick={() => void commit()}>
                  Save {!compact && <kbd className="db-kbd">{fmt('Mod+S').replace(/\+/g, ' ')}</kbd>}
                </Button>
              </>
            ) : canEdit && (undos.current.length > 0 || redos.current.length > 0) ? (
              <>
                <Button size="sm" variant="ghost" iconOnly icon="undo" aria-label={`Undo (${fmt('Mod+Z')})`} title={`Undo (${fmt('Mod+Z')})`} disabled={!undos.current.length} onClick={undo} />
                <Button size="sm" variant="ghost" iconOnly icon="redo" aria-label={`Redo (${fmt('Mod+Y')})`} title={`Redo (${fmt('Mod+Y')})`} disabled={!redos.current.length} onClick={redo} />
              </>
            ) : (
              !canEdit &&
              info && <span className="db-foot-note">{conn.security.readOnly ? 'Read-only connection' : pk.length === 0 ? 'No primary key: change rows with SQL' : ''}</span>
            )}
            <span className="db-spacer" />
            <span className="db-foot-range tabular">{page ? `${page.rows.length ? offset + 1 : 0}–${shownTo}${total >= 0 ? ` of ${total.toLocaleString()}` : ''}` : ''}</span>
            <Button size="sm" variant="ghost" iconOnly icon="chevronLeft" aria-label="Previous page" disabled={offset === 0} onClick={() => setPageAt(Math.max(0, offset - limit))} />
            <Button size="sm" variant="ghost" iconOnly icon="chevronRight" aria-label="Next page" disabled={!page || page.rows.length < limit || (total >= 0 && shownTo >= total)} onClick={() => setPageAt(offset + limit)} />
            {page && !compact && <span className="db-foot-ms tabular">{page.ms} ms</span>}
          </div>
          {page && !compact && <QueryBar page={page} driver={conn.driver} />}
        </>
      )}

      {view === 'structure' && info && <Structure info={info} />}
      {view === 'indexes' && info && <Indexes info={info} />}
      {view === 'relations' && info && <Relations info={info} onOpen={onOpenTable} />}

      {review && (
        <Modal title="What Save runs" icon="eye" size="md" onClose={() => setReview(null)}
          footer={<><Button variant="ghost" onClick={() => setReview(null)}>Close</Button><Button variant="primary" icon="check" disabled={invalid.length > 0} onClick={() => void commit(true)}>Save</Button></>}>
          <p className="db-dlg-note">In one transaction; an UPDATE or DELETE that would touch other than one row rolls all of it back.</p>
          <pre className="db-sql-preview">{review.join(';\n') + ';'}</pre>
        </Modal>
      )}
      {leave && (
        <Modal
          title="Changes not saved"
          icon="alertCircle"
          size="sm"
          onClose={() => setLeave(null)}
          footer={
            <>
              <Button variant="ghost" onClick={() => setLeave(null)}>
                Cancel
              </Button>
              <Button
                variant="danger-ghost"
                icon="trash"
                onClick={() => {
                  discard();
                  setLeave(null);
                  leave.go();
                }}
              >
                Discard
              </Button>
              <Button
                variant="primary"
                icon="check"
                loading={leave.busy}
                disabled={invalid.length > 0}
                title={invalid.length ? 'Fix the red values first' : undefined}
                onClick={async () => {
                  setLeave({ ...leave, busy: true });
                  const ok = await commit();
                  setLeave(null);
                  if (ok) leave.go();
                }}
              >
                Save
              </Button>
            </>
          }
        >
          <p className="db-dlg-note">
            {pending} change{pending === 1 ? '' : 's'} on these rows {pending === 1 ? 'is' : 'are'} not saved. Other rows come in their place: save {pending === 1 ? 'it' : 'them'} first, or discard {pending === 1 ? 'it' : 'them'}.
          </p>
        </Modal>
      )}
      {confirmDialog}
    </div>
  );
}

function FilterAdder({ columns, onAdd }: { columns: string[]; onAdd: (f: Filter) => void }) {
  const [open, setOpen] = useState(false);
  const [col, setCol] = useState('');
  const [op, setOp] = useState('=');
  const [val, setVal] = useState('');
  const spec = OPS.find((o) => o.op === op)!;
  if (!open) {
    return (
      <button type="button" className="db-add-filter" onClick={() => (setOpen(true), setCol(columns[0] ?? ''))}>
        <Icon name="plus" /> Filter
      </button>
    );
  }
  const add = () => {
    if (!col) return;
    const f: Filter = { column: col, op };
    if (spec.values) f.values = val.split(',').map((x) => x.trim()).filter(Boolean);
    else if (!spec.none) f.value = val;
    onAdd(f);
    setOpen(false);
    setVal('');
  };
  return (
    <form className="db-filter-form" onSubmit={(e) => (e.preventDefault(), add())}>
      <select value={col} onChange={(e) => setCol(e.target.value)} aria-label="Column">
        {columns.map((c) => (
          <option key={c}>{c}</option>
        ))}
      </select>
      <select value={op} onChange={(e) => setOp(e.target.value)} aria-label="Operator">
        {OPS.map((o) => (
          <option key={o.op} value={o.op}>
            {o.label}
          </option>
        ))}
      </select>
      {!spec.none && <input value={val} onChange={(e) => setVal(e.target.value)} placeholder={spec.values ? 'a, b, c' : 'value'} aria-label="Value" autoFocus />}
      <Button size="sm" type="submit">
        Add
      </Button>
      <Button size="sm" variant="ghost" iconOnly icon="close" aria-label="Cancel" onClick={() => setOpen(false)} />
    </form>
  );
}

/** The bulk bar's Set value: one column, its editor, NULL when it takes it (mockup db-table-editor, 7). */
function BulkSet({ columns, n, native, onApply, onCancel }: { columns: GridColumn[]; n: number; native?: boolean; onApply: (col: string, value: unknown) => void; onCancel: () => void }) {
  const [col, setCol] = useState(columns[0]?.name ?? '');
  const [value, setValue] = useState<unknown>(null);
  const [nul, setNul] = useState(false);
  const c = columns.find((x) => x.name === col);
  const spec = c?.spec;
  const bad = !nul && spec ? (value === null && !spec.nullable ? 'needs a value (NOT NULL)' : value === null ? null : checkValue(spec, value)) : null;
  return (
    <form className="db-bulkset" onSubmit={(e) => (e.preventDefault(), !bad && c && onApply(col, nul ? null : value))}>
      <div className="db-gpop-h">Set a value in {n.toLocaleString()} row{n === 1 ? '' : 's'}</div>
      <label className="db-bulkset-l" htmlFor="db-bulk-col">
        Column
      </label>
      <select id="db-bulk-col" value={col} onChange={(e) => (setCol(e.target.value), setValue(null), setNul(false))}>
        {columns.map((x) => (
          <option key={x.name} value={x.name}>
            {x.name}
            {x.type ? ` · ${shortType(x.type)}` : ''}
          </option>
        ))}
      </select>
      <label className="db-bulkset-l" htmlFor="db-bulk-val" id="db-bulk-val-l">
        Value
      </label>
      {spec && !nul && <FieldEditor key={col} id="db-bulk-val" spec={spec} value={value} edited={false} readOnly={false} native={native} fk={c?.fkSource} onChange={setValue} />}
      {nul && <div className="db-bulkset-null">NULL</div>}
      {spec?.nullable && (
        <label className="db-bulkset-ck">
          <input type="checkbox" checked={nul} onChange={(e) => setNul(e.target.checked)} /> NULL
        </label>
      )}
      {bad && value !== null && <div className="db-colfilter-err">{bad}</div>}
      <div className="db-gpop-f">
        <Button size="sm" variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
        <Button size="sm" variant="primary" type="submit" disabled={!!bad}>
          Set in {n.toLocaleString()} row{n === 1 ? '' : 's'}
        </Button>
      </div>
    </form>
  );
}

/** A phone's rows (mockup 7): the key and its status, an amount, and who and when under them. */
function RowList({
  info,
  page,
  pk,
  deleted,
  picked,
  onPick,
  onOpen,
}: {
  info: TableInfo | null;
  page: RowsPage;
  pk: string[];
  deleted: Set<number>;
  picked: Set<number>;
  onPick: (i: number) => void;
  onOpen: (i: number) => void;
}) {
  // a long press picks a row (mockup db-table-editor, 13); then a tap picks more
  const press = useRef<{ t: number; x: number; y: number } | null>(null);
  const long = useRef(false);
  const picking = picked.size > 0;
  const startPress = (e: React.PointerEvent, i: number) => {
    long.current = false;
    if (e.pointerType === 'mouse') return;
    const t = window.setTimeout(() => {
      press.current = null;
      if (long.current) return;
      long.current = true;
      onPick(i);
    }, 500);
    press.current = { t, x: e.clientX, y: e.clientY };
  };
  const endPress = (e?: React.PointerEvent) => {
    const pr = press.current;
    if (!pr || (e?.type === 'pointermove' && Math.hypot(e.clientX - pr.x, e.clientY - pr.y) < 10)) return;
    window.clearTimeout(pr.t);
    press.current = null;
  };
  const cols = page.columns.map((c) => c.name);
  const byName = new Map((info?.columns ?? []).map((c) => [c.name, c]));
  const fkCols = new Set((info?.foreignKeys ?? []).flatMap((f) => f.columns));
  const idI = cols.indexOf(pk[0] ?? cols[0]);
  const pillI = cols.findIndex((n) => byName.get(n)?.values?.length);
  const typeOf = (n: string, i: number) => byName.get(n)?.type ?? page.columns[i]?.type ?? '';
  const amountI = cols.findIndex((n, i) => i !== idI && !fkCols.has(n) && isNumType(typeOf(n, i)));
  const fkI = cols.findIndex((n) => fkCols.has(n));
  const timeI = cols.findIndex((n, i) => /time|date/i.test(typeOf(n, i)));
  const textI = cols.findIndex((n, i) => i !== idI && i !== pillI && /char|text/i.test(typeOf(n, i)));
  const when = (v: Cell) => {
    const s = cellText(v);
    const m = /(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2})/.exec(s);
    if (!m) return s;
    return m[1] === new Date().toISOString().slice(0, 10) ? m[2] : m[1];
  };
  if (page.rows.length === 0) return <div className="db-empty">No rows</div>;
  return (
    <ul className={`db-rowlist ${picking ? 'is-picking' : ''}`} aria-label="Rows" onScroll={() => endPress()}>
      {page.rows.map((r, i) => {
        const sub = [fkI >= 0 && r[fkI] !== null ? `${cols[fkI].replace(/_id$/, '')} ${cellText(r[fkI])}` : '', timeI >= 0 && r[timeI] !== null ? when(r[timeI]) : '', fkI < 0 && textI >= 0 && r[textI] !== null ? cellText(r[textI]) : '']
          .filter(Boolean)
          .join(' · ');
        return (
          <li key={i}>
            <button
              type="button"
              className={`db-rowcard ${deleted.has(i) ? 'is-del' : ''} ${picked.has(i) ? 'is-picked' : ''}`}
              aria-pressed={picking ? picked.has(i) : undefined}
              onPointerDown={(e) => startPress(e, i)}
              onPointerMove={endPress}
              onPointerUp={endPress}
              onPointerCancel={endPress}
              onContextMenu={(e) => {
                // Android's long press, a mouse's right click
                e.preventDefault();
                endPress();
                if (long.current) return;
                long.current = true;
                onPick(i);
              }}
              onClick={() => {
                if (long.current) return void (long.current = false);
                if (picking) onPick(i);
                else onOpen(i);
              }}
            >
              {picking && <span className="db-rowcard-ck" aria-hidden="true" />}
              <span className="db-rowcard-top">
                <b className="mono">#{cellText(r[idI])}</b>
                {pillI >= 0 && r[pillI] !== null && <span className={`db-pill tone-${pillTone(cellText(r[pillI]))}`}>{cellText(r[pillI])}</span>}
                <span className="db-spacer" />
                {amountI >= 0 && <span className="mono">{numText(r[amountI])}</span>}
              </span>
              {sub && <span className="db-rowcard-sub truncate">{sub}</span>}
            </button>
          </li>
        );
      })}
    </ul>
  );
}

function RowDetail(p: {
  table: string;
  info: TableInfo | null;
  columns: string[];
  row: Cell[];
  pkValue: string;
  edits: Record<string, unknown>;
  specs: Map<string, ColumnSpec>;
  fkSources: Map<string, FkSource>;
  editable: boolean;
  deleted: boolean;
  sheet?: boolean;
  /** ◀ ▶: the row's place in the rows it steps through */
  step?: { at: number; of: number; go: (d: -1 | 1) => void };
  onEdit: (col: string, v: unknown) => void;
  onDelete: () => void;
  onFollow: (col: string) => void;
  onReferenced: (fk: ForeignKey) => void;
  onClose: () => void;
}) {
  const [editing, setEditing] = useState(!p.sheet);
  const cols = new Map((p.info?.columns ?? []).map((c) => [c.name, c]));
  const fks = p.info?.foreignKeys ?? [];
  const canEdit = p.editable && editing;
  const step = p.step && p.step.of > 1 && (
    <span className="db-detail-step">
      <Button size="sm" variant="ghost" iconOnly icon="chevronLeft" aria-label="Previous row" disabled={p.step.at === 0} onClick={() => p.step?.go(-1)} />
      <span className="tabular">
        {p.step.at + 1} / {p.step.of}
      </span>
      <Button size="sm" variant="ghost" iconOnly icon="chevronRight" aria-label="Next row" disabled={p.step.at >= p.step.of - 1} onClick={() => p.step?.go(1)} />
    </span>
  );
  const fields = (
    <div className="db-detail-body">
      {p.columns.map((name, i) => {
        const c = cols.get(name);
        const edited = name in p.edits;
        const v = edited ? p.edits[name] : p.row[i];
        const fk = fks.find((f) => f.columns.includes(name));
        const spec = p.specs.get(name);
        return (
          <div key={name} className="db-field">
            <label className="db-field-l" id={`dbf-${name}-l`} htmlFor={`dbf-${name}`}>
              {name} {!p.sheet && <small>{c ? `${shortType(c.type)}${c.valuesFrom === 'check' ? ' · check' : ''}` : ''}</small>}
              {edited && <span className="db-edited">edited</span>}
              {canEdit && c?.nullable && v !== null && spec?.kind !== 'bool' && spec?.kind !== 'readonly' && (
                <button type="button" className="db-link-btn" onClick={() => p.onEdit(name, null)}>
                  NULL
                </button>
              )}
            </label>
            {spec && (
              <FieldEditor
                key={`${p.pkValue}:${name}`}
                id={`dbf-${name}`}
                spec={spec}
                value={v}
                edited={edited}
                readOnly={!canEdit || spec.kind === 'readonly'}
                native={p.sheet}
                fk={p.fkSources.get(name)}
                onChange={(x) => p.onEdit(name, x)}
              />
            )}
            {edited && <span className="db-was">was {cellText(p.row[i])}</span>}
            {fk && v !== null && (
              <button type="button" className="db-link-btn" onClick={() => p.onFollow(name)}>
                → {fk.refTable} #{cellText(v)}
              </button>
            )}
          </div>
        );
      })}
      {(p.info?.referencedBy ?? []).length > 0 && (
        <div className="db-field db-refby">
          <span className="db-field-l">Referenced by</span>
          {(p.info?.referencedBy ?? []).map((fk) => (
            <button key={fk.name + fk.refTable} type="button" className="db-link-btn" onClick={() => p.onReferenced(fk)}>
              {fk.refTable} · {fk.refColumns.join(', ')}
            </button>
          ))}
        </div>
      )}
      {p.editable && !p.sheet && (
        <button type="button" className={`db-link-btn ${p.deleted ? '' : 'is-danger'}`} onClick={p.onDelete}>
          {p.deleted ? 'Keep this row' : 'Delete this row'}
        </button>
      )}
    </div>
  );
  if (p.sheet) {
    const json = Object.fromEntries(p.columns.map((n, i) => [n, p.row[i]]));
    return (
      <Modal
        title={`Row ${p.pkValue}`}
        icon="table"
        size="md"
        onClose={p.onClose}
        className="db-row-sheet"
        actions={step || <span className="db-detail-sub">{p.table}</span>}
        footer={
          <>
            <Button icon="copy" onClick={() => void navigator.clipboard?.writeText(JSON.stringify(json, null, 2)).then(() => toast.success('Copied'))}>
              Copy JSON
            </Button>
            {p.editable && !editing ? (
              <Button variant="primary" icon="pencil" onClick={() => setEditing(true)}>
                Edit
              </Button>
            ) : p.editable ? (
              <Button variant={p.deleted ? 'secondary' : 'danger-ghost'} icon={p.deleted ? 'undo' : 'trash'} onClick={p.onDelete}>
                {p.deleted ? 'Keep' : 'Delete'}
              </Button>
            ) : null}
          </>
        }
      >
        {fields}
      </Modal>
    );
  }
  return (
    <aside className="db-detail" aria-label="The row">
      <div className="db-detail-h">
        <Icon name="table" />
        <b>Row {p.pkValue}</b>
        <span className="db-detail-sub">{p.table}</span>
        <span className="db-spacer" />
        {step}
        <Button size="sm" variant="ghost" iconOnly icon="close" aria-label="Close the row" onClick={p.onClose} />
      </div>
      {fields}
    </aside>
  );
}

function Structure({ info }: { info: TableInfo }) {
  return (
    <div className="db-struct">
      <table className="db-plain">
        <thead>
          <tr>
            <th>Column</th>
            <th>Type</th>
            <th>Null</th>
            <th>Default</th>
            <th>Key</th>
            <th>Extra</th>
            <th>Comment</th>
          </tr>
        </thead>
        <tbody>
          {info.columns.map((c) => (
            <tr key={c.name}>
              <td className="mono db-strong">{c.name}</td>
              <td className="mono db-dim">{c.type}</td>
              <td>{c.nullable ? 'yes' : ''}</td>
              <td className="mono db-dim">{c.default ?? ''}</td>
              <td>{c.key === 'PRI' ? <span className="db-pill tone-warn">PK</span> : c.key}</td>
              <td className="db-dim">{c.extra}</td>
              <td className="db-dim">{c.comment}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="db-ddl-head">
        <b>DDL</b>
        <Button size="sm" variant="ghost" icon="copy" onClick={() => void navigator.clipboard?.writeText(info.ddl)}>
          Copy
        </Button>
      </div>
      <pre className="db-sql-preview">{info.ddl}</pre>
    </div>
  );
}

function Indexes({ info }: { info: TableInfo }) {
  return (
    <div className="db-struct">
      <table className="db-plain">
        <thead>
          <tr>
            <th>Index</th>
            <th>Columns</th>
            <th>Unique</th>
            <th>Kind</th>
          </tr>
        </thead>
        <tbody>
          {(info.indexes ?? []).map((ix) => (
            <tr key={ix.name}>
              <td className="mono db-strong">
                {ix.name} {ix.primary && <span className="db-pill tone-warn">PK</span>}
              </td>
              <td className="mono db-dim">{ix.columns.join(', ')}</td>
              <td>{ix.unique ? 'yes' : ''}</td>
              <td className="db-dim">{ix.kind}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {(info.indexes ?? []).length === 0 && <p className="db-dlg-note">No index.</p>}
    </div>
  );
}

function Relations({ info, onOpen }: { info: TableInfo; onOpen?: (schema: string, table: string) => void }) {
  const row = (fk: ForeignKey, out: boolean) => (
    <tr key={fk.name + fk.refTable + out}>
      <td className="mono db-dim">{fk.name}</td>
      <td className="mono">{out ? `${info.name}(${fk.columns.join(', ')})` : `${fk.refTable}(${fk.refColumns.join(', ')})`}</td>
      <td className="db-dim">→</td>
      <td className="mono">
        {onOpen ? (
          <button type="button" className="db-link-btn" onClick={() => onOpen(fk.refSchema, fk.refTable)}>
            {out ? `${fk.refTable}(${fk.refColumns.join(', ')})` : `${info.name}(${fk.columns.join(', ')})`}
          </button>
        ) : out ? (
          `${fk.refTable}(${fk.refColumns.join(', ')})`
        ) : (
          `${info.name}(${fk.columns.join(', ')})`
        )}
      </td>
    </tr>
  );
  return (
    <div className="db-struct">
      <h4 className="db-cap">Points to</h4>
      <table className="db-plain">
        <tbody>{(info.foreignKeys ?? []).map((f) => row(f, true))}</tbody>
      </table>
      {(info.foreignKeys ?? []).length === 0 && <p className="db-dlg-note">No foreign key.</p>}
      <h4 className="db-cap">Pointed to by</h4>
      <table className="db-plain">
        <tbody>{(info.referencedBy ?? []).map((f) => row(f, false))}</tbody>
      </table>
      {(info.referencedBy ?? []).length === 0 && <p className="db-dlg-note">No table points here.</p>}
      <p className="db-dlg-note">{compactNum(info.rows) ? `≈${info.rows.toLocaleString()} rows` : ''}</p>
    </div>
  );
}
