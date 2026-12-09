// What a column holds and what a cell of it accepts (mockup db-table-editor, sections 2 and 6): an
// integer only digits within its type's range, a decimal its precision and scale, a date a real
// date, a varchar its length, JSON valid JSON, an enum (or a CHECK's list) one of its values. The
// grid and the row's form edit by it; a value that does not pass stays red and keeps Save back.

import type { Column, Driver } from './types';

export type EditorKind =
  | 'int'
  | 'decimal'
  | 'float'
  | 'bool'
  | 'enum'
  | 'set'
  | 'date'
  | 'datetime'
  | 'time'
  | 'year'
  | 'json'
  | 'uuid'
  | 'inet'
  | 'text'
  | 'readonly';

export interface ColumnSpec {
  kind: EditorKind;
  /** the type as the database names it */
  type: string;
  nullable: boolean;
  min?: bigint;
  max?: bigint;
  /** decimal(precision, scale) */
  precision?: number;
  scale?: number;
  /** varchar(n), char(n) */
  maxLen?: number;
  values?: string[];
  /** where the values come from: "check" for a CHECK (… IN (…)) */
  valuesFrom?: string;
  /** a timestamp with its time zone */
  tz?: boolean;
  /** the digits after the seconds a time keeps (timestamp(0): none) */
  fraction?: number;
  /** auto_increment, serial, identity: a new row leaves it to the database */
  auto?: boolean;
  /** the column has a default: a new row may leave it */
  hasDefault?: boolean;
  /** text that may run long (text, mediumtext): edited in a bigger box */
  long?: boolean;
  /** a boolean the database keeps as a number (MySQL tinyint(1), bit(1)) */
  numBool?: boolean;
  /** why a read-only column cannot be edited in the grid */
  reason?: string;
}

export type Parsed = { ok: true; value: unknown } | { ok: false; error: string };

const INT_RANGE: Record<string, [bigint, bigint, bigint]> = {
  // signed min, signed max, unsigned max
  tinyint: [-128n, 127n, 255n],
  smallint: [-32768n, 32767n, 65535n],
  mediumint: [-8388608n, 8388607n, 16777215n],
  int: [-2147483648n, 2147483647n, 4294967295n],
  bigint: [-9223372036854775808n, 9223372036854775807n, 18446744073709551615n],
};

const INT_NAMES: [RegExp, string][] = [
  [/^tinyint\b/, 'tinyint'],
  [/^(smallint|int2|smallserial|serial2)\b/, 'smallint'],
  [/^mediumint\b/, 'mediumint'],
  [/^(bigint|int8|bigserial|serial8)\b/, 'bigint'],
  [/^(int|integer|int4|serial|serial4)\b/, 'int'],
];

/** How a column edits: from its type, its nullability and its default. */
export function specOf(col: Column | undefined, resultType: string, driver?: Driver): ColumnSpec {
  const type = (col?.type ?? resultType ?? '').trim();
  const t = type.toLowerCase();
  const base: ColumnSpec = { kind: 'text', type, nullable: col ? col.nullable : true };
  const extra = (col?.extra ?? '').toLowerCase();
  const def = col?.default ?? null;
  base.auto = /auto_increment|identity/.test(extra) || /serial/.test(t) || /^nextval\(/i.test(def ?? '');
  base.hasDefault = def !== null && def !== undefined && !base.auto;
  if (/generated/.test(extra)) return { ...base, kind: 'readonly', reason: 'a generated column' };

  // an array (integer[], text[]): its text, as PostgreSQL writes it
  if (/\[\]$/.test(t) || /^_/.test(t)) return base;
  if (col?.values?.length) {
    if (/^set\s*\(/.test(t)) return { ...base, kind: 'set', values: col.values };
    return { ...base, kind: 'enum', values: col.values, valuesFrom: col.valuesFrom };
  }
  if (/^(bool|boolean)\b/.test(t) || /^tinyint\(1\)/.test(t) || /^bit(\(1\))?$/.test(t)) {
    return { ...base, kind: 'bool', numBool: /^(tinyint|bit)/.test(t) || driver === 'mysql' || driver === 'mariadb' };
  }
  for (const [re, name] of INT_NAMES) {
    if (re.test(t)) {
      const [lo, hi, uhi] = INT_RANGE[name];
      const unsigned = /unsigned/.test(t);
      return { ...base, kind: 'int', min: unsigned ? 0n : lo, max: unsigned ? uhi : hi };
    }
  }
  let m = /^(decimal|numeric|dec|fixed)\s*(?:\(\s*(\d+)\s*(?:,\s*(\d+)\s*)?\))?/.exec(t);
  if (m) {
    const spec: ColumnSpec = { ...base, kind: 'decimal' };
    if (m[2]) {
      spec.precision = Number(m[2]);
      spec.scale = m[3] ? Number(m[3]) : 0;
    }
    if (/unsigned/.test(t)) spec.min = 0n;
    return spec;
  }
  if (/^(float|double|real|float4|float8)\b/.test(t)) return { ...base, kind: 'float', min: /unsigned/.test(t) ? 0n : undefined };
  if (/^year\b/.test(t)) return { ...base, kind: 'year' };
  if (/^date$/.test(t)) return { ...base, kind: 'date' };
  m = /^(datetime|timestamp|timestamptz)\s*(?:\((\d)\))?(.*)$/.exec(t);
  if (m) {
    const tz = m[1] === 'timestamptz' || /with time zone/.test(m[3]);
    return { ...base, kind: 'datetime', tz, fraction: m[2] !== undefined ? Number(m[2]) : driver === 'postgres' ? 6 : 0 };
  }
  m = /^(time|timetz)\s*(?:\((\d)\))?(.*)$/.exec(t);
  if (m && !/^timestamp/.test(t)) {
    return { ...base, kind: 'time', tz: m[1] === 'timetz' || /with time zone/.test(m[3]), fraction: m[2] !== undefined ? Number(m[2]) : driver === 'postgres' ? 6 : 0 };
  }
  if (/^jsonb?\b/.test(t)) return { ...base, kind: 'json' };
  if (/^uuid\b/.test(t)) return { ...base, kind: 'uuid' };
  if (/^(inet|cidr)\b/.test(t)) return { ...base, kind: 'inet' };
  if (/^(bytea|(tiny|medium|long)?blob|(var)?binary)\b/.test(t)) return { ...base, kind: 'readonly', reason: 'binary data: change it with SQL' };
  m = /^(?:(?:var)?char|character(?: varying)?|nvarchar|nchar|varchar2)\s*\(\s*(\d+)\s*\)/.exec(t);
  if (m) return { ...base, kind: 'text', maxLen: Number(m[1]) };
  if (/^(char|character)$/.test(t)) return { ...base, kind: 'text', maxLen: 1 };
  if (/^((tiny|medium|long)?text|citext|clob|xml)\b/.test(t)) return { ...base, kind: 'text', long: !/^tinytext/.test(t), maxLen: /^tinytext/.test(t) ? 255 : undefined };
  return base;
}

/** A cell's value as its editor starts with it. */
export function editText(v: unknown): string {
  if (v === null || v === undefined) return '';
  if (typeof v === 'object') {
    const o = v as Record<string, unknown>;
    if (typeof o.$cut === 'string') return o.$cut;
    return JSON.stringify(v);
  }
  return String(v);
}

/** Whether a stored boolean cell reads as true (MySQL keeps 0/1). */
export function boolOf(v: unknown): boolean | null {
  if (v === null || v === undefined) return null;
  if (typeof v === 'boolean') return v;
  if (typeof v === 'number') return v !== 0;
  // MySQL's bit(1) comes as one byte
  if (typeof v === 'string' && v.length === 1 && v.charCodeAt(0) < 2) return v.charCodeAt(0) === 1;
  const s = String(v).trim().toLowerCase();
  if (['1', 't', 'true', 'yes', 'y', 'on'].includes(s)) return true;
  if (['0', 'f', 'false', 'no', 'n', 'off', ''].includes(s)) return false;
  return null;
}

const ok = (value: unknown): Parsed => ({ ok: true, value });
const bad = (error: string): Parsed => ({ ok: false, error });

const pad = (n: number, w = 2) => String(n).padStart(w, '0');

function realDate(y: number, mo: number, d: number): boolean {
  if (mo < 1 || mo > 12 || d < 1 || y < 1 || y > 9999) return false;
  const days = new Date(Date.UTC(2000, mo, 0)).getUTCDate();
  const leap = (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
  return d <= (mo === 2 ? (leap ? 29 : 28) : days);
}

/** A date as typed: 2026-12-07, 2026/12/7, 7/12/2026, 7-12-2026, today, now. YYYY-MM-DD or null. */
export function parseDate(s: string, now = new Date()): string | null {
  const t = s.trim().toLowerCase();
  if (t === 'today' || t === 'now') return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  let m = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/.exec(t);
  let y: number, mo: number, d: number;
  if (m) [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  else if ((m = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$/.exec(t))) [d, mo, y] = [Number(m[1]), Number(m[2]), Number(m[3])];
  else return null;
  return realDate(y, mo, d) ? `${y.toString().padStart(4, '0')}-${pad(mo)}-${pad(d)}` : null;
}

/** A time of day: 14:05, 14:05:32, 14:05:32.125, with a zone for timetz. */
function parseTime(s: string, fraction: number, tz: boolean): { text: string } | { error: string } {
  const m = /^(\d{1,2}):(\d{2})(?::(\d{2})(?:\.(\d{1,6}))?)?\s*(z|[+-]\d{2}(?::?\d{2})?)?$/i.exec(s.trim());
  if (!m) return { error: 'a time as HH:MM or HH:MM:SS' };
  const [h, mi, se] = [Number(m[1]), Number(m[2]), Number(m[3] ?? 0)];
  if (h > 23 || mi > 59 || se > 59) return { error: 'no such time of day' };
  let text = `${pad(h)}:${pad(mi)}:${pad(se)}`;
  if (m[4]) {
    if (m[4].length > fraction) return { error: fraction ? `at most ${fraction} digits after the seconds` : 'no fractions of a second in this column' };
    text += `.${m[4]}`;
  }
  if (m[5]) {
    if (!tz) return { error: 'this column keeps no time zone' };
    text += m[5].toUpperCase() === 'Z' ? '+00' : m[5];
  }
  return { text };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const IPV4 = /^((25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;

function isIPv6(s: string): boolean {
  if (!/^[0-9a-f:.]+$/i.test(s) || !s.includes(':')) return false;
  try {
    new URL(`http://[${s}]/`);
    return true;
  } catch {
    return false;
  }
}

/** The number of characters as the database counts them (not UTF-16 units). */
export const charCount = (s: string) => [...s].length;

/**
 * What a typed text means for a column: the value to keep (a string as the database takes it, a
 * boolean, null) or why it does not fit. An empty text is the empty string for text columns and
 * NULL (when allowed) for the others.
 */
export function parseInput(spec: ColumnSpec, raw: string): Parsed {
  const s = spec.kind === 'text' || spec.kind === 'json' ? raw : raw.trim();
  if (spec.kind === 'readonly') return bad(`cannot be edited here: ${spec.reason ?? 'read-only'}`);
  if (s === '' && spec.kind !== 'text') {
    if (spec.nullable) return ok(null);
    return bad('needs a value (NOT NULL)');
  }
  switch (spec.kind) {
    case 'int': {
      if (!/^[-+]?\d+$/.test(s)) return bad(`not a whole number: ${spec.type} takes digits only, as 1204`);
      const n = BigInt(s);
      if (spec.min !== undefined && n < spec.min) return bad(spec.min === 0n ? 'no negative numbers (unsigned)' : `below ${spec.min} (${spec.type})`);
      if (spec.max !== undefined && n > spec.max) return bad(`above ${spec.max} (${spec.type})`);
      return ok(n.toString());
    }
    case 'decimal': {
      const m = /^([-+]?)(\d*)(?:\.(\d*))?$/.exec(s);
      if (!m || (m[2] === '' && !m[3])) return bad('not a number: digits and one point, as 249000.50');
      const int = m[2].replace(/^0+(?=\d)/, '') || '0';
      const frac = m[3] ?? '';
      if (spec.scale !== undefined && frac.length > spec.scale) return bad(spec.scale ? `at most ${spec.scale} digit${spec.scale === 1 ? '' : 's'} after the point` : 'no decimals in this column');
      if (spec.precision !== undefined && int !== '0' && int.length > spec.precision - (spec.scale ?? 0)) return bad(`at most ${spec.precision - (spec.scale ?? 0)} digits before the point`);
      if (spec.min === 0n && m[1] === '-' && /[1-9]/.test(int + frac)) return bad('no negative numbers (unsigned)');
      return ok(`${m[1] === '-' ? '-' : ''}${int}${frac ? `.${frac}` : ''}`);
    }
    case 'float': {
      if (!/^[-+]?(\d+\.?\d*|\.\d+)(e[-+]?\d+)?$/i.test(s) || !Number.isFinite(Number(s))) return bad('not a number, as 3.14 or 1e6');
      if (spec.min === 0n && Number(s) < 0) return bad('no negative numbers (unsigned)');
      return ok(s);
    }
    case 'bool': {
      const b = boolOf(s);
      if (b === null) return bad('true or false');
      return ok(b);
    }
    case 'enum': {
      const v = spec.values?.find((x) => x === s) ?? spec.values?.find((x) => x.toLowerCase() === s.toLowerCase());
      if (v === undefined) return bad(`not one of ${listOf(spec.values)}`);
      return ok(v);
    }
    case 'set': {
      const parts = s.split(',').map((x) => x.trim()).filter(Boolean);
      const outside = parts.filter((p) => !spec.values?.includes(p));
      if (outside.length) return bad(`${outside.join(', ')}: not one of ${listOf(spec.values)}`);
      return ok(parts.join(','));
    }
    case 'year': {
      if (!/^\d{4}$/.test(s) || ((Number(s) < 1901 || Number(s) > 2155) && s !== '0000')) return bad('a year from 1901 to 2155');
      return ok(s);
    }
    case 'date': {
      const d = parseDate(s);
      return d ? ok(d) : bad('not a date: as 2026-12-07 (a real day of the month)');
    }
    case 'datetime': {
      const low = s.toLowerCase();
      if (low === 'now') return ok(nowText(spec));
      const m = /^(\S+)(?:\s+(.+))?$/.exec(s.replace(/^(\d{4}-\d{1,2}-\d{1,2})t/i, '$1 '));
      const d = m && parseDate(m[1]);
      if (!m || !d) return bad('not a date and time: as 2026-12-07 14:05:32');
      if (!m[2]) return ok(`${d} 00:00:00`);
      const t = parseTime(m[2], spec.fraction ?? 6, !!spec.tz);
      return 'error' in t ? bad(t.error) : ok(`${d} ${t.text}`);
    }
    case 'time': {
      if (s.toLowerCase() === 'now') return ok(nowText(spec).slice(11));
      const t = parseTime(s, spec.fraction ?? 6, !!spec.tz);
      return 'error' in t ? bad(t.error) : ok(t.text);
    }
    case 'json': {
      try {
        JSON.parse(s);
        return ok(s);
      } catch (e) {
        return bad(`not valid JSON: ${jsonError(e, s)}`);
      }
    }
    case 'uuid':
      return UUID.test(s) ? ok(s.toLowerCase()) : bad('not a UUID: as 9b1e6f3a-0c1d-4c2a-9f0e-5d7b2a1c4e8f');
    case 'inet': {
      const [addr, bits, more] = s.split('/');
      const v4 = IPV4.test(addr);
      if ((!v4 && !isIPv6(addr)) || more !== undefined || (bits !== undefined && (!/^\d+$/.test(bits) || Number(bits) > (v4 ? 32 : 128)))) return bad('not an IP address, as 10.0.4.12 or 10.0.0.0/24');
      return ok(s);
    }
    case 'text':
    default: {
      if (spec.maxLen !== undefined && charCount(s) > spec.maxLen) return bad(`too long: ${charCount(s)} of at most ${spec.maxLen} characters`);
      return ok(s);
    }
  }
}

/**
 * Whether a value kept for a cell (a stored one, or an edit) fits its column: an edit that did not
 * parse is kept as its text and shows red.
 */
export function checkValue(spec: ColumnSpec, v: unknown): string | null {
  if (v === null || v === undefined) return spec.nullable || spec.auto || spec.hasDefault ? null : 'needs a value (NOT NULL)';
  if (spec.kind === 'bool' && (typeof v === 'boolean' || typeof v === 'number')) return null;
  if (spec.kind === 'readonly') return null;
  const r = parseInput(spec, editText(v));
  return r.ok ? null : r.error;
}

/** "now" as a timestamp column keeps it. */
export function nowText(spec: ColumnSpec, now = new Date()): string {
  const d = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
  if (!spec.tz) return d;
  const off = -now.getTimezoneOffset();
  return `${d}${off < 0 ? '-' : '+'}${pad(Math.floor(Math.abs(off) / 60))}:${pad(Math.abs(off) % 60)}`;
}

/** The value a typed edit sends: a parsed one, else the text as typed (the hub then refuses it). */
export function sendValue(spec: ColumnSpec | undefined, v: unknown): unknown {
  if (!spec || v === null || v === undefined || typeof v === 'boolean') return spec?.numBool && typeof v === 'boolean' ? (v ? 1 : 0) : v;
  const r = parseInput(spec, editText(v));
  return r.ok ? r.value : v;
}

/** Whether a key typed into a cell can be part of its kind's value (others are not typed in). */
export function keyFits(spec: ColumnSpec, key: string): boolean {
  if (key.length !== 1) return true;
  switch (spec.kind) {
    case 'int':
      return /[\d+-]/.test(key);
    case 'decimal':
      return /[\d+.-]/.test(key);
    case 'float':
      return /[\d+.eE-]/.test(key);
    case 'year':
      return /\d/.test(key);
    default:
      return true;
  }
}

function listOf(values: string[] | undefined): string {
  const v = values ?? [];
  return v.length > 6 ? `${v.slice(0, 6).join(', ')}…` : v.join(', ');
}

function jsonError(e: unknown, s: string): string {
  const msg = e instanceof Error ? e.message : String(e);
  const m = /position (\d+)/.exec(msg);
  if (m) {
    const at = Number(m[1]);
    const line = s.slice(0, at).split('\n').length;
    return `${msg.replace(/^JSON\.parse: /, '').replace(/ in JSON at position \d+.*$/, '')} on line ${line}`;
  }
  return msg.replace(/^JSON\.parse: /, '');
}

/** The input mode a phone's keyboard takes for a kind. */
export function inputModeOf(kind: EditorKind): 'numeric' | 'decimal' | 'text' {
  return kind === 'int' || kind === 'year' ? 'numeric' : kind === 'decimal' || kind === 'float' ? 'decimal' : 'text';
}

/** A short word for a kind, after a column's type in a form. */
export const isTimeKind = (k: EditorKind) => k === 'date' || k === 'datetime' || k === 'time';

/** A new UUID (v4). */
export const newUUID = () =>
  typeof crypto !== 'undefined' && 'randomUUID' in crypto
    ? crypto.randomUUID()
    : 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
        const r = (Math.random() * 16) | 0;
        return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
      });
