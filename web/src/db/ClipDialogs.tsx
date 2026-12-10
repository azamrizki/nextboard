// Advanced copy and advanced paste (mockup db-table-editor, section 10). Copy writes the selected
// cells in a format chosen from chips, with a live preview. Paste reads the clipboard's rows, maps
// its columns to the grid's, and checks each value by its column before it goes in.

import { useId, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { Button } from '../components/Button';
import { Modal } from '../components/Modal';
import { toast } from '../components/Toast';
import { fmt } from '../lib/keys';
import type { ColumnSpec } from './cellType';
import { DEFAULT_COPY, copyText, formatCopy, headerMatch, parseClip, pasteValue, type CopyFormat, type CopyOptions, type CopySource, type PasteCell, type Sep } from './clip';

const KEY = 'nb.db.copy';
const FORMATS: CopyFormat[] = ['tsv', 'csv', 'insert', 'update', 'json', 'markdown', 'html', 'in'];
const NULLS: CopyOptions['nullText'][] = ['NULL', '', '\\N'];

/** The copy choices this browser keeps, or null when none. */
function loadCopy(): CopyOptions | null {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return null;
    const v = JSON.parse(raw) as Partial<CopyOptions>;
    const bool = (b: unknown, d: boolean) => (typeof b === 'boolean' ? b : d);
    return {
      format: FORMATS.includes(v.format as CopyFormat) ? (v.format as CopyFormat) : DEFAULT_COPY.format,
      header: bool(v.header, DEFAULT_COPY.header),
      rowNumbers: bool(v.rowNumbers, DEFAULT_COPY.rowNumbers),
      qualified: bool(v.qualified, DEFAULT_COPY.qualified),
      oneInsert: bool(v.oneInsert, DEFAULT_COPY.oneInsert),
      nullText: NULLS.includes(v.nullText as CopyOptions['nullText']) ? (v.nullText as CopyOptions['nullText']) : DEFAULT_COPY.nullText,
      shown: bool(v.shown, DEFAULT_COPY.shown),
    };
  } catch {
    return null;
  }
}

function keepCopy(o: CopyOptions | null) {
  try {
    if (o) localStorage.setItem(KEY, JSON.stringify(o));
    else localStorage.removeItem(KEY);
  } catch {
    /* storage blocked: the choice lives in this dialog */
  }
}

const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString()} ${n === 1 ? one : many}`;

interface Chip<T extends string> {
  value: T;
  label: string;
  disabled?: boolean;
  title?: string;
}

/** A radio group drawn as chips; arrow keys move the choice. */
function Chips<T extends string>({ label, value, options, onChange }: { label: string; value: T; options: Chip<T>[]; onChange: (v: T) => void }) {
  const refs = useRef<(HTMLButtonElement | null)[]>([]);
  const enabled = options.map((o, i) => ({ o, i })).filter(({ o }) => !o.disabled);
  const onKey = (e: KeyboardEvent<HTMLButtonElement>) => {
    const step = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? -1 : 0;
    if (!step || !enabled.length) return;
    e.preventDefault();
    const cur = enabled.findIndex(({ o }) => o.value === value);
    const next = enabled[(cur + step + enabled.length) % enabled.length];
    onChange(next.o.value);
    refs.current[next.i]?.focus();
  };
  return (
    <div className="db-clip-chips" role="radiogroup" aria-label={label}>
      {options.map((o, i) => (
        <button
          key={o.value}
          ref={(el) => {
            refs.current[i] = el;
          }}
          type="button"
          role="radio"
          aria-checked={o.value === value}
          tabIndex={o.value === value ? 0 : -1}
          disabled={o.disabled}
          title={o.title}
          className={`db-clip-chip ${o.value === value ? 'is-on' : ''}`}
          onClick={() => onChange(o.value)}
          onKeyDown={onKey}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

function Check({ label, checked, onChange, disabled }: { label: string; checked: boolean; onChange: (v: boolean) => void; disabled?: boolean }) {
  return (
    <label className="check db-clip-check">
      <input type="checkbox" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />
      {label}
    </label>
  );
}

function Pick<T extends string>({ label, value, options, onChange }: { label: string; value: T; options: { value: T; label: string }[]; onChange: (v: T) => void }) {
  const id = useId();
  return (
    <div className="db-clip-field">
      <label htmlFor={id}>{label}</label>
      <select id={id} className="control control-sm" value={value} onChange={(e) => onChange(e.target.value as T)}>
        {options.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </select>
    </div>
  );
}

// ---- Advanced copy ----

const PREVIEW_MAX = 4000;

export function AdvancedCopy(p: { source: CopySource; onClose: () => void }) {
  const src = p.source;
  const hasKeys = !!src.keys?.length && src.keys.length >= src.rows.length;
  const [stored] = useState(loadCopy);
  const [o, setO] = useState<CopyOptions>(() => {
    const v = stored ?? DEFAULT_COPY;
    return v.format === 'update' && !hasKeys ? { ...v, format: 'tsv' } : v;
  });
  const [remember, setRemember] = useState(stored !== null);
  const set = (part: Partial<CopyOptions>) => setO((v) => ({ ...v, ...part }));

  const text = useMemo(() => formatCopy(src, o), [src, o]);
  const f = o.format;
  const table = f === 'tsv' || f === 'csv' || f === 'markdown' || f === 'html';
  const sql = f === 'insert' || f === 'update';

  const formats: Chip<CopyFormat>[] = [
    { value: 'tsv', label: 'Tab-separated' },
    { value: 'csv', label: 'CSV' },
    { value: 'insert', label: 'SQL INSERT' },
    { value: 'update', label: 'SQL UPDATE', disabled: !hasKeys, title: hasKeys ? undefined : 'Needs the rows’ primary key' },
    { value: 'json', label: 'JSON' },
    { value: 'markdown', label: 'Markdown' },
    { value: 'html', label: 'HTML' },
    { value: 'in', label: 'IN (…)' },
  ];

  const copy = async () => {
    keepCopy(remember ? o : null);
    if (await copyText(text)) {
      toast.success(`Copied ${plural(src.rows.length, 'row')}`);
      p.onClose();
    } else {
      toast.error('Could not copy: the browser refused the clipboard');
    }
  };

  return (
    <Modal
      title={
        <>
          Advanced copy <span className="db-clip-meta">{`${plural(src.rows.length, 'row')} × ${plural(src.columns.length, 'column')}`}</span>
        </>
      }
      icon="copy"
      size="lg"
      className="db-clip"
      onClose={p.onClose}
      help={<Check label="Remember these choices" checked={remember} onChange={setRemember} />}
      footer={
        <>
          <Button onClick={p.onClose}>Cancel</Button>
          <Button variant="primary" icon="copy" onClick={copy}>
            Copy
          </Button>
        </>
      }
    >
      <div className="db-clip-lab">Format</div>
      <Chips label="Format" value={f} options={formats} onChange={(format) => set({ format })} />
      {(table || sql) && (
        <div className="db-clip-opts">
          {table && <Check label="Column names" checked={o.header} onChange={(header) => set({ header })} />}
          {table && <Check label="Row numbers" checked={o.rowNumbers} onChange={(rowNumbers) => set({ rowNumbers })} />}
          {sql && <Check label="Full table name (schema.table)" checked={o.qualified} onChange={(qualified) => set({ qualified })} />}
          {f === 'insert' && <Check label="One INSERT for all rows" checked={o.oneInsert} onChange={(oneInsert) => set({ oneInsert })} />}
          {table && (
            <Pick
              label="NULL written as"
              value={o.nullText}
              onChange={(nullText) => set({ nullText })}
              options={[
                { value: 'NULL', label: 'NULL' },
                { value: '', label: 'empty' },
                { value: '\\N', label: '\\N' },
              ]}
            />
          )}
          {table && (
            <Pick
              label="Values"
              value={o.shown ? 'shown' : 'raw'}
              onChange={(v) => set({ shown: v === 'shown' })}
              options={[
                { value: 'raw', label: 'As the database gives them' },
                { value: 'shown', label: 'As shown' },
              ]}
            />
          )}
        </div>
      )}
      <div className="db-clip-lab">Preview</div>
      <pre className="db-clip-pre" aria-label="Preview" tabIndex={0}>
        {text.length > PREVIEW_MAX ? `${text.slice(0, PREVIEW_MAX)}…` : text}
      </pre>
      {text.length > PREVIEW_MAX && (
        <div className="db-clip-note">{`The preview shows the first ${PREVIEW_MAX.toLocaleString()} of ${text.length.toLocaleString()} characters; Copy takes all of them.`}</div>
      )}
    </Modal>
  );
}

// ---- Advanced paste ----

const SEPS: { value: Sep; label: string }[] = [
  { value: 'auto', label: 'Auto' },
  { value: '\t', label: 'Tab' },
  { value: ',', label: 'Comma' },
  { value: ';', label: 'Semicolon' },
  { value: '|', label: 'Pipe' },
];
const SEP_WORD: Record<string, string> = { '\t': 'tab', ',': 'comma', ';': 'semicolon', '|': 'pipe' };
const PREVIEW_ROWS = 50;
const SKIP = '';

type Mode = 'new' | 'over';

export function AdvancedPaste(p: {
  text: string;
  columns: { name: string; spec?: ColumnSpec }[];
  canOverwrite: boolean;
  startColumn?: number;
  onClose: () => void;
  onPaste: (r: { mode: 'new' | 'over'; rows: Record<string, unknown>[] }) => void;
}) {
  const typed = p.text === '';
  const [raw, setRaw] = useState(p.text);
  const [mode, setMode] = useState<Mode>('new');
  const [sepChoice, setSep] = useState<Sep>('auto');
  const [nullWord, setNullWord] = useState(true);
  const [emptyDefault, setEmptyDefault] = useState(true);
  const over = mode === 'over' && p.canOverwrite;

  const parsed = useMemo(() => parseClip(raw, sepChoice), [raw, sepChoice]);
  const width = parsed.rows.reduce((w, r) => Math.max(w, r.length), 0);
  const names = p.columns.map((c) => c.name);
  const sawHeader = useMemo(() => parsed.rows.length > 0 && headerMatch(parsed.rows[0], names), [parsed, names.join('\n')]); // eslint-disable-line react-hooks/exhaustive-deps
  // the header choice follows the text until it is changed by hand
  const [headerSet, setHeader] = useState<boolean | null>(null);
  const header = headerSet ?? sawHeader;
  const data = useMemo(() => (header ? parsed.rows.slice(1) : parsed.rows), [parsed, header]);

  // the mapping: one grid column (index) or null per clipboard column
  const defaultMap = useMemo(() => {
    const map: (number | null)[] = [];
    if (header && parsed.rows.length) {
      const used = new Set<number>();
      for (let j = 0; j < width; j++) {
        const name = (parsed.rows[0][j] ?? '').trim().toLowerCase();
        const c = names.findIndex((n, i) => !used.has(i) && n.toLowerCase() === name);
        map.push(c >= 0 ? c : null);
        if (c >= 0) used.add(c);
      }
    } else {
      const start = over ? Math.max(0, p.startColumn ?? 0) : 0;
      for (let j = 0; j < width; j++) map.push(start + j < names.length ? start + j : null);
    }
    return map;
  }, [header, parsed, width, over, p.startColumn, names.join('\n')]); // eslint-disable-line react-hooks/exhaustive-deps
  const mapKey = `${width}|${header}|${over}|${header ? (parsed.rows[0] ?? []).join('\t') : ''}`;
  const [chosen, setChosen] = useState<{ key: string; map: (number | null)[] } | null>(null);
  const map = chosen?.key === mapKey ? chosen.map : defaultMap;

  const choose = (j: number, c: number | null) => {
    // a grid column takes one clipboard column: picking it here frees it elsewhere
    const next = map.map((m, k) => (k === j ? c : c !== null && m === c ? null : m));
    setChosen({ key: mapKey, map: next });
  };

  const o = { nullWord, emptyDefault: emptyDefault && !over };
  const cells: PasteCell[][] = useMemo(
    () => data.map((row) => map.map((c, j) => (c === null ? { unset: true as const } : pasteValue(p.columns[c]?.spec, row[j] ?? '', o)))),
    [data, map, p.columns, o.nullWord, o.emptyDefault], // eslint-disable-line react-hooks/exhaustive-deps
  );
  const mapped = map.some((c) => c !== null);
  const bad: { text: string; col: string; error: string }[] = [];
  cells.forEach((row, r) =>
    row.forEach((cell, j) => {
      if ('error' in cell && cell.error) bad.push({ text: data[r][j] ?? '', col: names[map[j] as number], error: cell.error });
    }),
  );
  const n = mapped ? data.length : 0;

  const paste = () => {
    const rows = cells.map((row) => {
      const rec: Record<string, unknown> = {};
      row.forEach((cell, j) => {
        if (map[j] !== null && !('unset' in cell)) rec[names[map[j] as number]] = cell.value;
      });
      return rec;
    });
    p.onPaste({ mode: over ? 'over' : 'new', rows });
    p.onClose();
  };

  const sepLabel = (s: { value: Sep; label: string }) => (s.value === 'auto' && raw !== '' ? `Auto (${SEP_WORD[parsed.sep] ?? parsed.sep})` : s.label);

  return (
    <Modal
      title={
        <>
          Advanced paste <span className="db-clip-meta">{`from the clipboard: ${plural(data.length, 'row')}, ${plural(width, 'column')}`}</span>
        </>
      }
      icon="clipboard"
      size="lg"
      className="db-clip"
      onClose={p.onClose}
      help={n ? (over ? `Changes ${plural(n, 'row')} from the selected cell, not saved yet` : `Goes in as ${plural(n, 'new row')}, not saved yet`) : undefined}
      footer={
        <>
          <Button onClick={p.onClose}>Cancel</Button>
          <Button variant="primary" icon="clipboard" disabled={!n} onClick={paste}>
            {`Paste ${plural(n, 'row')}`}
          </Button>
        </>
      }
    >
      {typed && (
        <textarea
          className="control db-clip-text"
          aria-label="Text to paste"
          placeholder={`Paste here (${fmt('Mod+V')})`}
          autoFocus
          spellCheck={false}
          value={raw}
          onChange={(e) => setRaw(e.target.value)}
        />
      )}
      <div className="db-clip-lab">Paste as</div>
      <Chips
        label="Paste as"
        value={over ? 'over' : 'new'}
        onChange={setMode}
        options={[
          { value: 'new', label: 'As new rows' },
          { value: 'over', label: 'Over the selected cells', disabled: !p.canOverwrite, title: p.canOverwrite ? undefined : 'Select a cell to paste over first' },
        ]}
      />
      <div className="db-clip-opts">
        <Check label="First row is column names" checked={header} onChange={setHeader} />
        <Pick label="Separator" value={sepChoice} onChange={setSep} options={SEPS.map((s) => ({ value: s.value, label: sepLabel(s) }))} />
        <Check label="NULL text reads as NULL" checked={nullWord} onChange={setNullWord} />
        {!over && <Check label="Empty takes the column's DEFAULT" checked={emptyDefault} onChange={setEmptyDefault} />}
      </div>
      {width > 0 && (
        <>
          <div className="db-clip-lab">Match columns and check values</div>
          <div className="db-clip-map-wrap">
            <table className="db-clip-map">
              <thead>
                <tr>
                  <th scope="col" className="db-clip-num">
                    Column
                  </th>
                  {map.map((c, j) => (
                    <th key={j} scope="col">
                      <select
                        className={`control control-sm db-clip-sel ${c === null ? 'is-skip' : ''}`}
                        aria-label={`Column for clipboard column ${j + 1}`}
                        value={c === null ? SKIP : String(c)}
                        onChange={(e) => choose(j, e.target.value === SKIP ? null : Number(e.target.value))}
                      >
                        {names.map((name, i) => (
                          <option key={i} value={String(i)}>
                            {name}
                          </option>
                        ))}
                        <option value={SKIP}>Skip</option>
                      </select>
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {data.slice(0, PREVIEW_ROWS).map((row, r) => (
                  <tr key={r}>
                    <td className="db-clip-num">{r + 1}</td>
                    {map.map((c, j) => {
                      const text = row[j] ?? '';
                      if (c === null)
                        return (
                          <td key={j} className="db-clip-skip">
                            {text}
                          </td>
                        );
                      const cell = cells[r][j];
                      if ('unset' in cell)
                        return (
                          <td key={j} className="db-clip-unset">
                            default
                          </td>
                        );
                      if (cell.error)
                        return (
                          <td key={j} className="is-bad" title={cell.error}>
                            {text === '' ? <span className="db-clip-null">empty</span> : text}
                          </td>
                        );
                      if (cell.value === null)
                        return (
                          <td key={j} className="db-clip-null">
                            NULL
                          </td>
                        );
                      return <td key={j}>{typeof cell.value === 'boolean' ? String(cell.value) : text}</td>;
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {data.length > PREVIEW_ROWS && <div className="db-clip-note">{`Showing the first ${PREVIEW_ROWS} of ${plural(data.length, 'row')}.`}</div>}
          {bad.length > 0 && (
            <div className="db-clip-err" role="status">
              {`${plural(bad.length, 'invalid value')}: ${bad[0].text === '' ? 'an empty value' : `"${bad[0].text}"`} in ${bad[0].col}: ${bad[0].error}. Invalid values go in as text and stay red until fixed.`}
            </div>
          )}
        </>
      )}
    </Modal>
  );
}
