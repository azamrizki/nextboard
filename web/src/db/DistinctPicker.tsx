// A column's distinct values with their counts, to pick some (the header menu's "Pick from
// distinct values", as DBeaver has it). Inline: the caller puts it in its own popover.

import { useEffect, useMemo, useRef, useState } from 'react';
import { errorMessage } from '../api';
import { Button } from '../components/Button';
import { dbApi } from './api';
import { cellText, pillTone } from './DataGrid';
import type { DistinctValue, Filter } from './types';

// a value as a set key: NULL apart from the text "NULL"
const keyOf = (v: string | null) => (v === null ? '\0' : `=${v}`);
const textOf = (d: DistinctValue) => (d.value === null ? null : cellText(d.value));

export function DistinctPicker(p: {
  connId: string;
  request: { database?: string; schema: string; table: string; column: string; filters?: Filter[]; where?: string };
  /** an enum's values show as pills */
  pills?: boolean;
  /** the values already chosen (a filter's), as text; null is NULL */
  chosen?: (string | null)[];
  onApply: (values: (string | null)[]) => void;
  onCancel: () => void;
}) {
  const [search, setSearch] = useState('');
  const [q, setQ] = useState('');
  const [page, setPage] = useState<{ values: DistinctValue[]; more: boolean } | null>(null);
  const [busy, setBusy] = useState(true);
  const [err, setErr] = useState('');
  // chosen values stay chosen while a search hides them
  const [chosen, setChosen] = useState(() => new Map((p.chosen ?? []).map((v) => [keyOf(v), v])));
  const all = useRef<HTMLInputElement>(null);
  const rq = JSON.stringify(p.request);

  useEffect(() => {
    const t = setTimeout(() => setQ(search.trim()), 250);
    return () => clearTimeout(t);
  }, [search]);

  useEffect(() => {
    let live = true;
    setBusy(true);
    setErr('');
    dbApi
      .distinct(p.connId, { ...(JSON.parse(rq) as typeof p.request), search: q || undefined })
      .then((r) => live && setPage({ values: r.values ?? [], more: r.more }))
      .catch((e: unknown) => live && setErr(errorMessage(e)))
      .finally(() => live && setBusy(false));
    return () => {
      live = false;
    };
  }, [p.connId, rq, q]);

  const shown = useMemo(() => (page?.values ?? []).map((d) => ({ d, text: textOf(d), key: keyOf(textOf(d)) })), [page]);
  const onShown = shown.filter((s) => chosen.has(s.key)).length;
  const allOn = shown.length > 0 && onShown === shown.length;

  useEffect(() => {
    if (all.current) all.current.indeterminate = onShown > 0 && !allOn;
  }, [onShown, allOn]);

  const toggle = (key: string, v: string | null) =>
    setChosen((m) => {
      const n = new Map(m);
      if (n.has(key)) n.delete(key);
      else n.set(key, v);
      return n;
    });
  const toggleAll = () =>
    setChosen((m) => {
      const n = new Map(m);
      for (const s of shown) {
        if (allOn) n.delete(s.key);
        else n.set(s.key, s.text);
      }
      return n;
    });

  const count = page?.values.length ?? 0;
  return (
    <div
      className="db-distinct"
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          p.onCancel();
        }
      }}
    >
      <div className="db-distinct-search">
        <input
          className="db-distinct-in"
          type="search"
          aria-label="Search values"
          placeholder="Search values"
          value={search}
          autoFocus
          spellCheck={false}
          onChange={(e) => setSearch(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') e.preventDefault();
          }}
        />
        {busy && <span className="spinner" aria-label="Loading" />}
      </div>
      {err && (
        <div className="db-distinct-err" role="alert">
          {err}
        </div>
      )}
      <div className="db-distinct-list">
        {shown.length > 0 && (
          <label className="db-distinct-row db-distinct-all">
            <input ref={all} type="checkbox" checked={allOn} onChange={toggleAll} />
            <span className="db-distinct-v">Select all shown</span>
          </label>
        )}
        {shown.map(({ d, text, key }) => (
          <label key={key} className="db-distinct-row">
            <input type="checkbox" checked={chosen.has(key)} onChange={() => toggle(key, text)} />
            <span className="db-distinct-v" title={text ?? 'NULL'}>
              {text === null ? (
                <i className="db-distinct-null">NULL</i>
              ) : p.pills ? (
                <span className={`db-pill tone-${pillTone(text)}`}>{text}</span>
              ) : (
                text
              )}
            </span>
            <span className="db-distinct-n">{d.count.toLocaleString()}</span>
          </label>
        ))}
        {page && !busy && !err && shown.length === 0 && <div className="db-distinct-none">No values</div>}
      </div>
      <div className="db-distinct-foot">
        <span className="db-distinct-note">{page ? (page.more ? `Top ${count.toLocaleString()} values` : `${count.toLocaleString()} ${count === 1 ? 'value' : 'values'}`) : ''}</span>
        <Button size="sm" variant="ghost" onClick={p.onCancel}>
          Cancel
        </Button>
        <Button size="sm" variant="primary" disabled={chosen.size === 0} onClick={() => p.onApply([...chosen.values()])}>
          Apply
        </Button>
      </div>
    </div>
  );
}
