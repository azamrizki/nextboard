// Staging part of a file in the Git tab (Local Changes): the line diff between two versions of a
// file, cut into hunks, and the text that takes only the chosen lines of it. The hub stages a
// part of a file by taking the index's new text whole (POST …/git/stage with `text`, docs/API-
// studio.md §3.2), so every action here is a text built from the two sides:
//   stage lines    index ← applyLines(index, worktree, chosen)
//   unstage lines  index ← applyLines(HEAD, index, not chosen)
//   discard lines  file  ← applyLines(index, worktree, not chosen)
// Pure, so tests can read it.

export type LineKind = 'ctx' | 'add' | 'del';

export interface DiffLine {
  /** Its place in the whole diff, from 0: what a selection keeps. */
  id: number;
  kind: LineKind;
  text: string;
  /** Line number on the old side (ctx, del), from 1. */
  old?: number;
  /** Line number on the new side (ctx, add), from 1. */
  new?: number;
}

export interface Hunk {
  id: number;
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  lines: DiffLine[];
}

export interface LineDiff {
  /** Every line of both sides, in order. */
  lines: DiffLine[];
  hunks: Hunk[];
}

/** Past this many differences, the middle of the file is one change (a rewrite, not worth the time). */
const MAX_D = 4000;

/** The lines of a text: a last empty one when it ends with a newline, so a join gives it back. */
export const splitLines = (text: string): string[] => text.split('\n');

/** The steps from a to b: 0 keep, 1 add (from b), -1 delete (from a), as Myers' shortest edit script. */
function editScript(a: string[], b: string[]): number[] {
  let pre = 0;
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++;
  let suf = 0;
  while (suf < a.length - pre && suf < b.length - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++;
  const A = a.slice(pre, a.length - suf);
  const B = b.slice(pre, b.length - suf);
  const mid = middle(A, B);
  return [...Array<number>(pre).fill(0), ...mid, ...Array<number>(suf).fill(0)];
}

function middle(a: string[], b: string[]): number[] {
  const n = a.length;
  const m = b.length;
  if (!n) return Array<number>(m).fill(1);
  if (!m) return Array<number>(n).fill(-1);
  const max = Math.min(n + m, MAX_D);
  const off = max + 1;
  let v = new Int32Array(2 * max + 3);
  const trace: Int32Array[] = [];
  let found = -1;
  for (let d = 0; d <= max && found < 0; d++) {
    trace.push(v.slice());
    const next = v.slice();
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[off + k - 1] < v[off + k + 1]) ? v[off + k + 1] : v[off + k - 1] + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x++;
        y++;
      }
      next[off + k] = x;
      if (x >= n && y >= m) {
        found = d;
        break;
      }
    }
    v = next;
  }
  if (found < 0) return [...Array<number>(n).fill(-1), ...Array<number>(m).fill(1)];
  // walk back through the saved rows
  const out: number[] = [];
  let x = n;
  let y = m;
  for (let d = found; d > 0; d--) {
    const pv = trace[d];
    const k = x - y;
    const down = k === -d || (k !== d && pv[off + k - 1] < pv[off + k + 1]);
    const pk = down ? k + 1 : k - 1;
    const px = pv[off + pk];
    const py = px - pk;
    while (x > px + (down ? 0 : 1) && y > py + (down ? 1 : 0)) {
      out.push(0);
      x--;
      y--;
    }
    out.push(down ? 1 : -1);
    if (down) y--;
    else x--;
  }
  while (x > 0 && y > 0) {
    out.push(0);
    x--;
    y--;
  }
  return out.reverse();
}

/** The diff of two texts, line by line, with its hunks (`context` unchanged lines around each change). */
export function lineDiff(before: string, after: string, context = 3): LineDiff {
  const a = splitLines(before);
  const b = splitLines(after);
  const lines: DiffLine[] = [];
  let i = 0;
  let j = 0;
  for (const op of editScript(a, b)) {
    const id = lines.length;
    if (op === 0) lines.push({ id, kind: 'ctx', text: a[i++], old: i, new: ++j });
    else if (op === -1) lines.push({ id, kind: 'del', text: a[i++], old: i });
    else lines.push({ id, kind: 'add', text: b[j++], new: j });
  }
  return { lines, hunks: cutHunks(lines, context) };
}

function cutHunks(lines: DiffLine[], context: number): Hunk[] {
  const changed = lines.flatMap((l, i) => (l.kind === 'ctx' ? [] : [i]));
  const hunks: Hunk[] = [];
  let k = 0;
  while (k < changed.length) {
    let from = Math.max(0, changed[k] - context);
    let to = Math.min(lines.length - 1, changed[k] + context);
    k++;
    while (k < changed.length && changed[k] - context <= to + 1) {
      to = Math.min(lines.length - 1, changed[k] + context);
      k++;
    }
    const part = lines.slice(from, to + 1);
    // the line numbers of each side at the hunk's start (a side with no lines: the one before)
    const oldFirst = part.find((l) => l.old !== undefined)?.old;
    const newFirst = part.find((l) => l.new !== undefined)?.new;
    const oldLines = part.filter((l) => l.kind !== 'add').length;
    const newLines = part.filter((l) => l.kind !== 'del').length;
    const before = lines.slice(0, from);
    const oldStart = oldFirst ?? before.filter((l) => l.kind !== 'add').length;
    const newStart = newFirst ?? before.filter((l) => l.kind !== 'del').length;
    hunks.push({ id: hunks.length, oldStart, oldLines, newStart, newLines, lines: part });
    from = to + 1;
  }
  return hunks;
}

/** "@@ -12,7 +12,9 @@", as git writes a hunk's head. */
export const hunkHeader = (h: Hunk) => `@@ -${h.oldStart},${h.oldLines} +${h.newStart},${h.newLines} @@`;

/**
 * The old side with only the chosen changes of the diff in it: a chosen added line comes in, a
 * chosen deleted line goes; every other line stays as the old side has it.
 */
export function applyLines(diff: LineDiff, chosen: (l: DiffLine) => boolean): string {
  const out: string[] = [];
  for (const l of diff.lines) {
    if (l.kind === 'ctx') out.push(l.text);
    else if (l.kind === 'del' ? !chosen(l) : chosen(l)) out.push(l.text);
  }
  return out.join('\n');
}

/** The changed lines of a diff (adds and deletes), by id. */
export const changedIds = (lines: readonly DiffLine[]): number[] => lines.flatMap((l) => (l.kind === 'ctx' ? [] : [l.id]));

/** A range picked with Shift: the changed lines between two ids, both included. */
export function rangeIds(diff: LineDiff, from: number, to: number): number[] {
  const [lo, hi] = from <= to ? [from, to] : [to, from];
  return changedIds(diff.lines.slice(lo, hi + 1));
}
