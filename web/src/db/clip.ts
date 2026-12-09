// Copy and paste in the grid (mockup db-table-editor, section 10): Ctrl C copies tab-separated
// text; Advanced copy writes the cells as CSV, SQL, JSON, Markdown, HTML or an IN list; Advanced
// paste reads the clipboard's rows (tab, comma, semicolon or pipe separated) and checks each value
// against its column before it goes in.

import { boolOf, parseInput, sendValue, type ColumnSpec } from './cellType';
import { cellText, numText } from './DataGrid';

export type CopyFormat = 'tsv' | 'csv' | 'insert' | 'update' | 'json' | 'markdown' | 'html' | 'in';

export interface CopyOptions {
  format: CopyFormat;
  /** column names first (tsv, csv, markdown, html) */
  header: boolean;
  /** a first column with the row's number (tsv, csv, markdown, html) */
  rowNumbers: boolean;
  /** schema.table in SQL */
  qualified: boolean;
  /** one INSERT with many VALUES rows */
  oneInsert: boolean;
  /** how NULL is written in tsv/csv/markdown/html */
  nullText: 'NULL' | '' | '\\N';
  /** values as the grid shows them (numbers grouped) instead of as the database gives them */
  shown: boolean;
}

export const DEFAULT_COPY: CopyOptions = {
  format: 'tsv',
  header: true,
  rowNumbers: false,
  qualified: true,
  oneInsert: false,
  nullText: 'NULL',
  shown: false,
};

export interface CopySource {
  driver: string;
  /** '' when none */
  schema: string;
  /** '' for a query result: SQL then names it `result` */
  table: string;
  columns: { name: string; spec?: ColumnSpec }[];
  /** values in column order (null for NULL) */
  rows: unknown[][];
  /** each row's number as shown */
  numbers?: number[];
  /** each row's primary key values, for UPDATE … WHERE */
  keys?: Record<string, unknown>[];
}

type Col = CopySource['columns'][number];

const isNull = (v: unknown) => v === null || v === undefined;
const isNumKind = (spec?: ColumnSpec) => spec?.kind === 'int' || spec?.kind === 'decimal' || spec?.kind === 'float';
const isKeyName = (name: string) => /^id$|_id$/i.test(name);
const PLAIN_NUM = /^-?\d+(\.\d+)?([eE][-+]?\d+)?$/;

// ---- SQL ----

const isMy = (driver: string) => driver === 'mysql' || driver === 'mariadb';

/** A name quoted as the driver quotes it. */
export function quoteIdent(driver: string, name: string): string {
  return isMy(driver) ? `\`${name.replace(/`/g, '``')}\`` : `"${name.replace(/"/g, '""')}"`;
}

function quoteStr(driver: string, s: string): string {
  const t = isMy(driver) ? s.replace(/\\/g, '\\\\') : s;
  return `'${t.replace(/'/g, "''")}'`;
}

/** A value as an SQL literal for its column. */
export function sqlLiteral(driver: string, spec: ColumnSpec | undefined, v: unknown): string {
  if (isNull(v)) return 'NULL';
  if (typeof v === 'object') {
    const o = v as Record<string, unknown>;
    if (typeof o.$bin === 'string') {
      const cut = typeof o.len === 'number' && o.len > o.$bin.length / 2;
      if (cut) return quoteStr(driver, cellText(v));
      return driver === 'postgres' ? `'\\x${o.$bin}'` : `X'${o.$bin}'`;
    }
    if (typeof o.$cut === 'string') return quoteStr(driver, o.$cut);
  }
  const sv = sendValue(spec, v);
  if (isNull(sv)) return 'NULL';
  if (typeof sv === 'boolean' || spec?.kind === 'bool') {
    const b = boolOf(sv);
    if (b !== null) return driver === 'postgres' ? (b ? 'TRUE' : 'FALSE') : b ? '1' : '0';
  }
  if (typeof sv === 'bigint') return sv.toString();
  if (typeof sv === 'number' && Number.isFinite(sv)) return String(sv);
  if (typeof sv === 'string' && isNumKind(spec) && PLAIN_NUM.test(sv)) return sv;
  if (typeof sv === 'object') return quoteStr(driver, JSON.stringify(sv));
  return quoteStr(driver, String(sv));
}

function tableName(src: CopySource, qualified: boolean): string {
  if (!src.table) return 'result';
  const t = quoteIdent(src.driver, src.table);
  return qualified && src.schema ? `${quoteIdent(src.driver, src.schema)}.${t}` : t;
}

function insertSQL(src: CopySource, o: CopyOptions): string {
  if (!src.rows.length) return '';
  const head = `INSERT INTO ${tableName(src, o.qualified)} (${src.columns.map((c) => quoteIdent(src.driver, c.name)).join(', ')}) VALUES`;
  const tuple = (row: unknown[]) => `(${src.columns.map((c, i) => sqlLiteral(src.driver, c.spec, row[i])).join(', ')})`;
  if (o.oneInsert) return `${head}\n${src.rows.map((r) => `  ${tuple(r)}`).join(',\n')};`;
  return src.rows.map((r) => `${head} ${tuple(r)};`).join('\n');
}

function updateSQL(src: CopySource, o: CopyOptions): string {
  const keys = src.keys;
  if (!keys?.length || keys.length < src.rows.length || keys.some((k) => !k || !Object.keys(k).length)) return '-- no primary key: UPDATE needs one';
  const t = tableName(src, o.qualified);
  const specOf = (name: string) => src.columns.find((c) => c.name === name)?.spec;
  const out: string[] = [];
  src.rows.forEach((row, r) => {
    const key = keys[r];
    const set = src.columns
      .map((c, i) => ({ c, i }))
      .filter(({ c }) => !(c.name in key))
      .map(({ c, i }) => `${quoteIdent(src.driver, c.name)} = ${sqlLiteral(src.driver, c.spec, row[i])}`);
    if (!set.length) return;
    const where = Object.entries(key).map(([k, v]) => `${quoteIdent(src.driver, k)} ${isNull(v) ? 'IS NULL' : `= ${sqlLiteral(src.driver, specOf(k), v)}`}`);
    out.push(`UPDATE ${t} SET ${set.join(', ')} WHERE ${where.join(' AND ')};`);
  });
  return out.length ? out.join('\n') : '-- only key columns are selected: nothing to set';
}

function inList(src: CopySource): string {
  const list = (c: Col, i: number) => {
    const seen = new Set<string>();
    for (const row of src.rows) seen.add(sqlLiteral(src.driver, c.spec, row[i]));
    return `(${[...seen].join(', ')})`;
  };
  if (src.columns.length === 1) return list(src.columns[0], 0);
  return src.columns.map((c, i) => `${quoteIdent(src.driver, c.name)} IN ${list(c, i)}`).join('\n');
}

// ---- JSON ----

function jsonValue(spec: ColumnSpec | undefined, v: unknown): unknown {
  if (isNull(v)) return null;
  if (typeof v === 'object') {
    const o = v as Record<string, unknown>;
    if (typeof o.$bin === 'string' || typeof o.$cut === 'string') return cellText(v);
    return v;
  }
  if (spec?.kind === 'bool' || typeof v === 'boolean') {
    const b = boolOf(v);
    if (b !== null) return b;
  }
  if (spec?.kind === 'json' && typeof v === 'string') {
    try {
      return JSON.parse(v);
    } catch {
      return v;
    }
  }
  if (typeof v === 'number') return Number.isFinite(v) ? v : String(v);
  if (typeof v === 'bigint') return Number.isSafeInteger(Number(v)) ? Number(v) : v.toString();
  if ((spec?.kind === 'int' || spec?.kind === 'float') && typeof v === 'string' && PLAIN_NUM.test(v.trim())) {
    const n = Number(v);
    if (spec.kind === 'int' ? Number.isSafeInteger(n) : Number.isFinite(n) && Math.abs(n) <= Number.MAX_SAFE_INTEGER) return n;
  }
  return String(v);
}

// ---- text tables ----

/** A value as text: the null word, the grid's grouped number, or the plain text. */
function textOf(c: Col, v: unknown, o: CopyOptions): string {
  if (isNull(v)) return o.nullText;
  if (o.shown && (isNumKind(c.spec) || (!c.spec && typeof v === 'number')) && !isKeyName(c.name)) return numText(v);
  return cellText(v);
}

/** Excel's quoting: in quotes, with quotes doubled, when the value holds a separator, a quote or a line break. */
function quoteField(s: string, sep: string): string {
  return s.includes(sep) || /["\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** The header and the rows as text cells, with the row numbers when asked. */
function textTable(src: CopySource, o: CopyOptions): { head: string[]; body: string[][] } {
  const head = src.columns.map((c) => c.name);
  const body = src.rows.map((row) => src.columns.map((c, i) => textOf(c, row[i], o)));
  if (o.rowNumbers) {
    head.unshift('#');
    body.forEach((r, i) => r.unshift(String(src.numbers?.[i] ?? i + 1)));
  }
  return { head, body };
}

function separated(src: CopySource, o: CopyOptions, sep: string): string {
  const { head, body } = textTable(src, o);
  const lines = (o.header ? [head, ...body] : body).map((r) => r.map((s) => quoteField(s, sep)).join(sep));
  return lines.join('\n');
}

function markdown(src: CopySource, o: CopyOptions): string {
  const esc = (s: string) => s.replace(/\|/g, '\\|').replace(/\r\n|\r|\n/g, '<br>');
  const { head, body } = textTable(src, o);
  const line = (r: string[]) => `| ${r.map(esc).join(' | ')} |`;
  // a pipe table needs a head row: an empty one when the names are left out
  const top = o.header ? head : head.map(() => '');
  return [line(top), `| ${head.map(() => '---').join(' | ')} |`, ...body.map(line)].join('\n');
}

const escHTML = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function html(src: CopySource, o: CopyOptions): string {
  const { head, body } = textTable(src, o);
  const row = (r: string[], tag: string) => `<tr>${r.map((s) => `<${tag}>${escHTML(s)}</${tag}>`).join('')}</tr>`;
  const out = ['<table>'];
  if (o.header) out.push('<thead>', row(head, 'th'), '</thead>');
  out.push('<tbody>', ...body.map((r) => row(r, 'td')), '</tbody>', '</table>');
  return out.join('\n');
}

/** The cells as text in the chosen format. */
export function formatCopy(src: CopySource, o: CopyOptions): string {
  switch (o.format) {
    case 'tsv':
      return separated(src, o, '\t');
    case 'csv':
      return separated(src, o, ',');
    case 'insert':
      return insertSQL(src, o);
    case 'update':
      return updateSQL(src, o);
    case 'json': {
      const list = src.rows.map((row) => Object.fromEntries(src.columns.map((c, i) => [c.name, jsonValue(c.spec, row[i])])));
      return JSON.stringify(list, null, 2);
    }
    case 'markdown':
      return markdown(src, o);
    case 'html':
      return html(src, o);
    case 'in':
      return inList(src);
  }
}

/** Ctrl C: tab-separated, NULL as an empty cell, Excel quoting. */
export function quickCopy(columns: string[], rows: unknown[][], header = false): string {
  const line = (r: unknown[]) => r.map((v) => quoteField(isNull(v) ? '' : cellText(v), '\t')).join('\t');
  return (header ? [columns, ...rows] : rows).map(line).join('\n');
}

// ---- paste ----

export type Sep = 'auto' | '\t' | ',' | ';' | '|';

/** Rows of fields, quoted fields as Excel and CSV write them. */
function splitRows(text: string, sep: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let i = 0;
  let quoted = false;
  let fieldStart = true;
  const n = text.length;
  while (i < n) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 2;
          continue;
        }
        quoted = false;
        i++;
        continue;
      }
      field += ch;
      i++;
      continue;
    }
    if (ch === '"' && fieldStart) {
      quoted = true;
      fieldStart = false;
      i++;
      continue;
    }
    if (ch === sep) {
      row.push(field);
      field = '';
      fieldStart = true;
      i++;
      continue;
    }
    if (ch === '\r' || ch === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
      fieldStart = true;
      i += ch === '\r' && text[i + 1] === '\n' ? 2 : 1;
      continue;
    }
    field += ch;
    fieldStart = false;
    i++;
  }
  row.push(field);
  rows.push(row);
  return rows;
}

/** The separator that splits the first lines into the same number of fields (more than one). */
function guessSep(text: string): string {
  const firstLine = text.split(/\r\n|\r|\n/, 1)[0];
  if (firstLine.includes('\t')) return '\t';
  const sample = text.slice(0, 4000);
  let best = '\t';
  let bestScore = 0;
  let bestWidth = 0;
  for (const sep of [',', ';', '|']) {
    const rows = splitRows(sample, sep).slice(0, 10);
    const width = rows[0].length;
    if (width < 2) continue;
    // the last sampled row may be cut short
    const looked = rows.length > 1 && sample.length < text.length ? rows.slice(0, -1) : rows;
    const score = looked.filter((r) => r.length === width).length / looked.length;
    if (score > bestScore || (score === bestScore && width > bestWidth)) {
      best = sep;
      bestScore = score;
      bestWidth = width;
    }
  }
  return best;
}

/** The clipboard's text as rows of fields, and the separator it was split by. */
export function parseClip(text: string, sep: Sep = 'auto'): { rows: string[][]; sep: string } {
  const t = text.replace(/\r?\n$|\r$/, '');
  const used = sep === 'auto' ? guessSep(t) : sep;
  if (t === '') return { rows: [], sep: used };
  return { rows: splitRows(t, used), sep: used };
}

/** whether a first row names the columns (most of its cells equal a column name, case-insensitive) */
export function headerMatch(first: string[], columns: string[]): boolean {
  if (!first.length) return false;
  const names = new Set(columns.map((c) => c.toLowerCase()));
  const hits = first.filter((f) => names.has(f.trim().toLowerCase())).length;
  return hits > 0 && hits * 2 > first.length;
}

export type PasteCell = { unset: true } | { value: unknown; error?: string };

/** What a pasted text puts in a cell: a value (kept as text with an error when it does not fit) or nothing (the column's default). */
export function pasteValue(spec: ColumnSpec | undefined, text: string, o: { nullWord: boolean; emptyDefault: boolean }): PasteCell {
  if (o.nullWord && text.trim().toUpperCase() === 'NULL') {
    return spec && !spec.nullable ? { value: null, error: 'needs a value (NOT NULL)' } : { value: null };
  }
  if (text === '' && o.emptyDefault) return { unset: true };
  if (!spec) return { value: text };
  if (text === '') {
    if (spec.nullable) return { value: null };
    if (spec.kind === 'bool') return { value: false };
    return spec.kind === 'text' ? { value: '' } : { value: '', error: 'needs a value (NOT NULL)' };
  }
  const r = parseInput(spec, text);
  return r.ok ? { value: r.value } : { value: text, error: r.error };
}

/** writes text to the clipboard; falls back to a hidden textarea + execCommand('copy') when navigator.clipboard is missing (plain http) */
export async function copyText(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* refused: try the old way */
  }
  if (typeof document === 'undefined') return false;
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.setAttribute('readonly', '');
  ta.style.position = 'fixed';
  ta.style.top = '-1000px';
  ta.style.opacity = '0';
  const prev = document.activeElement as HTMLElement | null;
  document.body.appendChild(ta);
  ta.select();
  let ok = false;
  try {
    ok = document.execCommand('copy');
  } catch {
    ok = false;
  }
  ta.remove();
  prev?.focus?.();
  return ok;
}
