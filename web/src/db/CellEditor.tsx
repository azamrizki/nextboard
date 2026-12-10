// The editors of a cell and of a row's field, by the column's type (mockup db-table-editor,
// sections 1, 2, 4 and 5): a calendar with the time for dates, a list for an enum or a CHECK's
// values, a search of the table a foreign key points to, a bigger box for JSON and long text, a
// counter for varchar(n), a new UUID. What is typed is checked as it is typed; a value that does not
// fit is kept, red, and holds Save back. On a phone the form uses the phone's own pickers.

import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as RKeyboardEvent, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { Icon } from '../components/Icon';
import { fmt, mod } from '../lib/keys';
import { checkValue, charCount, editText, inputModeOf, isTimeKind, keyFits, newUUID, nowText, parseDate, parseInput, boolOf, type ColumnSpec } from './cellType';
import { pillTone } from './DataGrid';
import type { FkOption, FkSource } from './fkLookup';

export type Move = 'down' | 'up' | 'right' | 'left' | null;

/** A panel under (or over) an element, in a portal so the grid does not clip it; it takes no focus. */
export function Floating({ anchor, children, className, width, panel }: { anchor: RefObject<HTMLElement | null>; children: ReactNode; className?: string; width?: number; panel?: RefObject<HTMLDivElement | null> }) {
  const own = useRef<HTMLDivElement>(null);
  const ref = panel ?? own;
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);
  useLayoutEffect(() => {
    const place = () => {
      const a = anchor.current?.getBoundingClientRect();
      const el = ref.current;
      if (!a || !el) return;
      const h = el.offsetHeight;
      const w = el.offsetWidth;
      let top = a.bottom + 3;
      if (top + h > window.innerHeight - 6 && a.top - 3 - h > 6) top = a.top - 3 - h;
      const left = Math.max(6, Math.min(a.left, window.innerWidth - w - 6));
      setPos({ top: Math.max(6, top), left });
    };
    place();
    window.addEventListener('scroll', place, true);
    window.addEventListener('resize', place);
    const ro = new ResizeObserver(place);
    if (ref.current) ro.observe(ref.current);
    return () => {
      window.removeEventListener('scroll', place, true);
      window.removeEventListener('resize', place);
      ro.disconnect();
    };
  }, [anchor, ref]);
  return createPortal(
    <div ref={ref} className={`db-float ${className ?? ''}`} style={pos ? { top: pos.top, left: pos.left, width } : { top: 0, left: 0, width, visibility: 'hidden' }}>
      {children}
    </div>,
    document.body,
  );
}

// ---------- the calendar ----------

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const DAYS = ['Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa', 'Su'];
const pad = (n: number) => String(n).padStart(2, '0');

/** A month to pick a day from; the chosen day YYYY-MM-DD. */
export function Calendar({ value, onPick }: { value: string | null; onPick: (date: string) => void }) {
  const today = new Date();
  const todayText = `${today.getFullYear()}-${pad(today.getMonth() + 1)}-${pad(today.getDate())}`;
  const start = value ?? todayText;
  const [ym, setYm] = useState(() => ({ y: Number(start.slice(0, 4)), m: Number(start.slice(5, 7)) - 1 }));
  useEffect(() => {
    if (value) setYm({ y: Number(value.slice(0, 4)), m: Number(value.slice(5, 7)) - 1 });
  }, [value]);
  const first = new Date(ym.y, ym.m, 1);
  const lead = (first.getDay() + 6) % 7;
  const cells: { d: Date; out: boolean }[] = [];
  for (let i = 0; i < 42; i++) {
    const d = new Date(ym.y, ym.m, 1 - lead + i);
    cells.push({ d, out: d.getMonth() !== ym.m });
  }
  const rows = cells[35].out && cells[28].out ? 5 : 6;
  const text = (d: Date) => `${String(d.getFullYear()).padStart(4, '0')}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const shift = (n: number) => setYm(({ y, m }) => ({ y: y + Math.floor((m + n) / 12), m: (((m + n) % 12) + 12) % 12 }));
  return (
    <div className="db-cal" onMouseDown={(e) => e.preventDefault()}>
      <div className="db-cal-h">
        <button type="button" aria-label="Previous month" onClick={() => shift(-1)}>
          <Icon name="chevronLeft" />
        </button>
        <b>
          {MONTHS[ym.m]} {ym.y}
        </b>
        <button type="button" aria-label="Next month" onClick={() => shift(1)}>
          <Icon name="chevronRight" />
        </button>
      </div>
      <div className="db-cal-g" role="grid" aria-label={`${MONTHS[ym.m]} ${ym.y}`}>
        {DAYS.map((d) => (
          <span key={d} className="db-cal-w">
            {d}
          </span>
        ))}
        {cells.slice(0, rows * 7).map(({ d, out }) => {
          const t = text(d);
          return (
            <button key={t} type="button" role="gridcell" aria-selected={t === value} aria-label={t} className={`${out ? 'is-out' : ''} ${t === value ? 'is-on' : ''} ${t === todayText ? 'is-today' : ''}`} onClick={() => onPick(t)}>
              {d.getDate()}
            </button>
          );
        })}
      </div>
    </div>
  );
}

/** Hours, minutes and seconds, each a small field. */
function TimeFields({ value, seconds, onChange }: { value: string; seconds: boolean; onChange: (t: string) => void }) {
  const [h, m, s] = (value || '00:00:00').split(/[:.+-]/);
  const set = (i: number, v: string) => {
    const parts = [h ?? '00', m ?? '00', s ?? '00'];
    const n = Math.max(0, Math.min(i === 0 ? 23 : 59, Number(v.replace(/\D/g, '') || 0)));
    parts[i] = pad(n);
    onChange(parts.join(':'));
  };
  const box = (i: number, v: string | undefined, label: string) => (
    <input
      className="db-time-box"
      inputMode="numeric"
      aria-label={label}
      value={v ?? '00'}
      maxLength={2}
      onFocus={(e) => e.currentTarget.select()}
      onChange={(e) => set(i, e.target.value)}
      onKeyDown={(e) => {
        if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
          e.preventDefault();
          set(i, String(Number(v ?? 0) + (e.key === 'ArrowUp' ? 1 : -1)));
        }
      }}
    />
  );
  return (
    <div className="db-time">
      <Icon name="clock" />
      {box(0, h, 'Hours')}:{box(1, m, 'Minutes')}
      {seconds && (
        <>
          :{box(2, s, 'Seconds')}
        </>
      )}
    </div>
  );
}

// ---------- splitting a date and time ----------

function splitDT(text: string): { date: string | null; time: string; rest: string } {
  const m = /^(\S+)(?:\s+(\d{1,2}:\d{2}(?::\d{2})?)(.*))?$/.exec(text.trim());
  const date = m ? parseDate(m[1]) : null;
  return { date, time: m?.[2] ?? '00:00:00', rest: m?.[3] ?? '' };
}

// ---------- the cell's editor ----------

export interface CellEditorProps {
  spec: ColumnSpec;
  /** the value it starts from */
  initial: unknown;
  /** a key typed on the cell: the editor starts with it instead of the value */
  typed?: string;
  fk?: FkSource;
  label: string;
  /** done: the value to keep (undefined: cancelled), and where the cursor goes */
  onDone: (value: unknown, move: Move) => void;
}

/** The value a typed text keeps: the parsed one, else the text as typed (red until it fits). */
export function keptValue(spec: ColumnSpec, text: string): unknown {
  const r = parseInput(spec, text);
  return r.ok ? r.value : text;
}

export function CellEditor({ spec, initial, typed, fk, label, onDone }: CellEditorProps) {
  const start = typed ?? editText(initial);
  const [text, setText] = useState(start);
  const [hi, setHi] = useState(0);
  const [big, setBig] = useState(() => typed === undefined && (spec.kind === 'json' || (spec.kind === 'text' && !!spec.long && (/\n/.test(start) || start.length > 120))));
  const root = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const done = useRef(false);
  const navigated = useRef(false);
  const textRef = useRef(text);
  textRef.current = text;

  const filtered = useMemo(() => {
    if (spec.kind !== 'enum') return spec.values ?? [];
    const t = text.trim().toLowerCase();
    const all = spec.values ?? [];
    // the value as it was shows them all; typing narrows them
    if (!t || text === start) return all;
    const hits = all.filter((v) => v.toLowerCase().includes(t));
    return hits.length ? hits.sort((a, b) => Number(!a.toLowerCase().startsWith(t)) - Number(!b.toLowerCase().startsWith(t))) : all;
  }, [spec, text, start]);

  useEffect(() => {
    if (spec.kind === 'enum') {
      const i = filtered.indexOf(text);
      setHi(i >= 0 ? i : 0);
    }
    // the highlight follows the list as it narrows, not each key
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filtered]);

  // the foreign key's rows, as the text is typed
  const [fkRows, setFkRows] = useState<FkOption[] | null>(null);
  const [fkError, setFkError] = useState('');
  // the text the rows shown were found for: Enter before a search returns keeps the typed key
  const [fkFor, setFkFor] = useState<string | null>(null);
  useEffect(() => {
    if (!fk) return;
    let live = true;
    const t = setTimeout(() => {
      fk.search(text === start && typed === undefined ? '' : text)
        .then((r) => {
          if (!live) return;
          setFkRows(r);
          setFkFor(text);
          setFkError('');
          const i = r.findIndex((o) => o.value === text);
          setHi(i >= 0 ? i : 0);
        })
        .catch((e) => live && setFkError(e instanceof Error ? e.message : String(e)));
    }, 180);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [fk, text, start, typed]);

  const finish = (move: Move, value?: unknown) => {
    if (done.current) return;
    done.current = true;
    onDone(value !== undefined ? value : keptValue(spec, textRef.current), move);
  };
  const cancel = () => {
    if (done.current) return;
    done.current = true;
    onDone(undefined, null);
  };

  // a press or focus outside the cell and its panel keeps what was typed
  useEffect(() => {
    const outside = (t: EventTarget | null) => !root.current?.contains(t as Node) && !panel.current?.contains(t as Node);
    const onDown = (e: PointerEvent) => outside(e.target) && finish(null);
    const onFocus = (e: FocusEvent) => outside(e.target) && finish(null);
    document.addEventListener('pointerdown', onDown, true);
    document.addEventListener('focusin', onFocus, true);
    return () => {
      document.removeEventListener('pointerdown', onDown, true);
      document.removeEventListener('focusin', onFocus, true);
    };
    // finish reads the text through its ref
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (big) return;
    const el = input.current;
    if (!el) return;
    el.focus();
    if (typed === undefined) el.select();
    else el.setSelectionRange(el.value.length, el.value.length);
  }, [big, typed]);

  const options: { value: string; label?: string }[] | null = spec.kind === 'enum' ? filtered.map((v) => ({ value: v })) : fk && fkRows ? fkRows : null;

  const onKey = (e: RKeyboardEvent<HTMLInputElement>) => {
    e.stopPropagation();
    if (e.key === 'Escape') {
      e.preventDefault();
      cancel();
      return;
    }
    if (options && options.length && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
      e.preventDefault();
      navigated.current = true;
      setHi((h) => (h + (e.key === 'ArrowDown' ? 1 : -1) + options.length) % options.length);
      return;
    }
    if (e.key === 'Enter' || e.key === 'Tab') {
      e.preventDefault();
      const move: Move = e.key === 'Tab' ? (e.shiftKey ? 'left' : 'right') : e.shiftKey ? 'up' : 'down';
      if (e.key === 'Enter' && spec.kind === 'text' && spec.long && e.shiftKey) {
        setBig(true);
        return;
      }
      // a list picks its highlighted row once something was typed or chosen with the arrows; an
      // emptied text stays empty (NULL)
      if (options && options.length && hi < options.length && text.trim() !== '' && (text !== start || typed !== undefined || navigated.current) && (!fk || fkFor === text)) {
        finish(move, keptValue(spec, options[hi].value));
        return;
      }
      finish(move);
      return;
    }
    if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey && !keyFits(spec, e.key)) e.preventDefault();
  };

  const error = text === '' && spec.kind === 'text' ? null : checkValue(spec, keptValue(spec, text));
  const shownError = text !== start || typed !== undefined ? error : null;

  // a date, a date and time, a time: the calendar and the time under the cell
  let panelBody: ReactNode = null;
  if (isTimeKind(spec.kind) && !big) {
    const dt = spec.kind === 'time' ? { date: null, time: text || '00:00:00', rest: '' } : splitDT(text);
    const setDate = (d: string) => {
      if (spec.kind === 'date') finish(null, d);
      else setText(`${d} ${dt.time.length === 5 ? `${dt.time}:00` : dt.time}${dt.rest}`);
    };
    panelBody = (
      <div className="db-pick" ref={panel} onMouseDown={(e) => (e.target as HTMLElement).tagName !== 'INPUT' && e.preventDefault()}>
        {spec.kind !== 'time' && <Calendar value={dt.date} onPick={setDate} />}
        {spec.kind !== 'date' && (
          <TimeFields
            value={dt.time}
            seconds
            onChange={(t) => setText(spec.kind === 'time' ? t : `${dt.date ?? parseDate('today')} ${t}${dt.rest}`)}
          />
        )}
        <div className="db-pick-f">
          <button type="button" className="db-link-btn" onClick={() => finish(null, spec.kind === 'date' ? parseDate('today') : spec.kind === 'time' ? nowText(spec).slice(11) : nowText(spec))}>
            {spec.kind === 'date' ? 'Today' : 'Now'}
          </button>
          {spec.nullable && (
            <button type="button" className="db-link-btn" onClick={() => finish(null, null)}>
              NULL
            </button>
          )}
          <span className="db-spacer" />
          <button type="button" className="db-mini-btn" onClick={cancel}>
            Cancel
          </button>
          <button type="button" className="db-mini-btn is-pri" onClick={() => finish(null)}>
            OK
          </button>
        </div>
        {shownError && <div className="db-cell-err-in">{shownError}</div>}
      </div>
    );
  } else if (options && !big) {
    panelBody = (
      <div className="db-pick db-opts" ref={panel} role="listbox" aria-label={`${label}: values`} onMouseDown={(e) => e.preventDefault()}>
        {options.map((o, i) => (
          <button
            key={o.value}
            type="button"
            role="option"
            aria-selected={i === hi}
            className={i === hi ? 'is-hi' : ''}
            onMouseEnter={() => setHi(i)}
            onClick={() => finish(null, keptValue(spec, o.value))}
          >
            {spec.kind === 'enum' ? <span className={`db-pill tone-${pillTone(o.value)}`}>{o.value}</span> : <b className="mono">{o.value}</b>}
            {o.label && <span className="db-opt-l truncate">{o.label}</span>}
            {o.value === editText(initial) && <Icon name="check" className="db-opt-on" />}
          </button>
        ))}
        {spec.nullable && (
          <button type="button" role="option" aria-selected={false} className="db-opt-null" onClick={() => finish(null, null)}>
            NULL
          </button>
        )}
        {fk && <FkFoot fk={fk} empty={!!fkRows && fkRows.length === 0} error={fkError} />}
        {shownError && !fk && <div className="db-cell-err-in">{shownError}</div>}
      </div>
    );
  } else if (spec.kind === 'set' && !big) {
    const on = new Set(text.split(',').map((x) => x.trim()).filter(Boolean));
    panelBody = (
      <div className="db-pick db-opts" ref={panel} onMouseDown={(e) => e.preventDefault()}>
        {(spec.values ?? []).map((v) => (
          <label key={v} className="db-opt-check">
            <input
              type="checkbox"
              checked={on.has(v)}
              onChange={() => {
                const next = new Set(on);
                if (next.has(v)) next.delete(v);
                else next.add(v);
                setText((spec.values ?? []).filter((x) => next.has(x)).join(','));
              }}
            />
            {v}
          </label>
        ))}
      </div>
    );
  }

  if (big) {
    return (
      <div className="db-cell-editor" ref={root}>
        <span className="db-cell-ghost truncate">{text.split('\n')[0]}</span>
        <Floating anchor={root} panel={panel} className="db-big" width={420}>
          <BigText spec={spec} value={text} onChange={setText} onSave={() => finish(null)} onCancel={cancel} />
        </Floating>
      </div>
    );
  }

  return (
    <div className={`db-cell-editor ${error && shownError ? 'is-bad' : ''}`} ref={root}>
      <input
        ref={input}
        className="db-cell-input"
        value={text}
        aria-label={label}
        aria-invalid={!!shownError}
        inputMode={inputModeOf(spec.kind)}
        spellCheck={false}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={onKey}
        onPaste={(e) => {
          // a pasted value is checked as typed text, not filtered key by key
          e.stopPropagation();
        }}
      />
      {spec.maxLen !== undefined && spec.kind === 'text' && (
        <span className={`db-cell-count ${charCount(text) > spec.maxLen ? 'is-over' : ''}`}>
          {charCount(text)}/{spec.maxLen}
        </span>
      )}
      {spec.kind === 'uuid' && (
        <button type="button" className="db-cell-tool" aria-label="A new UUID" title="A new UUID" onMouseDown={(e) => e.preventDefault()} onClick={() => setText(newUUID())}>
          <Icon name="sparkle" />
        </button>
      )}
      {spec.kind === 'text' && spec.long && (
        <button type="button" className="db-cell-tool" aria-label="Edit in a bigger box" title="Edit in a bigger box (Shift Enter)" onMouseDown={(e) => e.preventDefault()} onClick={() => setBig(true)}>
          <Icon name="fullscreen" />
        </button>
      )}
      {panelBody && (
        <Floating anchor={root} panel={panel}>
          {panelBody}
        </Floating>
      )}
      {!panelBody && shownError && (
        <Floating anchor={root} className="db-cell-err">
          {shownError}
        </Floating>
      )}
    </div>
  );
}

/** Under a foreign key's rows: which column names them, the owner's to choose. */
function FkFoot({ fk, empty, error }: { fk: FkSource; empty: boolean; error: string }) {
  return (
    <div className="db-fk-foot">
      {error ? <span className="db-cell-err-in">{error}</span> : empty ? <span className="db-dim">No row of {fk.table} matches</span> : null}
      <label className="db-fk-show" onMouseDown={(e) => e.stopPropagation()}>
        <span>{fk.table} by</span>
        <select
          aria-label={`The column that names the rows of ${fk.table}`}
          value={fk.chosen ? (fk.display ?? '') : '\u0000auto'}
          onChange={(e) => fk.setDisplay(e.target.value === '\u0000auto' ? undefined : e.target.value || null)}
        >
          <option value={'\u0000auto'}>auto{!fk.chosen && fk.display ? ` (${fk.display})` : ''}</option>
          <option value="">{fk.refColumn} only</option>
          {fk.columns.map((c) => (
            <option key={c} value={c}>
              {c}
            </option>
          ))}
        </select>
      </label>
    </div>
  );
}

/** JSON or long text in a bigger box: JSON is checked and can be tidied. */
function BigText({ spec, value, onChange, onSave, onCancel }: { spec: ColumnSpec; value: string; onChange: (v: string) => void; onSave: () => void; onCancel: () => void }) {
  const ref = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    ref.current?.focus();
  }, []);
  const error = value === '' && spec.kind === 'text' ? null : checkValue(spec, keptValue(spec, value));
  const tidy = () => {
    try {
      onChange(JSON.stringify(JSON.parse(value), null, 2));
    } catch {
      // the error line says why
    }
  };
  return (
    <div className="db-bigtext">
      <textarea
        ref={ref}
        className={`db-bigtext-in ${error ? 'is-bad' : ''}`}
        value={value}
        spellCheck={false}
        aria-label={spec.kind === 'json' ? 'JSON' : 'Text'}
        aria-invalid={!!error}
        rows={Math.min(16, Math.max(5, value.split('\n').length + 1))}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.key === 'Escape') {
            e.preventDefault();
            onCancel();
          }
          if (e.key === 'Enter' && mod(e)) {
            e.preventDefault();
            onSave();
          }
        }}
      />
      {error && <div className="db-cell-err-in">{error}</div>}
      <div className="db-pick-f">
        {spec.kind === 'json' && (
          <button type="button" className="db-link-btn" onClick={tidy} disabled={!!error}>
            Format
          </button>
        )}
        {spec.maxLen !== undefined && (
          <span className="db-dim mono">
            {charCount(value)}/{spec.maxLen}
          </span>
        )}
        <span className="db-spacer" />
        <span className="db-dim">{fmt('Mod+Enter').replace(/\+/g, ' ')}</span>
        <button type="button" className="db-mini-btn" onClick={onCancel}>
          Cancel
        </button>
        <button type="button" className="db-mini-btn is-pri" onClick={onSave}>
          OK
        </button>
      </div>
    </div>
  );
}

// ---------- a row's field ----------

export interface FieldEditorProps {
  id: string;
  spec: ColumnSpec;
  value: unknown;
  edited?: boolean;
  readOnly?: boolean;
  /** a phone: its own date and time pickers */
  native?: boolean;
  fk?: FkSource;
  onChange: (value: unknown) => void;
}

/** A field of the row's form: the same checks as the grid, the editor its type needs. */
export function FieldEditor({ id, spec, value, edited, readOnly, native, fk, onChange }: FieldEditorProps) {
  const [text, setText] = useState(() => editText(value));
  const [open, setOpen] = useState(false);
  const wrap = useRef<HTMLDivElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const [fkLabel, setFkLabel] = useState('');
  const shown = editText(value);
  // a value changed from outside (the grid, another row) shows
  useEffect(() => {
    setText((t) => (keptValue(spec, t) === value || (t === '' && value === null) ? t : shown));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shown, value === null]);

  useEffect(() => {
    if (!fk || value === null || value === undefined) return setFkLabel('');
    let live = true;
    void fk.label(editText(value)).then((l) => live && setFkLabel(l));
    return () => {
      live = false;
    };
  }, [fk, value]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => !wrap.current?.contains(e.target as Node) && !panel.current?.contains(e.target as Node) && setOpen(false);
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.stopPropagation();
      setOpen(false);
    };
    document.addEventListener('pointerdown', onDown, true);
    document.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('pointerdown', onDown, true);
      document.removeEventListener('keydown', onKey, true);
    };
  }, [open]);

  const error = value === null || value === undefined ? checkValue(spec, value) : typeof value === 'string' ? checkValue(spec, value) : null;
  const cls = `db-field-in ${edited ? 'is-edited' : ''} ${error ? 'is-bad' : ''} ${value === null ? 'is-null' : ''}`;
  const set = (t: string) => {
    setText(t);
    onChange(t === '' && spec.kind !== 'text' && spec.nullable ? null : t);
  };
  const errLine = error && <span className="db-field-err">{error}</span>;

  if (spec.kind === 'bool') {
    const b = boolOf(value);
    const opts: [string, boolean | null][] = [
      ['false', false],
      ['true', true],
      ...(spec.nullable ? ([['NULL', null]] as [string, null][]) : []),
    ];
    return (
      <div className="db-tri" role="radiogroup" aria-labelledby={`${id}-l`}>
        {opts.map(([l, v]) => (
          <button key={l} type="button" role="radio" aria-checked={b === v && !(v === false && value === null)} className={b === v && !(v === false && value === null) ? 'is-on' : ''} disabled={readOnly} onClick={() => onChange(v)}>
            {l}
          </button>
        ))}
      </div>
    );
  }
  if (spec.kind === 'enum' && !readOnly) {
    return (
      <>
        <select id={id} className={cls} value={value === null ? '\u0000null' : editText(value)} onChange={(e) => onChange(e.target.value === '\u0000null' ? null : e.target.value)}>
          {spec.nullable && <option value={'\u0000null'}>NULL</option>}
          {value !== null && !spec.values?.includes(editText(value)) && <option value={editText(value)}>{editText(value)}</option>}
          {(spec.values ?? []).map((x) => (
            <option key={x}>{x}</option>
          ))}
        </select>
        {errLine}
      </>
    );
  }
  if ((spec.kind === 'json' || (spec.kind === 'text' && spec.long)) && !readOnly) {
    return (
      <>
        <textarea id={id} className={`${cls} db-field-area`} value={text} placeholder={value === null ? 'NULL' : ''} spellCheck={false} rows={Math.min(10, Math.max(2, text.split('\n').length))} onChange={(e) => set(e.target.value)} />
        {errLine}
      </>
    );
  }
  if (native && isTimeKind(spec.kind) && !readOnly) {
    // the phone's wheels: datetime-local takes "YYYY-MM-DDTHH:MM:SS"
    const v = spec.kind === 'datetime' ? text.replace(' ', 'T').slice(0, 19) : spec.kind === 'time' ? text.slice(0, 8) : text.slice(0, 10);
    return (
      <>
        <input
          id={id}
          className={cls}
          type={spec.kind === 'date' ? 'date' : spec.kind === 'time' ? 'time' : 'datetime-local'}
          step={spec.kind === 'date' ? undefined : 1}
          value={v}
          onChange={(e) => set(spec.kind === 'datetime' ? e.target.value.replace('T', ' ') + (e.target.value.length === 16 ? ':00' : '') : e.target.value)}
        />
        {errLine}
      </>
    );
  }
  const tool =
    isTimeKind(spec.kind) || fk ? (
      <button type="button" className="db-field-tool" aria-label={fk ? `Find a row of ${fk.table}` : 'Pick a date'} disabled={readOnly} onClick={() => setOpen((o) => !o)}>
        <Icon name={fk ? 'search' : spec.kind === 'time' ? 'clock' : 'calendar'} />
      </button>
    ) : spec.kind === 'uuid' && !readOnly ? (
      <button type="button" className="db-field-tool" aria-label="A new UUID" onClick={() => set(newUUID())}>
        <Icon name="sparkle" />
      </button>
    ) : null;
  return (
    <>
      <div className="db-field-wrap" ref={wrap}>
        <input
          id={id}
          className={cls}
          value={text}
          placeholder={value === null ? 'NULL' : ''}
          readOnly={readOnly}
          inputMode={inputModeOf(spec.kind)}
          spellCheck={false}
          onChange={(e) => set(e.target.value)}
          onKeyDown={(e) => {
            if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey && !keyFits(spec, e.key)) e.preventDefault();
          }}
        />
        {fkLabel && <span className="db-field-fk truncate">{fkLabel}</span>}
        {spec.maxLen !== undefined && spec.kind === 'text' && !readOnly && (
          <span className={`db-field-count ${charCount(text) > spec.maxLen ? 'is-over' : ''}`}>
            {charCount(text)}/{spec.maxLen}
          </span>
        )}
        {tool}
      </div>
      {errLine}
      {open && !readOnly && (
        <Floating anchor={wrap} panel={panel} width={fk ? 300 : undefined}>
          {fk ? (
            <FieldFk fk={fk} value={text} onPick={(v) => (set(v), setOpen(false))} />
          ) : (
            <div className="db-pick">
              {spec.kind !== 'time' && (
                <Calendar
                  value={splitDT(text).date}
                  onPick={(d) => {
                    if (spec.kind === 'date') {
                      set(d);
                      setOpen(false);
                    } else set(`${d} ${splitDT(text).time.padEnd(8, ':00').slice(0, 8)}${splitDT(text).rest}`);
                  }}
                />
              )}
              {spec.kind !== 'date' && (
                <TimeFields
                  value={spec.kind === 'time' ? text : splitDT(text).time}
                  seconds
                  onChange={(t) => set(spec.kind === 'time' ? t : `${splitDT(text).date ?? parseDate('today')} ${t}${splitDT(text).rest}`)}
                />
              )}
              <div className="db-pick-f">
                <button type="button" className="db-link-btn" onClick={() => (set(spec.kind === 'date' ? parseDate('today')! : spec.kind === 'time' ? nowText(spec).slice(11) : nowText(spec)), setOpen(false))}>
                  {spec.kind === 'date' ? 'Today' : 'Now'}
                </button>
                <span className="db-spacer" />
                <button type="button" className="db-mini-btn is-pri" onClick={() => setOpen(false)}>
                  Done
                </button>
              </div>
            </div>
          )}
        </Floating>
      )}
    </>
  );
}

/** A foreign key's search in the row's form. */
function FieldFk({ fk, value, onPick }: { fk: FkSource; value: string; onPick: (v: string) => void }) {
  const [q, setQ] = useState('');
  const [rows, setRows] = useState<FkOption[] | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    let live = true;
    const t = setTimeout(() => {
      fk.search(q)
        .then((r) => live && (setRows(r), setError('')))
        .catch((e) => live && setError(e instanceof Error ? e.message : String(e)));
    }, 180);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [fk, q]);
  return (
    <div className="db-pick db-opts">
      <input className="db-field-in" autoFocus placeholder={`Find in ${fk.table}`} aria-label={`Find a row of ${fk.table}`} value={q} onChange={(e) => setQ(e.target.value)} />
      {(rows ?? []).map((o) => (
        <button key={o.value} type="button" className={o.value === value ? 'is-hi' : ''} onClick={() => onPick(o.value)}>
          <b className="mono">{o.value}</b>
          {o.label && <span className="db-opt-l truncate">{o.label}</span>}
        </button>
      ))}
      <FkFoot fk={fk} empty={!!rows && rows.length === 0} error={error} />
    </div>
  );
}
