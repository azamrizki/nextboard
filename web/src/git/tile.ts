// What the Git tile on the board shows, kept pure so tests can read it: which view of the Code
// view's Git tab it opens, the words of a merge or rebase under way, its files split into
// conflicts and the rest, and the mini graph of the last commits.

import { layoutGraph, type GraphRow } from '../studio/code/commitGraph';
import type { GitCommit, GitFile, GitStatus } from '../studio/types';

/** The commits the tile's graph shows. */
export const TILE_COMMITS = 6;

export type GitTabView = 'changes' | 'all' | 'conflicts';

/** What is under way and can be aborted: the hub's word, or a merge when it only says merging. */
export function operationOf(st: Pick<GitStatus, 'merging' | 'operation'> | null | undefined): string {
  if (!st) return '';
  return st.operation || (st.merging ? 'merge' : '');
}

const OP_WORD: Record<string, string> = { merge: 'Merging', rebase: 'Rebasing', 'cherry-pick': 'Cherry-picking', revert: 'Reverting' };

/** "Merging", "Rebasing"…: the banner's first word. */
export function operationWord(op: string): string {
  return OP_WORD[op] ?? (op ? `${op[0].toUpperCase()}${op.slice(1)} under way` : '');
}

/** The Git tab's view that fits what the tile shows: conflicts first, then changes, else the history. */
export function tabViewOf(st: Pick<GitStatus, 'merging' | 'operation' | 'conflicts' | 'changed' | 'files'> | null | undefined): GitTabView {
  if (!st) return 'all';
  if (operationOf(st) && st.conflicts > 0) return 'conflicts';
  return (st.changed ?? st.files?.length ?? 0) > 0 ? 'changes' : 'all';
}

/** The files of a repository with a conflict, and the rest (merged cleanly, during a merge). */
export function splitConflicts(files: GitFile[]): { conflicts: GitFile[]; clean: GitFile[] } {
  const conflicts: GitFile[] = [];
  const clean: GitFile[] = [];
  for (const f of files) (f.status === 'conflict' ? conflicts : clean).push(f);
  return { conflicts, clean };
}

export interface MiniGraph {
  commits: GitCommit[];
  rows: GraphRow[];
  lanes: number;
}

/**
 * The last commits on their lanes, as the history graph draws them: a line that goes on past the
 * last row (to an older commit) runs to the bottom of the graph. At most maxLanes lanes are drawn;
 * a commit on a lane further out sits on the last one.
 */
export function miniGraph(commits: GitCommit[], count = TILE_COMMITS, maxLanes = 4): MiniGraph {
  const shown = commits.slice(0, count);
  const { rows, lanes } = layoutGraph(shown);
  const cap = Math.max(1, maxLanes);
  const clampLane = <T extends { lane: number }>(l: T): T => (l.lane < cap ? l : { ...l, lane: cap - 1 });
  return {
    commits: shown,
    rows: rows.map((r) => ({
      ...clampLane(r),
      through: r.through.map(clampLane),
      above: r.above.map(clampLane),
      below: r.below.map(clampLane),
    })),
    lanes: Math.min(cap, Math.max(1, lanes)),
  };
}

/** "5m", "3h", "2d", "4mo": the narrow column of the tile's commits (the full date is in its tooltip). */
export function shortAgo(iso: string, now = Date.now()): string {
  const s = (now - new Date(iso).getTime()) / 1000;
  if (Number.isNaN(s)) return '';
  if (s < 60) return 'now';
  if (s < 3600) return `${Math.round(s / 60)}m`;
  if (s < 86400) return `${Math.round(s / 3600)}h`;
  if (s < 30 * 86400) return `${Math.round(s / 86400)}d`;
  if (s < 365 * 86400) return `${Math.round(s / (30 * 86400))}mo`;
  return `${Math.round(s / (365 * 86400))}y`;
}
