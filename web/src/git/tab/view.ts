// The Git tab of the Code view (a client like Fork, docs/API-studio.md §3.9): what a tab of it
// names, and how a saved tab of the old Commit graph reads as one. Pure, so tests can read it.

/** What the Git tab shows on the left: Local Changes, All Commits, or the files in conflict. */
export type GitTabShow = 'changes' | 'all' | 'conflicts';

export const GIT_TAB_SHOWS: readonly GitTabShow[] = ['changes', 'all', 'conflicts'];

/** The id of the Git tab: one per view of a project (its part and repository are picked inside). */
export const GIT_TAB_ID = 'git';

/** A Git tab as a tab's view names it: part id, repository below the part folder ("" = its own). */
export interface GitTabView {
  kind: 'git';
  part?: string;
  repo?: string;
  show?: GitTabShow;
  /** Bumped each time the tab is asked for again, so a tab already open follows the new part, repo and show. */
  tick?: number;
}

const str = (v: unknown) => (typeof v === 'string' ? v : undefined);

/**
 * A saved or asked-for view as the Git tab: the Git tab itself, or the Commit graph it replaced
 * ("graph", which opens on All Commits); anything else is no Git tab (null).
 */
export function asGitView(v: unknown): GitTabView | null {
  if (!v || typeof v !== 'object') return null;
  const o = v as Record<string, unknown>;
  if (o.kind === 'graph') return { kind: 'git', ...(str(o.part) ? { part: str(o.part) } : {}), show: 'all' };
  if (o.kind !== 'git') return null;
  const show = GIT_TAB_SHOWS.find((s) => s === o.show);
  return { kind: 'git', ...(str(o.part) ? { part: str(o.part) } : {}), ...(str(o.repo) ? { repo: str(o.repo) } : {}), ...(show ? { show } : {}) };
}

/** A saved tab id of the Git tab, or of the Commit graph it replaced ("graph:<part>"), is the Git tab's. */
export const isGitTabId = (id: string) => id === GIT_TAB_ID || id.startsWith('graph:');
