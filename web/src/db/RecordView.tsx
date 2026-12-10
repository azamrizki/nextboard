// The record view (mockup db-table-editor, section 8): Tab turns the grid so a row's columns run
// down the page, as DBeaver's does; rows picked together stand side by side to compare. Cells edit
// with the same editors as the grid's; ◀ ▶ step through the page's rows; Tab goes back.

import { useEffect, useRef, useState, type KeyboardEvent as RKeyboardEvent } from 'react';
import { Button } from '../components/Button';
import { mod as isMod } from '../lib/keys';
import { boolOf, checkValue, keyFits } from './cellType';
import { CellEditor, type Move } from './CellEditor';
import { cellBody, cellText, emptyOf, type GridColumn, type Put } from './DataGrid';
import type { Cell } from './types';

export interface RecordViewProps {
  columns: GridColumn[];
  rows: Cell[][];
  added: Record<string, unknown>[];
  edits: Map<number, Record<string, unknown>>;
  deleted: Set<number>;
  /** the rows shown, new ones first as in the grid */
  show: number[];
  first: number;
  editable: boolean;
  onPut: (cells: Put[]) => void;
  onGrid: () => void;
  /** one row shown: the page's previous or next */
  onStep?: (d: -1 | 1) => void;
  /** "3 / 100" */
  where?: string;
  label: string;
}

export function RecordView(p: RecordViewProps) {
  const box = useRef<HTMLDivElement>(null);
  const [cur, setCur] = useState<{ i: number; k: number }>({ i: 0, k: 0 });
  const [editing, setEditing] = useState<{ i: number; k: number; typed?: string } | null>(null);
  const A = p.added.length;
  const at = { i: Math.min(cur.i, p.columns.length - 1), k: Math.min(cur.k, p.show.length - 1) };

  useEffect(() => box.current?.focus(), []);

  const valueAt = (r: number, i: number): unknown => {
    const name = p.columns[i].name;
    if (r < A) return p.added[r][name] ?? null;
    const e = p.edits.get(r - A);
    return e && name in e ? e[name] : p.rows[r - A]?.[i];
  };
  const canEdit = (r: number, i: number) => p.editable && !(r >= A && p.deleted.has(r - A)) && p.columns[i]?.spec?.kind !== 'readonly';
  const put = (r: number, i: number, value: unknown) => canEdit(r, i) && p.onPut([{ r, col: p.columns[i].name, value }]);

  const startEdit = (i: number, k: number, typed?: string) => {
    const r = p.show[k];
    if (r === undefined || !canEdit(r, i)) return;
    const spec = p.columns[i].spec;
    if (spec?.kind === 'bool') {
      if (typed !== undefined && typed !== ' ') return;
      const b = boolOf(valueAt(r, i));
      put(r, i, b === false ? true : b === true && spec.nullable ? null : false);
      return;
    }
    setEditing({ i, k, typed });
  };

  const move = (i: number, k: number) => setCur({ i: Math.max(0, Math.min(p.columns.length - 1, i)), k: Math.max(0, Math.min(p.show.length - 1, k)) });

  const done = (value: unknown, m: Move) => {
    if (!editing) return;
    const { i, k } = editing;
    if (value !== undefined) put(p.show[k], i, value);
    setEditing(null);
    // down the columns, across the rows
    if (m) move(i + (m === 'down' ? 1 : m === 'up' ? -1 : 0), k + (m === 'right' ? 1 : m === 'left' ? -1 : 0));
    box.current?.focus();
  };

  const onKey = (e: RKeyboardEvent) => {
    if (editing || !box.current?.contains(e.target as Node) || (e.target as HTMLElement).closest('input, textarea, select')) return;
    const mod = isMod(e);
    const r = p.show[at.k];
    const spec = p.columns[at.i]?.spec;
    if (e.key === 'Tab' && !mod && !e.altKey) {
      e.preventDefault();
      p.onGrid();
      return;
    }
    if (p.editable && r !== undefined) {
      if (e.key === 'Delete' && !mod) {
        e.preventDefault();
        put(r, at.i, emptyOf(spec));
        return;
      }
      if (e.key.length === 1 && !mod && !e.altKey && e.key !== ' ') {
        if (spec && !keyFits(spec, e.key)) return;
        e.preventDefault();
        startEdit(at.i, at.k, e.key);
        return;
      }
    }
    switch (e.key) {
      case 'ArrowDown':
        move(at.i + 1, at.k);
        break;
      case 'ArrowUp':
        move(at.i - 1, at.k);
        break;
      case 'ArrowLeft':
        if (p.show.length === 1 && p.onStep) p.onStep(-1);
        else move(at.i, at.k - 1);
        break;
      case 'ArrowRight':
        if (p.show.length === 1 && p.onStep) p.onStep(1);
        else move(at.i, at.k + 1);
        break;
      case 'Enter':
      case 'F2':
      case ' ':
        if (e.key !== ' ' || spec?.kind === 'bool') startEdit(at.i, at.k, e.key === ' ' ? ' ' : undefined);
        break;
      default:
        return;
    }
    e.preventDefault();
  };

  const head = (r: number) => (r < A ? `New row ${r + 1}` : `Row ${p.first + r - A}`);

  return (
    <div className="db-rec-wrap">
      <div className="db-rec-bar">
        <div className="db-seg" role="group" aria-label="Rows as">
          <button type="button" onClick={p.onGrid}>
            Grid
          </button>
          <button type="button" className="is-on" aria-pressed="true">
            Record
          </button>
        </div>
        <span className="db-tbar-meta">{p.show.length === 1 ? head(p.show[0]) : `${p.show.length} rows picked`}</span>
        <span className="db-spacer" />
        {p.onStep && (
          <>
            <Button size="sm" variant="ghost" iconOnly icon="chevronLeft" aria-label="Previous row" onClick={() => p.onStep?.(-1)} />
            {p.where && <span className="db-tbar-meta tabular">{p.where}</span>}
            <Button size="sm" variant="ghost" iconOnly icon="chevronRight" aria-label="Next row" onClick={() => p.onStep?.(1)} />
          </>
        )}
      </div>
      <div className="db-rec" ref={box} tabIndex={0} role="grid" aria-label={p.label} onKeyDown={onKey}>
        <table>
          <thead>
            <tr>
              <th className="db-rec-col">Column</th>
              {p.show.map((r) => (
                <th key={r} className={r < A ? 'is-new' : p.deleted.has(r - A) ? 'is-del' : ''}>
                  {head(r)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {p.columns.map((c, i) => (
              <tr key={c.name}>
                <th className="db-rec-col" scope="row">
                  <span className="db-rec-name">{c.name}</span>
                  {c.sub && <span className="db-grid-th-sub">{c.sub}</span>}
                </th>
                {p.show.map((r, k) => {
                  const v = valueAt(r, i);
                  const isAdded = r < A;
                  const del = !isAdded && p.deleted.has(r - A);
                  const isEdited = !isAdded && !!p.edits.get(r - A) && c.name in p.edits.get(r - A)!;
                  const unset = isAdded && !(c.name in p.added[r]);
                  const isCur = at.i === i && at.k === k;
                  const label = `${c.name}, ${head(r).toLowerCase()}`;
                  if (editing && editing.i === i && editing.k === k && c.spec)
                    return (
                      <td key={r} className="db-grid-td is-editing">
                        <CellEditor spec={c.spec} initial={v} typed={editing.typed} fk={c.fkSource} label={label} onDone={done} />
                      </td>
                    );
                  const bad = c.spec && (isEdited || (isAdded && !unset)) ? checkValue(c.spec, v) : null;
                  const click = { onMouseDown: (e: React.MouseEvent) => (e.preventDefault(), box.current?.focus(), setCur({ i, k })), onDoubleClick: () => startEdit(i, k) };
                  if (c.spec?.kind === 'bool' && v !== null && v !== undefined && !unset) {
                    const b = boolOf(v);
                    return (
                      <td key={r} role="gridcell" className={`db-grid-td k-bool ${isEdited ? 'is-edited' : ''} ${isCur ? 'is-cur' : ''} ${del ? 'is-del' : ''}`} {...click}>
                        <button type="button" className={`db-bool ${b ? 'is-on' : ''}`} role="checkbox" aria-checked={!!b} aria-label={label} tabIndex={-1} disabled={!canEdit(r, i)} onClick={() => startEdit(i, k, ' ')} />
                      </td>
                    );
                  }
                  const { kind, content } = cellBody(v, c, { unset, isNew: isAdded, label });
                  const text = cellText(v);
                  return (
                    <td
                      key={r}
                      role="gridcell"
                      aria-label={label}
                      aria-invalid={bad ? true : undefined}
                      title={bad ?? (text.length > 60 ? text.slice(0, 2000) : undefined)}
                      className={`db-grid-td k-${kind} ${isEdited ? 'is-edited' : ''} ${isCur ? 'is-cur' : ''} ${bad ? 'is-bad' : ''} ${del ? 'is-del' : ''}`}
                      {...click}
                    >
                      {content}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
