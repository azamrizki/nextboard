// A grid's columns as the owner left them (mockup db-table-editor, sections 3 and 9): the widths
// dragged at the header's edge, the columns hidden and the ones pinned to the left, kept per table
// in this browser.

import { useCallback, useEffect, useState } from 'react';

export interface GridLayout {
  widths: Record<string, number>;
  hidden: string[];
  pinned: string[];
}

export const EMPTY_LAYOUT: GridLayout = { widths: {}, hidden: [], pinned: [] };

const storeKey = (key: string) => `nb.db.grid.${key}`;

export function loadLayout(key: string | undefined): GridLayout {
  if (!key) return EMPTY_LAYOUT;
  try {
    const v = JSON.parse(localStorage.getItem(storeKey(key)) ?? 'null') as Partial<GridLayout> | null;
    if (!v || typeof v !== 'object') return EMPTY_LAYOUT;
    const names = (a: unknown) => (Array.isArray(a) ? a.filter((x): x is string => typeof x === 'string') : []);
    const widths: Record<string, number> = {};
    for (const [k, w] of Object.entries(v.widths ?? {})) if (typeof w === 'number' && w >= 40 && w <= 2000) widths[k] = Math.round(w);
    return { widths, hidden: names(v.hidden), pinned: names(v.pinned) };
  } catch {
    return EMPTY_LAYOUT;
  }
}

function saveLayout(key: string, l: GridLayout) {
  try {
    if (!Object.keys(l.widths).length && !l.hidden.length && !l.pinned.length) localStorage.removeItem(storeKey(key));
    else localStorage.setItem(storeKey(key), JSON.stringify(l));
  } catch {
    /* storage blocked: the layout lives until the page goes */
  }
}

/** The order the grid draws its columns in: pinned first, hidden left out; indexes into names. */
export function visibleOrder(names: string[], l: GridLayout): number[] {
  const hidden = new Set(l.hidden);
  const pinned = new Set(l.pinned);
  const idx = names.map((_, i) => i).filter((i) => !hidden.has(names[i]));
  // a grid keeps at least one column
  if (!idx.length && names.length) idx.push(0);
  return [...idx.filter((i) => pinned.has(names[i])), ...idx.filter((i) => !pinned.has(names[i]))];
}

export function useGridLayout(key: string | undefined): [GridLayout, (f: (l: GridLayout) => GridLayout) => void] {
  const [layout, setLayout] = useState(() => loadLayout(key));
  useEffect(() => setLayout(loadLayout(key)), [key]);
  const update = useCallback(
    (f: (l: GridLayout) => GridLayout) =>
      setLayout((l) => {
        const next = f(l);
        if (key) saveLayout(key, next);
        return next;
      }),
    [key],
  );
  return [layout, update];
}
