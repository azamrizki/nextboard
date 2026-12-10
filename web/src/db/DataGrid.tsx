// The grid of the database browser (mockup 1): a table's rows or a query's result. Rows are
// windowed, so a page of thousands scrolls smoothly. Values read by their kind: numbers right and
// grouped, text in the string colour, a foreign key in blue that opens its row, an enum as a pill,
// NULL quiet. In a table view cells edit in place (double-click, Enter, or just typing) with an
// editor by the column's type (CellEditor); edits stay pending, coloured, until the view saves
// them; a value that does not fit its column shows red.
//
// As DBeaver's (mockup db-table-editor, sections 3, 7, 9, 10): cells are picked as a range (drag,
// Shift click, Shift arrows), rows by their number (Ctrl and Shift add); Ctrl C copies them as
// tab-separated text and Ctrl V pastes such text over them, each value checked by its column;
// Ctrl Shift C and V ask how. Delete empties cells, Ctrl Delete marks rows to be deleted on Save.
// A right click gives a cell's or a column's menu; a header's edge drags its width; columns hide
// and pin to the left, kept per table.

import { useEffect, useMemo, useRef, useState, type ClipboardEvent as RClipboardEvent, type KeyboardEvent as RKeyboardEvent, type MouseEvent as RMouseEvent, type PointerEvent as RPointerEvent, type ReactNode } from 'react';
import { ContextMenu, type MenuEntry } from '../components/Menu';
import { toast } from '../components/Toast';
import { fmt, keyLetter, mod as isMod } from '../lib/keys';
import { boolOf, checkValue, editText, keyFits, type ColumnSpec } from './cellType';
import { CellEditor, type Move } from './CellEditor';
import { AdvancedCopy, AdvancedPaste } from './ClipDialogs';
import { copyText, parseClip, pasteValue, quickCopy, type CopySource } from './clip';
import type { FkSource } from './fkLookup';
import { ColumnFilter, GridPopover } from './GridMenus';
import { useGridLayout, visibleOrder } from './gridLayout';
import type { Cell, Filter } from './types';

/** Marks rows to go on Save (⌘⌫ on a Mac, which may have no Delete key). */
export const DELETE_ROW = 'Mod+Delete|mac:Mod+Backspace';

export interface GridColumn {
  name: string;
  type?: string;
  /** under the name: "bigint · PK", "bigint → users", "varchar(255) · null" */
  sub?: string;
  /** a foreign key: its values link to the row they point to */
  fk?: boolean;
  key?: string;
  /** an enum's values: its cells are pills */
  values?: string[];
  /** how its cells edit and what they accept (a table's columns) */
  spec?: ColumnSpec;
  /** a foreign key's lookup */
  fkSource?: FkSource;
}

/** A value put in a cell: r counts the new rows first, then the page's. */
export interface Put {
  r: number;
  col: string;
  value: unknown;
}

/** What a table view lets the column menus do with its filters. */
export interface GridFilters {
  has: (column: string) => boolean;
  add: (f: Filter) => void;
  clear: (column: string) => void;
  /** the column's distinct values to pick from */
  distinct?: (column: string, close: () => void) => ReactNode;
}

export interface GridProps {
  columns: GridColumn[];
  rows: Cell[][];
  /** the number shown before the first row (a page's offset + 1) */
  first?: number;
  editable?: boolean;
  /** edited cells: row → column → the new value */
  edits?: Map<number, Record<string, unknown>>;
  deleted?: Set<number>;
  /** rows added, shown first */
  added?: Record<string, unknown>[];
  /** the page's row the detail follows */
  selected?: number | null;
  onSelect?: (row: number) => void;
  /** a row's number double-clicked (or Space): its detail */
  onOpenRow?: (row: number) => void;
  /** values put in cells, and rows added after the last (a paste longer than the page) */
  onPut?: (cells: Put[], newRows?: Record<string, unknown>[]) => void;
  /** Ctrl Delete: the page's rows marked to be deleted on Save (all marked: kept), new rows gone */
  onToggleDelete?: (rows: number[]) => void;
  onDuplicate?: (rows: number[]) => void;
  onNewRow?: () => void;
  onAddRows?: (rows: Record<string, unknown>[]) => void;
  onFk?: (column: string, value: Cell) => void;
  sort?: { column: string; desc?: boolean }[];
  /** a header clicked (dir undefined: the next order) or an order picked from its menu */
  onSort?: (column: string, dir?: 'asc' | 'desc' | null) => void;
  /** the rows picked by their number (new rows first); the grid keeps its own when not given */
  rowSel?: number[];
  onRowSel?: (rows: number[]) => void;
  /** Tab: the picked rows as records */
  onRecord?: () => void;
  /** where the columns' widths, hidden and pinned ones are kept ("conn|db|schema.table") */
  layoutKey?: string;
  /** for the SQL a copy writes */
  copy?: { driver: string; schema: string; table: string; keyOf?: (r: number) => Record<string, unknown> | undefined };
  filters?: GridFilters;
  /** kept but not shown (the record view is): it keeps its cell, and takes the focus back */
  hidden?: boolean;
  /** a touch screen (mockup db-table-editor, 13): taller rows, a tap on the current cell edits
   * it, a tap on a row's number adds it to the picked ones, a long press gives the menu */
  touch?: boolean;
  label: string;
}

const ROW_H = 29;
const TOUCH_ROW_H = 36;
const RN_W = 46;

export function cellText(v: Cell | unknown): string {
  if (v === null || v === undefined) return 'NULL';
  if (typeof v === 'object') {
    const o = v as Record<string, unknown>;
    if (typeof o.$cut === 'string') return o.$cut;
    if (typeof o.$bin === 'string') return `0x${o.$bin}${(o.len as number) > o.$bin.length / 2 ? '…' : ''}`;
    return JSON.stringify(v);
  }
  return String(v);
}

export type CellKind = 'null' | 'num' | 'str' | 'enum' | 'fk' | 'plain' | 'special';

const NUM_TYPE = /\b(tiny|small|medium|big)?int(eger)?\d*\b|serial|decimal|numeric|float|double|real|money/i;
const STR_TYPE = /char|text|citext|uuid|inet|cidr|macaddr|name\b|enum|set\(/i;

/** A column type that holds numbers. */
export const isNumType = (t: string | undefined) => !!t && NUM_TYPE.test(t) && !/point|interval/i.test(t);

/** How a cell reads: by its column's type, else by its value. */
export function cellKind(v: unknown, col: Pick<GridColumn, 'type' | 'fk' | 'values'>): CellKind {
  if (v === null || v === undefined) return 'null';
  if (typeof v === 'object') return 'special';
  if (col.fk) return 'fk';
  if (col.values?.length || /^enum\b/i.test(col.type ?? '')) return 'enum';
  if (typeof v === 'number' || (col.type && NUM_TYPE.test(col.type) && !/point|interval/i.test(col.type))) return 'num';
  if (typeof v === 'boolean') return 'plain';
  if (col.type && STR_TYPE.test(col.type)) return 'str';
  return 'plain';
}

const GROUP = new Intl.NumberFormat(undefined, { useGrouping: true, maximumFractionDigits: 0 });
const DECIMAL = (1.5).toLocaleString(undefined).charAt(1);

/** A number as it reads: its integer part grouped (big ones too), its decimals as the database gives them. */
export function numText(v: Cell | unknown): string {
  const s = cellText(v);
  const m = /^(-?)(\d+)(?:\.(\d+))?$/.exec(s);
  if (!m) return s;
  let int: string;
  try {
    int = GROUP.format(BigInt(m[2]));
  } catch {
    int = m[2];
  }
  return `${m[1]}${int}${m[3] !== undefined ? DECIMAL + m[3] : ''}`;
}

// the words statuses use, by what they mean: done, waiting, back, failed, off
const TONES: [RegExp, string][] = [
  [/^(paid|active|success|succeeded|done|completed?|delivered|approved|enabled|published|verified|ok|open|online|yes|true|settled|confirmed)$/i, 'ok'],
  [/^(pending|processing|waiting|queued|draft|review|in[_ -]?progress|unpaid|hold|on[_ -]?hold|partial|running|scheduled)$/i, 'warn'],
  [/^(refunded|returned|archived|reversed|chargeback)$/i, 'violet'],
  [/^(failed|error|rejected|declined|expired|blocked|banned|overdue|deleted|fraud)$/i, 'err'],
  [/^(cancell?ed|inactive|disabled|closed|no|false|unknown|void|offline)$/i, 'off'],
];
const HUES = ['info', 'cyan', 'violet', 'warn', 'ok'];

export function pillTone(v: string): string {
  for (const [re, tone] of TONES) if (re.test(v)) return tone;
  let h = 0;
  for (let i = 0; i < v.length; i++) h = (h * 31 + v.charCodeAt(i)) >>> 0;
  return HUES[h % HUES.length];
}

function widthOf(col: GridColumn, rows: Cell[][], i: number, n = 60, most = 44): number {
  let chars = Math.max(col.name.length * 1.05, (col.sub ?? '').length * 0.86);
  for (let r = 0; r < Math.min(rows.length, n); r++) chars = Math.max(chars, Math.min(most, cellText(rows[r][i]).length * 1.04));
  return Math.round(Math.min(most > 44 ? 900 : 360, Math.max(64, chars * 7.4 + 22)));
}

/** What a cell shows (not a boolean's box): its kind, as a class, and its content. */
export function cellBody(v: unknown, c: GridColumn, o: { unset?: boolean; isNew?: boolean; label: string; onFk?: () => void }): { kind: CellKind; content: ReactNode } {
  const kind = o.isNew && (v === null || o.unset) ? 'null' : cellKind(v, c);
  // a new row's cell not set: the database's default, its own key, or NULL
  if (o.unset && (c.spec?.auto || (!c.spec && c.key === 'PRI'))) return { kind, content: <span className="db-auto">auto</span> };
  if (o.unset && c.spec?.hasDefault) return { kind, content: <span className="db-auto">default</span> };
  if (c.spec?.kind === 'bool' && (v === null || v === undefined || o.unset))
    return { kind, content: <span className="db-bool is-null" role="checkbox" aria-checked="mixed" aria-label={`${o.label}: NULL`} /> };
  const text = cellText(v);
  // amounts grouped; a key (an id) as it is
  let content: ReactNode = kind === 'num' && c.key !== 'PRI' && !/^(id|.*_id)$/i.test(c.name) ? numText(v) : text;
  if (kind === 'enum') content = <span className={`db-pill tone-${pillTone(text)}`}>{text}</span>;
  if (kind === 'fk' && o.onFk)
    content = (
      <button type="button" className="db-fk-btn" onClick={(e) => (e.stopPropagation(), o.onFk?.())} title={`Open the row ${text} points to`}>
        {text}
      </button>
    );
  return {
    kind,
    content: (
      <>
        {content}
        {typeof v === 'object' && v !== null && '$cut' in (v as object) && <span className="db-cut">…</span>}
      </>
    ),
  };
}

/** The empty value of a column: NULL when it takes it, else an empty text (a boolean: false). */
export const emptyOf = (spec: ColumnSpec | undefined): unknown => (!spec || spec.nullable ? null : spec.kind === 'bool' ? false : '');

interface Pos {
  r: number;
  /** the visible column (pinned first, hidden left out) */
  c: number;
}

const between = (a: number, b: number) => Array.from({ length: Math.abs(b - a) + 1 }, (_, i) => Math.min(a, b) + i);
const plural = (n: number, one: string) => `${n.toLocaleString()} ${one}${n === 1 ? '' : 's'}`;

export function DataGrid(p: GridProps) {
  const box = useRef<HTMLDivElement>(null);
  const [top, setTop] = useState(0);
  const [height, setHeight] = useState(400);
  const [cur, setCur] = useState<Pos | null>(null);
  // the other corner of a range of cells; the same as cur: one cell
  const [anchor, setAnchor] = useState<Pos | null>(null);
  const [editing, setEditing] = useState<{ r: number; c: number; typed?: string } | null>(null);
  const [ownRows, setOwnRows] = useState<number[]>([]);
  const rowSel = p.rowSel ?? ownRows;
  const setRowSel = p.onRowSel ?? setOwnRows;
  const rowSet = useMemo(() => new Set(rowSel), [rowSel]);
  const lastRow = useRef<number | null>(null);
  const ROW = p.touch ? TOUCH_ROW_H : ROW_H;
  // what the last press was made with: a finger taps where a mouse would double-click
  const finger = useRef(false);
  const press = useRef<{ t: number; x: number; y: number } | null>(null);
  const drag = useRef(false);
  const advancedPaste = useRef(false);
  const [menu, setMenu] = useState<{ x: number; y: number; kind: 'cell' | 'head' | 'hidden'; col?: number } | null>(null);
  const [pop, setPop] = useState<{ kind: 'filter' | 'distinct'; col: number } | null>(null);
  const [copyDlg, setCopyDlg] = useState<CopySource | null>(null);
  const [pasteDlg, setPasteDlg] = useState<{ text: string } | null>(null);
  const heads = useRef(new Map<number, HTMLDivElement>());
  const [layout, setLayout] = useGridLayout(p.layoutKey);
  const added = p.added ?? [];
  const names = useMemo(() => p.columns.map((c) => c.name), [p.columns]);
  const vis = useMemo(() => visibleOrder(names, layout), [names, layout]);
  const auto = useMemo(() => p.columns.map((c, i) => widthOf(c, p.rows, i)), [p.columns, p.rows]);
  const total = added.length + p.rows.length;
  const pinned = new Set(layout.pinned);
  const widthAt = (i: number) => layout.widths[names[i]] ?? auto[i];
  // a pinned column's place from the left, after the row numbers
  const lefts: number[] = [];
  let pinEnd = -1;
  {
    let x = RN_W;
    vis.forEach((i, k) => {
      if (!pinned.has(names[i])) return;
      lefts[k] = x;
      x += widthAt(i);
      pinEnd = k;
    });
  }
  const hiddenNow = layout.hidden.filter((n) => names.includes(n));

  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setHeight(el.clientHeight));
    ro.observe(el);
    setHeight(el.clientHeight);
    return () => ro.disconnect();
  }, []);

  const wasHidden = useRef(p.hidden);
  useEffect(() => {
    if (wasHidden.current && !p.hidden) box.current?.focus();
    wasHidden.current = p.hidden;
  }, [p.hidden]);

  useEffect(() => {
    const up = () => (drag.current = false);
    window.addEventListener('mouseup', up);
    return () => window.removeEventListener('mouseup', up);
  }, []);

  // a page gone: its cells too
  const at = cur && cur.r < total && cur.c < vis.length ? cur : null;

  const from = Math.max(0, Math.floor(top / ROW) - 8);
  const to = Math.min(total, Math.ceil((top + height) / ROW) + 8);

  const valueAt = (r: number, i: number): unknown => {
    if (r < added.length) return added[r][p.columns[i].name] ?? null;
    const row = r - added.length;
    const e = p.edits?.get(row);
    if (e && p.columns[i].name in e) return e[p.columns[i].name];
    return p.rows[row]?.[i];
  };

  const canEditCell = (r: number, k: number) => {
    const col = p.columns[vis[k]];
    return !!p.editable && !!col && !(r >= added.length && p.deleted?.has(r - added.length)) && col.spec?.kind !== 'readonly';
  };

  const put = (cells: { r: number; k: number; value: unknown }[], newRows?: Record<string, unknown>[]) => {
    const out = cells.filter((x) => canEditCell(x.r, x.k)).map((x) => ({ r: x.r, col: p.columns[vis[x.k]].name, value: x.value }));
    if (out.length || newRows?.length) p.onPut?.(out, newRows);
  };

  // what is picked: rows by their number, else a range of cells, else the current cell
  const rect = at && anchor && (anchor.r !== at.r || anchor.c !== at.c) && anchor.r < total && anchor.c < vis.length ? { r0: Math.min(anchor.r, at.r), r1: Math.max(anchor.r, at.r), c0: Math.min(anchor.c, at.c), c1: Math.max(anchor.c, at.c) } : null;
  const picked = rowSel.filter((r) => r < total).sort((a, b) => a - b);
  const targetRows = () => (picked.length ? picked : rect ? between(rect.r0, rect.r1) : at ? [at.r] : []);
  const targetCols = () => (picked.length ? vis.map((_, k) => k) : rect ? between(rect.c0, rect.c1) : at ? [at.c] : []);
  const inRect = (r: number, k: number) => !!rect && r >= rect.r0 && r <= rect.r1 && k >= rect.c0 && k <= rect.c1;
  const nCells = targetRows().length * targetCols().length;

  const startEdit = (r: number, k: number, typed?: string) => {
    if (!canEditCell(r, k)) return;
    const spec = p.columns[vis[k]].spec;
    // a boolean flips: false → true → NULL (when it may be) → false
    if (spec?.kind === 'bool') {
      if (typed !== undefined && typed !== ' ') return;
      const v = valueAt(r, vis[k]);
      const b = v === undefined ? null : boolOf(v);
      put([{ r, k, value: b === false ? true : b === true && spec.nullable ? null : false }]);
      return;
    }
    setEditing({ r, c: k, typed });
  };

  const scrollTo = (r: number, k?: number) => {
    const el = box.current;
    if (!el) return;
    if (r * ROW < el.scrollTop) el.scrollTop = r * ROW;
    if ((r + 2) * ROW > el.scrollTop + el.clientHeight) el.scrollTop = (r + 2) * ROW - el.clientHeight;
    if (k === undefined || pinned.has(names[vis[k]])) return;
    // a column under the pinned ones, or past the right edge, comes into view
    let x = RN_W;
    for (let j = 0; j < k; j++) x += widthAt(vis[j]);
    const pinW = pinEnd >= 0 ? lefts[pinEnd] + widthAt(vis[pinEnd]) : RN_W;
    if (x - pinW < el.scrollLeft) el.scrollLeft = Math.max(0, x - pinW);
    const w = widthAt(vis[k]);
    if (x + w > el.scrollLeft + el.clientWidth) el.scrollLeft = x + w - el.clientWidth;
  };

  const goTo = (r: number, k: number, extend = false) => {
    const pos = { r: Math.max(0, Math.min(total - 1, r)), c: Math.max(0, Math.min(vis.length - 1, k)) };
    if (extend) setAnchor(rect ? anchor : (at ?? pos));
    else setAnchor(pos);
    setCur(pos);
    if (rowSel.length && !extend) setRowSel([]);
    if (pos.r >= added.length) p.onSelect?.(pos.r - added.length);
    scrollTo(pos.r, pos.c);
  };

  const done = (value: unknown, move: Move) => {
    if (!editing) return;
    const { r, c } = editing;
    if (value !== undefined) put([{ r, k: c, value }]);
    setEditing(null);
    if (move) goTo(r + (move === 'down' ? 1 : move === 'up' ? -1 : 0), c + (move === 'right' ? 1 : move === 'left' ? -1 : 0));
    box.current?.focus();
  };

  // ---- the picked cells' text, and pasting over them ----

  const selectionText = () => {
    const cols = targetCols().map((k) => vis[k]);
    return quickCopy(
      cols.map((i) => names[i]),
      targetRows().map((r) => cols.map((i) => valueAt(r, i))),
    );
  };

  const copySource = (): CopySource => {
    const rows = targetRows();
    const cols = targetCols().map((k) => vis[k]);
    const keyOf = p.copy?.keyOf;
    const keys = keyOf ? rows.map((r) => keyOf(r)) : [];
    return {
      driver: p.copy?.driver ?? '',
      schema: p.copy?.schema ?? '',
      table: p.copy?.table ?? '',
      columns: cols.map((i) => ({ name: names[i], spec: p.columns[i].spec })),
      rows: rows.map((r) => cols.map((i) => valueAt(r, i))),
      numbers: rows.map((r) => (r < added.length ? 0 : (p.first ?? 1) + r - added.length)),
      keys: keys.length && keys.every(Boolean) ? (keys as Record<string, unknown>[]) : undefined,
    };
  };

  const copySelection = async () => {
    const n = targetRows().length;
    if (await copyText(selectionText())) toast.success(`Copied ${plural(nCells, 'cell')}${n > 1 ? ` of ${plural(n, 'row')}` : ''}`);
    else toast.error(`The browser did not let the copy through: use ${fmt('Mod+C')}`);
  };

  const pasteText = (text: string) => {
    if (!p.editable || !at) return;
    const lines = parseClip(text).rows;
    if (!lines.length) return;
    const start = rect ? { r: rect.r0, c: rect.c0 } : picked.length ? { r: picked[0], c: 0 } : at;
    const cells: { r: number; k: number; value: unknown }[] = [];
    const newRows: Record<string, unknown>[] = [];
    const valueFor = (k: number, t: string) => {
      const col = p.columns[vis[k]];
      if (!col || col.spec?.kind === 'readonly') return undefined;
      const v = pasteValue(col.spec, t, { nullWord: true, emptyDefault: false });
      return 'unset' in v ? undefined : v;
    };
    // one value over many cells fills them all, as a spreadsheet does
    if (lines.length === 1 && lines[0].length === 1 && nCells > 1) {
      for (const r of targetRows())
        for (const k of targetCols()) {
          const v = valueFor(k, lines[0][0]);
          if (v) cells.push({ r, k, value: v.value });
        }
    } else {
      lines.forEach((line, i) => {
        const r = start.r + i;
        const rec: Record<string, unknown> = {};
        line.forEach((t, j) => {
          const k = start.c + j;
          if (k >= vis.length) return;
          const v = valueFor(k, t);
          if (!v) return;
          if (r < total) cells.push({ r, k, value: v.value });
          else rec[names[vis[k]]] = v.value;
        });
        if (r >= total && Object.keys(rec).length) newRows.push(rec);
      });
      const r1 = Math.min(total - 1, start.r + lines.length - 1);
      const c1 = Math.min(vis.length - 1, start.c + Math.max(...lines.map((l) => l.length)) - 1);
      if (rowSel.length) setRowSel([]);
      setAnchor({ r: start.r, c: start.c });
      setCur({ r: r1, c: c1 });
    }
    put(cells, newRows);
  };

  const readClipboard = async (): Promise<string | null> => {
    try {
      return (await navigator.clipboard?.readText?.()) ?? null;
    } catch {
      return null;
    }
  };

  const openPaste = async () => setPasteDlg({ text: (await readClipboard()) ?? '' });

  const pasteFromMenu = async () => {
    const t = await readClipboard();
    if (t === null) toast.error(`The browser keeps the clipboard from the page: press ${fmt('Mod+V')} on the grid`);
    else pasteText(t);
  };

  // keys, copy and paste of the grid itself: not of an editor in it, nor a dialog it opened
  const own = (t: EventTarget) => !!box.current?.contains(t as Node) && !(t as HTMLElement).closest('input, textarea, select');

  const onCopy = (e: RClipboardEvent) => {
    if (editing || (!at && !picked.length) || !own(e.target)) return;
    e.preventDefault();
    e.clipboardData.setData('text/plain', selectionText());
  };

  const onPaste = (e: RClipboardEvent) => {
    if (editing || !own(e.target)) return;
    const text = e.clipboardData.getData('text/plain');
    e.preventDefault();
    if (advancedPaste.current) {
      advancedPaste.current = false;
      if (p.editable && at) setPasteDlg({ text });
      return;
    }
    pasteText(text);
  };

  // ---- actions on the picked cells and rows ----

  const emptyCells = () => put(targetRows().flatMap((r) => targetCols().map((k) => ({ r, k, value: emptyOf(p.columns[vis[k]].spec) }))));
  const nullCells = () => put(targetRows().flatMap((r) => targetCols().filter((k) => p.columns[vis[k]].spec?.nullable !== false).map((k) => ({ r, k, value: null }))));
  const editedCells = () =>
    targetRows().flatMap((r) => {
      const e = r >= added.length ? p.edits?.get(r - added.length) : undefined;
      return e ? targetCols().filter((k) => names[vis[k]] in e).map((k) => ({ r, k, value: p.rows[r - added.length][vis[k]] })) : [];
    });
  const toggleDelete = () => p.onToggleDelete?.(targetRows());
  const allDeleted = () => {
    const rows = targetRows();
    return rows.length > 0 && rows.every((r) => r >= added.length && p.deleted?.has(r - added.length));
  };

  const pickRow = (e: RMouseEvent, r: number) => {
    e.stopPropagation();
    let next: number[];
    if (e.shiftKey && lastRow.current !== null) {
      const span = between(lastRow.current, r);
      next = e.ctrlKey || e.metaKey ? [...new Set([...rowSel, ...span])] : span;
    } else if (e.ctrlKey || e.metaKey || finger.current) {
      next = rowSet.has(r) ? rowSel.filter((x) => x !== r) : [...rowSel, r];
      lastRow.current = r;
    } else {
      next = [r];
      lastRow.current = r;
    }
    setRowSel(next);
    const pos = { r, c: at?.c ?? 0 };
    setCur(pos);
    setAnchor(pos);
    if (r >= added.length) p.onSelect?.(r - added.length);
    box.current?.focus();
  };

  const cellDown = (e: RMouseEvent, r: number, k: number) => {
    if (e.button !== 0) return;
    // the grid keeps the focus (a check box or a link in the cell would take it), and a drag
    // picks cells, not text
    e.preventDefault();
    box.current?.focus();
    // a finger on the current cell: its editor
    if (finger.current && at?.r === r && at.c === k && !rowSel.length && !rect) {
      startEdit(r, k);
      return;
    }
    if (e.shiftKey && at) {
      setAnchor(rect ? anchor : at);
      setCur({ r, c: k });
    } else {
      setCur({ r, c: k });
      setAnchor({ r, c: k });
      drag.current = true;
    }
    if (rowSel.length) setRowSel([]);
    if (r >= added.length) p.onSelect?.(r - added.length);
  };

  const openCellMenu = (r: number, k: number, x: number, y: number) => {
    if (!rowSet.has(r) && !inRect(r, k)) {
      setCur({ r, c: k });
      setAnchor({ r, c: k });
      if (rowSel.length) setRowSel([]);
      if (r >= added.length) p.onSelect?.(r - added.length);
    }
    setMenu({ x, y, kind: 'cell' });
  };
  const cellMenu = (e: RMouseEvent, r: number, k: number) => {
    e.preventDefault();
    e.stopPropagation();
    openCellMenu(r, k, e.clientX, e.clientY);
  };

  // a long press of a finger: the cell's menu (iOS gives no contextmenu event for it)
  const onPointerDown = (e: RPointerEvent) => {
    finger.current = e.pointerType === 'touch';
    if (!finger.current) return;
    const el = (e.target as Element).closest<HTMLElement>('[data-r]');
    if (!el) return;
    const r = Number(el.dataset.r);
    const k = el.dataset.k === undefined ? (at?.c ?? 0) : Number(el.dataset.k);
    const x = e.clientX;
    const y = e.clientY;
    const t = window.setTimeout(() => {
      press.current = null;
      openCellMenu(r, k, x, y);
    }, 550);
    press.current = { t, x, y };
  };
  const endPress = (e?: RPointerEvent) => {
    const pr = press.current;
    if (!pr) return;
    if (e && e.type === 'pointermove' && Math.hypot(e.clientX - pr.x, e.clientY - pr.y) < 10) return;
    window.clearTimeout(pr.t);
    press.current = null;
  };

  const headMenu = (e: RMouseEvent, i: number) => {
    e.preventDefault();
    e.stopPropagation();
    const el = heads.current.get(i)?.getBoundingClientRect();
    // the menu key: under the header, not at the screen's corner
    const keyboard = e.clientX === 0 && e.clientY === 0;
    setMenu({ x: keyboard && el ? el.left : e.clientX, y: keyboard && el ? el.bottom : e.clientY, kind: 'head', col: i });
  };

  // ---- columns: width, hidden, pinned ----

  const startResize = (e: RPointerEvent, i: number) => {
    e.preventDefault();
    e.stopPropagation();
    const x0 = e.clientX;
    const w0 = widthAt(i);
    const move = (ev: PointerEvent) => {
      const w = Math.round(Math.max(48, Math.min(1200, w0 + ev.clientX - x0)));
      setLayout((l) => ({ ...l, widths: { ...l.widths, [names[i]]: w } }));
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  };
  const fitWidth = (i: number) => setLayout((l) => ({ ...l, widths: { ...l.widths, [names[i]]: widthOf(p.columns[i], p.rows, i, 2000, 120) } }));
  const hide = (i: number) => vis.length > 1 && setLayout((l) => ({ ...l, hidden: [...l.hidden.filter((n) => n !== names[i]), names[i]] }));
  const togglePin = (i: number) => setLayout((l) => ({ ...l, pinned: l.pinned.includes(names[i]) ? l.pinned.filter((n) => n !== names[i]) : [...l.pinned, names[i]] }));

  // ---- the keyboard ----

  const onKey = (e: RKeyboardEvent) => {
    if (editing || !own(e.target)) return;
    const mod = isMod(e);
    const key = e.key.length === 1 ? keyLetter(e) : e.key;
    if (mod && key === 'a') {
      e.preventDefault();
      setRowSel(total > 0 ? between(0, total - 1) : []);
      setAnchor(at);
      return;
    }
    if (e.key === 'Escape' && (rowSel.length || rect)) {
      e.preventDefault();
      setRowSel([]);
      setAnchor(at);
      return;
    }
    if (mod && e.shiftKey && key === 'c') {
      e.preventDefault();
      if (at || picked.length) setCopyDlg(copySource());
      return;
    }
    // the paste event comes next: it opens the dialog with the text
    if (mod && key === 'v') {
      advancedPaste.current = e.shiftKey;
      return;
    }
    if (e.key === 'Tab' && p.onRecord && !mod && !e.altKey) {
      e.preventDefault();
      p.onRecord();
      return;
    }
    if (!at) {
      if (e.key.startsWith('Arrow') && total > 0) {
        e.preventDefault();
        goTo(0, 0);
      }
      return;
    }
    const spec = p.columns[vis[at.c]]?.spec;
    if (p.editable) {
      // Ctrl Delete (⌘ Backspace on a Mac): the rows are marked to go on Save, new ones go
      if ((e.key === 'Delete' && mod) || (e.key === 'Backspace' && e.metaKey)) {
        e.preventDefault();
        toggleDelete();
        return;
      }
      if (mod && e.shiftKey && key === 'n') {
        e.preventDefault();
        nullCells();
        return;
      }
      if (mod && !e.shiftKey && key === 'd' && p.onDuplicate) {
        e.preventDefault();
        p.onDuplicate(targetRows());
        return;
      }
      if (e.altKey && e.key === 'Insert' && p.onNewRow) {
        e.preventDefault();
        p.onNewRow();
        return;
      }
      // Delete empties the cells: NULL when the column takes it, else an empty text
      if (e.key === 'Delete' || (e.key === 'Backspace' && !e.ctrlKey)) {
        e.preventDefault();
        emptyCells();
        return;
      }
      // typing on a cell starts its editor with that key
      if (e.key.length === 1 && !mod && !e.altKey && e.key !== ' ') {
        if (spec && !keyFits(spec, e.key)) return;
        e.preventDefault();
        startEdit(at.r, at.c, e.key);
        return;
      }
    }
    const page = Math.max(1, Math.floor((box.current?.clientHeight ?? 300) / ROW) - 2);
    switch (e.key) {
      case 'ArrowDown':
        goTo(mod ? total - 1 : at.r + 1, at.c, e.shiftKey);
        break;
      case 'ArrowUp':
        goTo(mod ? 0 : at.r - 1, at.c, e.shiftKey);
        break;
      case 'ArrowLeft':
        goTo(at.r, mod ? 0 : at.c - 1, e.shiftKey);
        break;
      case 'ArrowRight':
        goTo(at.r, mod ? vis.length - 1 : at.c + 1, e.shiftKey);
        break;
      case 'PageDown':
        goTo(at.r + page, at.c, e.shiftKey);
        break;
      case 'PageUp':
        goTo(at.r - page, at.c, e.shiftKey);
        break;
      case 'Home':
        goTo(mod ? 0 : at.r, 0, e.shiftKey);
        break;
      case 'End':
        goTo(mod ? total - 1 : at.r, vis.length - 1, e.shiftKey);
        break;
      case 'Enter':
      case 'F2':
        startEdit(at.r, at.c);
        break;
      case ' ':
        if (spec?.kind === 'bool' && p.editable) startEdit(at.r, at.c, ' ');
        else if (at.r >= added.length) p.onOpenRow?.(at.r - added.length);
        break;
      default:
        return;
    }
    e.preventDefault();
  };

  // ---- the menus ----

  const cellItems = (): MenuEntry[] => {
    if (!at) return [];
    const rows = targetRows();
    const one = nCells === 1;
    const col = p.columns[vis[at.c]];
    const v = valueAt(at.r, vis[at.c]);
    const items: MenuEntry[] = [];
    if (p.editable && one && canEditCell(at.r, at.c)) items.push({ label: 'Edit cell', icon: 'pencil', shortcut: 'Enter', onSelect: () => startEdit(at.r, at.c) });
    const open = p.onOpenRow;
    if (open && at.r >= added.length && rows.length === 1) items.push({ label: 'Open the row', icon: 'table', shortcut: 'Space', onSelect: () => open(at.r - added.length) });
    items.push(
      { label: one ? 'Copy' : `Copy ${plural(nCells, 'cell')}`, icon: 'copy', shortcut: 'Mod+C', onSelect: () => void copySelection() },
      { label: 'Advanced copy…', icon: 'copy', shortcut: 'Mod+Shift+C', onSelect: () => setCopyDlg(copySource()) },
    );
    if (p.editable) {
      items.push(
        { label: 'Paste', icon: 'clipboard', shortcut: 'Mod+V', onSelect: () => void pasteFromMenu() },
        { label: 'Advanced paste…', icon: 'clipboard', shortcut: 'Mod+Shift+V', onSelect: () => void openPaste() },
        'sep',
        { label: one ? 'Empty the cell' : `Empty ${plural(nCells, 'cell')}`, icon: 'eraser', shortcut: 'Delete', onSelect: emptyCells },
        { label: 'Set NULL', icon: 'close', shortcut: 'Mod+Shift+N', disabled: targetCols().every((k) => p.columns[vis[k]].spec?.nullable === false), onSelect: nullCells },
      );
      const back = editedCells();
      if (back.length) items.push({ label: back.length === 1 ? 'Restore the original value' : `Restore ${back.length} original values`, icon: 'undo', onSelect: () => put(back) });
    }
    if (p.filters && one && at.r >= added.length && (v === null || typeof v !== 'object')) {
      const t = cellText(v);
      const short = t.length > 24 ? `${t.slice(0, 24)}…` : t;
      const f = p.filters;
      items.push(
        'sep',
        { type: 'heading', label: 'Filter by this value' },
        v === null
          ? { label: `${col.name} IS NULL`, icon: 'sliders', onSelect: () => f.add({ column: col.name, op: 'null' }) }
          : { label: `${col.name} = '${short}'`, icon: 'sliders', onSelect: () => f.add({ column: col.name, op: '=', value: editText(v) }) },
        v === null
          ? { label: `${col.name} IS NOT NULL`, icon: 'sliders', onSelect: () => f.add({ column: col.name, op: 'not null' }) }
          : { label: `${col.name} ≠ '${short}'`, icon: 'sliders', onSelect: () => f.add({ column: col.name, op: '!=', value: editText(v) }) },
      );
    }
    if (p.editable) {
      items.push('sep');
      if (p.onNewRow) items.push({ label: 'New row', icon: 'plus', shortcut: 'Alt Insert', onSelect: p.onNewRow });
      const dup = p.onDuplicate;
      if (dup) items.push({ label: rows.length === 1 ? 'Duplicate the row' : `Duplicate ${plural(rows.length, 'row')}`, icon: 'duplicate', shortcut: 'Mod+D', onSelect: () => dup(rows) });
      if (p.onToggleDelete)
        items.push(
          allDeleted()
            ? { label: rows.length === 1 ? 'Keep the row' : `Keep ${plural(rows.length, 'row')}`, icon: 'undo', shortcut: DELETE_ROW, onSelect: toggleDelete }
            : { label: rows.length === 1 ? 'Delete the row' : `Delete ${plural(rows.length, 'row')}`, icon: 'trash', danger: true, shortcut: DELETE_ROW, onSelect: toggleDelete },
        );
    }
    return items;
  };

  const headItems = (i: number): MenuEntry[] => {
    const c = p.columns[i];
    const s = p.sort?.find((x) => x.column === c.name);
    const items: MenuEntry[] = [{ type: 'heading', label: `${c.name}${c.sub ? ` · ${c.sub}` : ''}` }];
    const sortBy = p.onSort;
    if (sortBy) {
      items.push(
        { label: 'Sort ascending', icon: 'arrowUp', checked: !!s && !s.desc, onSelect: () => sortBy(c.name, 'asc') },
        { label: 'Sort descending', icon: 'arrowDown', checked: !!s?.desc, onSelect: () => sortBy(c.name, 'desc') },
      );
      if (s) items.push({ label: 'Clear the sort', icon: 'close', onSelect: () => sortBy(c.name, null) });
    }
    const f = p.filters;
    if (f)
      items.push(
        'sep',
        { type: 'heading', label: 'Filter' },
        { label: 'Filter this column…', icon: 'sliders', onSelect: () => setPop({ kind: 'filter', col: i }) },
        { label: 'IS NULL', icon: 'sliders', onSelect: () => f.add({ column: c.name, op: 'null' }) },
        { label: 'IS NOT NULL', icon: 'sliders', onSelect: () => f.add({ column: c.name, op: 'not null' }) },
        ...(f.distinct ? [{ label: 'Pick from distinct values…', icon: 'rows' as const, onSelect: () => setPop({ kind: 'distinct', col: i }) }] : []),
        { label: 'Remove its filters', icon: 'close', disabled: !f.has(c.name), onSelect: () => f.clear(c.name) },
      );
    items.push(
      'sep',
      { label: 'Hide the column', icon: 'eyeOff', disabled: vis.length < 2, onSelect: () => hide(i) },
      { label: pinned.has(c.name) ? 'Unpin' : 'Pin to the left', icon: 'pin', onSelect: () => togglePin(i) },
      { label: 'Fit the width to the values', icon: 'fit', onSelect: () => fitWidth(i) },
      { label: 'Copy the column name', icon: 'copy', onSelect: () => void copyText(c.name) },
      {
        label: 'Copy the column’s values',
        icon: 'copy',
        onSelect: () => void copyText((total > 0 ? between(0, total - 1) : []).map((r) => editText(valueAt(r, i))).join('\n')).then((ok) => ok && toast.success(`Copied ${plural(total, 'value')}`)),
      },
    );
    return items;
  };

  const hiddenItems = (): MenuEntry[] => [
    { label: 'Show all columns', icon: 'eye', onSelect: () => setLayout((l) => ({ ...l, hidden: [] })) },
    'sep',
    ...hiddenNow.map((n) => ({ label: `Show ${n}`, icon: 'eye' as const, onSelect: () => setLayout((l) => ({ ...l, hidden: l.hidden.filter((x) => x !== n) })) })),
  ];

  const popAnchor = useMemo(() => ({ current: pop ? (heads.current.get(pop.col) ?? null) : null }), [pop]);

  const tableW = RN_W + vis.reduce((a, i) => a + widthAt(i), 0);
  const sortOf = (name: string) => p.sort?.find((s) => s.column === name);
  const pinStyle = (k: number, w: number) => (lefts[k] !== undefined ? { width: w, left: lefts[k] } : { width: w });
  const pinClass = (k: number) => (lefts[k] !== undefined ? `is-pin ${k === pinEnd ? 'is-pin-end' : ''}` : '');
  const editableCols = vis.filter((i) => p.columns[i].spec?.kind !== 'readonly');

  return (
    <div
      className={`db-grid ${p.touch ? 'is-touch' : ''}`}
      ref={box}
      data-no-longpress=""
      onPointerDown={onPointerDown}
      onPointerMove={endPress}
      onPointerUp={endPress}
      onPointerCancel={endPress}
      hidden={p.hidden}
      tabIndex={0}
      role="grid"
      aria-label={p.label}
      aria-rowcount={total}
      aria-multiselectable
      onScroll={(e) => (setTop(e.currentTarget.scrollTop), endPress())}
      onKeyDown={onKey}
      onCopy={onCopy}
      onPaste={onPaste}
      onContextMenu={(e) => {
        // the menu key on the grid: the current cell's menu
        if (e.target !== box.current || !at) return;
        e.preventDefault();
        const el = box.current?.querySelector('.db-grid-td.is-cur')?.getBoundingClientRect();
        setMenu({ x: el ? el.left + 8 : 80, y: el ? el.bottom : 80, kind: 'cell' });
      }}
    >
      <div className="db-grid-inner" style={{ width: tableW }}>
        <div className="db-grid-head" role="row">
          <div className="db-grid-rn" role="columnheader" aria-label="Row">
            {hiddenNow.length > 0 && (
              <button type="button" className="db-hidden-btn" title="Hidden columns" aria-label={`${plural(hiddenNow.length, 'hidden column')}: show`} onClick={(e) => setMenu({ x: e.clientX, y: e.clientY, kind: 'hidden' })}>
                {hiddenNow.length}
              </button>
            )}
          </div>
          {vis.map((i, k) => {
            const c = p.columns[i];
            const s = sortOf(c.name);
            const w = widthAt(i);
            return (
              <div
                key={c.name + i}
                ref={(el) => {
                  if (el) heads.current.set(i, el);
                  else heads.current.delete(i);
                }}
                className={`db-grid-th ${pinClass(k)} ${p.filters?.has(c.name) ? 'is-filtered' : ''}`}
                role="columnheader"
                style={pinStyle(k, w)}
                aria-sort={s ? (s.desc ? 'descending' : 'ascending') : undefined}
                onContextMenu={(e) => headMenu(e, i)}
              >
                <button type="button" className="db-grid-th-btn" onClick={() => p.onSort?.(c.name)} disabled={!p.onSort} title={c.type}>
                  <span className="db-grid-th-name">
                    {pinned.has(c.name) && <span className="db-pin-mark" aria-hidden="true" />}
                    {c.name}
                    {s && <span className="db-sort-mark">{s.desc ? '↓' : '↑'}</span>}
                  </span>
                  {c.sub && <span className="db-grid-th-sub">{c.sub}</span>}
                </button>
                <button
                  type="button"
                  className="db-grid-th-menu"
                  aria-label={`Menu of ${c.name}`}
                  aria-haspopup="menu"
                  tabIndex={-1}
                  onClick={(e) => {
                    const r = e.currentTarget.getBoundingClientRect();
                    setMenu({ x: r.left, y: r.bottom + 2, kind: 'head', col: i });
                  }}
                />
                <div className="db-grid-rz" role="separator" aria-orientation="vertical" aria-label={`Width of ${c.name}`} title="Drag: width · double-click: fit" onPointerDown={(e) => startResize(e, i)} onDoubleClick={() => fitWidth(i)} />
              </div>
            );
          })}
        </div>
        <div style={{ height: total * ROW, position: 'relative' }}>
          {Array.from({ length: Math.max(0, to - from) }, (_, n) => {
            const r = from + n;
            const isAdded = r < added.length;
            const row = r - added.length;
            const del = !isAdded && p.deleted?.has(row);
            const edits = isAdded ? undefined : p.edits?.get(row);
            const sel = !isAdded && p.selected === row;
            const rowPicked = rowSet.has(r);
            const num = (p.first ?? 1) + row;
            return (
              <div
                key={r}
                role="row"
                aria-selected={rowPicked || undefined}
                className={`db-grid-row ${isAdded ? 'is-new' : ''} ${del ? 'is-del' : ''} ${sel ? 'is-sel' : ''} ${rowPicked ? 'is-picked' : ''}`}
                style={{ top: r * ROW }}
              >
                <div className="db-grid-rn" role="rowheader">
                  <button
                    type="button"
                    className="db-rn-btn"
                    aria-label={isAdded ? `New row ${r + 1}` : `Row ${num}`}
                    aria-pressed={rowPicked}
                    title={isAdded ? 'A new row' : 'Pick the row (Ctrl, Shift: more) · double-click: open it'}
                    tabIndex={-1}
                    data-r={r}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={(e) => pickRow(e, r)}
                    onDoubleClick={() => !isAdded && p.onOpenRow?.(row)}
                    onContextMenu={(e) => {
                      if (!rowSet.has(r)) pickRow(e, r);
                      e.preventDefault();
                      setMenu({ x: e.clientX, y: e.clientY, kind: 'cell' });
                    }}
                  >
                    {isAdded ? '+' : num}
                  </button>
                </div>
                {vis.map((i, k) => {
                  const c = p.columns[i];
                  const w = widthAt(i);
                  const v = valueAt(r, i);
                  const isEdited = !!edits && c.name in edits;
                  const isCur = at?.r === r && at?.c === k;
                  const inSel = rowPicked || inRect(r, k);
                  const label = `${c.name}, row ${r + 1}`;
                  if (editing && editing.r === r && editing.c === k && c.spec) {
                    return (
                      <div key={i} className={`db-grid-td is-editing ${pinClass(k)}`} role="gridcell" style={pinStyle(k, w)}>
                        <CellEditor spec={c.spec} initial={v} typed={editing.typed} fk={c.fkSource} label={label} onDone={done} />
                      </div>
                    );
                  }
                  const unset = isAdded && !(c.name in added[r]);
                  const bad = c.spec && (isEdited || (isAdded && !unset)) ? checkValue(c.spec, v) : isAdded && unset && c.spec && !c.spec.nullable && !c.spec.auto && !c.spec.hasDefault ? 'needs a value (NOT NULL)' : null;
                  const common = {
                    role: 'gridcell',
                    'data-r': r,
                    'data-k': k,
                    'aria-selected': inSel || undefined,
                    onMouseDown: (e: RMouseEvent) => cellDown(e, r, k),
                    onMouseEnter: () => {
                      if (drag.current) setCur({ r, c: k });
                    },
                    onContextMenu: (e: RMouseEvent) => cellMenu(e, r, k),
                  } as const;
                  const state = `${isEdited ? 'is-edited' : ''} ${isCur ? 'is-cur' : ''} ${inSel ? 'is-in' : ''} ${pinClass(k)}`;
                  if (c.spec?.kind === 'bool' && v !== null && v !== undefined && !unset) {
                    const b = boolOf(v);
                    return (
                      <div key={i} {...common} className={`db-grid-td k-bool ${state}`} style={pinStyle(k, w)}>
                        <button
                          type="button"
                          className={`db-bool ${b ? 'is-on' : ''}`}
                          role="checkbox"
                          aria-checked={!!b}
                          aria-label={label}
                          tabIndex={-1}
                          disabled={!canEditCell(r, k)}
                          onClick={(e) => (e.stopPropagation(), startEdit(r, k, ' '))}
                        />
                      </div>
                    );
                  }
                  const { kind, content } = cellBody(v, c, { unset, isNew: isAdded, label, onFk: p.onFk ? () => p.onFk?.(c.name, v as Cell) : undefined });
                  const text = cellText(v);
                  return (
                    <div
                      key={i}
                      {...common}
                      className={`db-grid-td k-${kind} ${state} ${bad ? 'is-bad' : ''} ${c.spec?.kind === 'bool' ? 'k-bool' : ''}`}
                      style={pinStyle(k, w)}
                      title={bad ?? (text.length > 40 ? text.slice(0, 2000) : undefined)}
                      aria-invalid={bad ? true : undefined}
                      onDoubleClick={() => startEdit(r, k)}
                    >
                      {content}
                    </div>
                  );
                })}
              </div>
            );
          })}
        </div>
      </div>
      {total === 0 && <div className="db-empty db-grid-empty">No rows</div>}
      {menu && (
        <ContextMenu
          x={menu.x}
          y={menu.y}
          label={menu.kind === 'head' ? `Column ${names[menu.col ?? 0]}` : menu.kind === 'hidden' ? 'Hidden columns' : 'Cell actions'}
          items={menu.kind === 'head' ? headItems(menu.col ?? 0) : menu.kind === 'hidden' ? hiddenItems() : cellItems()}
          onClose={() => setMenu(null)}
        />
      )}
      {pop && p.filters && (
        <GridPopover anchor={popAnchor} label={pop.kind === 'filter' ? `Filter ${names[pop.col]}` : `Distinct values of ${names[pop.col]}`} width={pop.kind === 'distinct' ? 280 : 300} onClose={() => setPop(null)}>
          {pop.kind === 'filter' ? (
            <ColumnFilter name={names[pop.col]} spec={p.columns[pop.col].spec} onAdd={(f) => (p.filters?.add(f), setPop(null))} onCancel={() => setPop(null)} />
          ) : (
            p.filters.distinct?.(names[pop.col], () => setPop(null))
          )}
        </GridPopover>
      )}
      {copyDlg && <AdvancedCopy source={copyDlg} onClose={() => (setCopyDlg(null), box.current?.focus())} />}
      {pasteDlg && at && (
        <AdvancedPaste
          text={pasteDlg.text}
          columns={editableCols.map((i) => p.columns[i])}
          canOverwrite
          startColumn={Math.max(0, editableCols.indexOf(vis[rect?.c0 ?? at.c]))}
          onClose={() => (setPasteDlg(null), box.current?.focus())}
          onPaste={({ mode, rows }) => {
            if (mode === 'new') return p.onAddRows?.(rows);
            const start = rect?.r0 ?? picked[0] ?? at.r;
            const cells: { r: number; k: number; value: unknown }[] = [];
            const extra: Record<string, unknown>[] = [];
            rows.forEach((rec, j) => {
              const r = start + j;
              if (r >= total) return void extra.push(rec);
              for (const [name, value] of Object.entries(rec)) {
                const k = vis.findIndex((i) => names[i] === name);
                if (k >= 0) cells.push({ r, k, value });
              }
            });
            put(cells, extra);
          }}
        />
      )}
    </div>
  );
}
