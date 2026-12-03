// Several files and folders at once in the file tree (Explorer.tsx): which rows a Shift+click or
// Shift+arrow takes, which of the chosen move together, and where they may be dropped.

import { keyUnder, parentKey, type FileKey } from './paths';

/** The rows from `anchor` to `to`, both in, in the tree's order; just `to` when the anchor is not shown. */
export function rangeOf(visible: FileKey[], anchor: FileKey | null, to: FileKey): FileKey[] {
  const a = anchor ? visible.indexOf(anchor) : -1;
  const b = visible.indexOf(to);
  if (b < 0) return [];
  if (a < 0) return [to];
  return visible.slice(Math.min(a, b), Math.max(a, b) + 1);
}

/** The chosen that are not inside another chosen folder: a folder goes with what it holds. */
export function topLevel(keys: FileKey[]): FileKey[] {
  const set = [...new Set(keys)];
  return set.filter((k) => !set.some((o) => o !== k && keyUnder(k, o)));
}

/**
 * What of `sources` can go into `dir`: not what is there already, not a folder into itself or
 * what it holds, nothing `fixed` (a part's own folder).
 */
export function movable(sources: FileKey[], dir: FileKey, fixed: (k: FileKey) => boolean): FileKey[] {
  return topLevel(sources).filter((k) => !fixed(k) && parentKey(k) !== dir && !keyUnder(dir, k));
}

/** The drag's data: the paths as JSON, the first one as before (the editor area takes one file). */
export const DRAG_PATHS = 'application/x-nextboard-paths';
export const DRAG_PATH = 'application/x-nextboard-path';

export function readDragPaths(dt: DataTransfer, asKey: (s: string) => FileKey | null): FileKey[] {
  const raw = dt.getData(DRAG_PATHS);
  if (raw) {
    try {
      const list = JSON.parse(raw) as unknown;
      if (Array.isArray(list)) return list.flatMap((s) => (typeof s === 'string' && asKey(s) ? [asKey(s)!] : []));
    } catch {
      /* the single path below */
    }
  }
  const one = asKey(dt.getData(DRAG_PATH));
  return one ? [one] : [];
}
