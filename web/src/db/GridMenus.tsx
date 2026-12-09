// The grid's header popovers (mockup db-table-editor, section 9): a column's quick filter, whose
// value is checked by the column's type (an enum or a boolean picks from its values, a number takes
// only a number, a date reads 21/3/2026 as 2026-03-21), and the frame the distinct values sit in.

import { useEffect, useId, useRef, useState, type ReactNode, type RefObject } from 'react';
import { Button } from '../components/Button';
import { editText, inputModeOf, parseInput, sendValue, type ColumnSpec } from './cellType';
import { Floating } from './CellEditor';
import type { Filter } from './types';

/** A panel under a header cell or a button; a click outside it (and outside the panels its fields
 * open: a calendar, a list) and Escape close it. */
export function GridPopover({ anchor, label, width, onClose, children }: { anchor: RefObject<HTMLElement | null>; label: string; width?: number; onClose: () => void; children: ReactNode }) {
  const panel = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    const down = (e: PointerEvent) => {
      const t = e.target as Element;
      if (panel.current?.contains(t) || anchor.current?.contains(t) || t.closest?.('.db-float, .menu-list, .modal')) return;
      close.current();
    };
    document.addEventListener('pointerdown', down, true);
    return () => document.removeEventListener('pointerdown', down, true);
  }, [anchor]);
  return (
    <Floating anchor={anchor} panel={panel} width={width} className="db-gpop">
      <div
        role="dialog"
        aria-label={label}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            e.stopPropagation();
            onClose();
          }
        }}
      >
        {children}
      </div>
    </Floating>
  );
}

const TEXT_OPS = [
  ['=', '='],
  ['!=', '≠'],
  ['contains', 'contains'],
  ['starts', 'starts with'],
  ['ends', 'ends with'],
  ['like', 'like'],
] as const;
const ORDER_OPS = [
  ['=', '='],
  ['!=', '≠'],
  ['>', '>'],
  ['>=', '≥'],
  ['<', '<'],
  ['<=', '≤'],
] as const;
const PICK_OPS = [
  ['=', '='],
  ['!=', '≠'],
] as const;

const ordered = (k: ColumnSpec['kind']) => k === 'int' || k === 'decimal' || k === 'float' || k === 'date' || k === 'datetime' || k === 'time' || k === 'year';

/** The values a filter on a column may pick from: an enum's, a boolean's. */
function pickValues(spec: ColumnSpec | undefined): string[] | null {
  if (!spec) return null;
  if (spec.kind === 'bool') return spec.numBool ? ['1', '0'] : ['true', 'false'];
  if ((spec.kind === 'enum' || spec.kind === 'set') && spec.values?.length) return spec.values;
  return null;
}

/** A column's quick filter: an operator and a value its type takes. */
export function ColumnFilter({ name, spec, onAdd, onCancel }: { name: string; spec?: ColumnSpec; onAdd: (f: Filter) => void; onCancel: () => void }) {
  const id = useId();
  const picks = pickValues(spec);
  const ops = picks ? PICK_OPS : spec && ordered(spec.kind) ? ORDER_OPS : TEXT_OPS;
  const [op, setOp] = useState<string>('=');
  const [text, setText] = useState(picks?.[0] ?? '');
  // a pattern is text whatever the column; =, <, > take what the column takes
  const pattern = op === 'contains' || op === 'starts' || op === 'ends' || op === 'like';
  const parsed = !spec || picks || pattern || text === '' ? null : parseInput(spec, text);
  const error = parsed && !parsed.ok ? parsed.error : '';
  const apply = () => {
    if (error) return;
    const value = parsed?.ok ? editText(sendValue(spec, parsed.value)) : text;
    onAdd({ column: name, op, value });
  };
  return (
    <form className="db-colfilter" onSubmit={(e) => (e.preventDefault(), apply())}>
      <div className="db-gpop-h">
        Filter <b className="mono">{name}</b>
      </div>
      <div className="db-colfilter-row">
        <select value={op} onChange={(e) => setOp(e.target.value)} aria-label="Operator">
          {ops.map(([v, l]) => (
            <option key={v} value={v}>
              {l}
            </option>
          ))}
        </select>
        {picks ? (
          <select value={text} onChange={(e) => setText(e.target.value)} aria-label={`Value of ${name}`} autoFocus>
            {picks.map((v) => (
              <option key={v}>{v}</option>
            ))}
          </select>
        ) : (
          <input
            id={id}
            value={text}
            onChange={(e) => setText(e.target.value)}
            aria-label={`Value of ${name}`}
            aria-invalid={error ? true : undefined}
            inputMode={spec && !pattern ? inputModeOf(spec.kind) : 'text'}
            placeholder={spec?.kind === 'date' ? '2026-03-21' : spec?.kind === 'datetime' ? '2026-03-21 14:00' : 'value'}
            className={`mono ${error ? 'is-bad' : ''}`}
            autoFocus
          />
        )}
      </div>
      {error && <div className="db-colfilter-err">{error}</div>}
      <div className="db-gpop-f">
        <Button size="sm" variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
        <Button size="sm" variant="primary" type="submit" disabled={!!error}>
          Filter
        </Button>
      </div>
    </form>
  );
}
