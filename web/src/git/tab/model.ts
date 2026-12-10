// What the Git tab works out from the hub's answers: the search box as /log filters, the words of an
// operation under way, the branch picked for Merge and Rebase. Pure, so tests can read it.

import type { GitLogFilter, GitOpStatus, GitRefs } from '../../studio/api';

/** What the search box looks in: each is one /log filter (docs/API-studio.md §3.2). */
export type SearchField = 'message' | 'author' | 'sha' | 'path' | 'content';

export const SEARCH_FIELDS: { id: SearchField; label: string; hint: string }[] = [
  { id: 'message', label: 'Message', hint: 'Text in the commit message' },
  { id: 'author', label: 'Author', hint: 'Name or email of the author' },
  { id: 'sha', label: 'SHA', hint: 'The start of a commit hash' },
  { id: 'path', label: 'Path', hint: 'Commits that changed this file or folder' },
  { id: 'content', label: 'Content', hint: 'Commits that add or remove this text' },
];

const PARAM: Record<SearchField, keyof GitLogFilter> = { message: 'q', author: 'author', sha: 'sha', path: 'path', content: 'pickaxe' };

/** The /log filter of a search: none for empty text; a hash that is too short or not hex is none either (the hub would refuse it). */
export function searchFilter(field: SearchField, text: string): GitLogFilter {
  const t = text.trim();
  if (!t || /[\r\n]/.test(t)) return {};
  if (field === 'sha' && !/^[0-9a-f]{4,64}$/i.test(t)) return {};
  return { [PARAM[field]]: t };
}

export const hasFilter = (f: GitLogFilter) => Object.values(f).some((v) => !!v);

const OPERATION: Record<string, string> = { merge: 'Merge', rebase: 'Rebase', 'cherry-pick': 'Cherry-pick', revert: 'Revert' };

/** "Rebase in progress (step 2 of 5)": the banner over Local Changes. */
export function operationTitle(st: Pick<GitOpStatus, 'operation' | 'step' | 'steps'>): string {
  if (!st.operation) return '';
  const name = OPERATION[st.operation] ?? st.operation;
  const step = st.operation === 'rebase' && st.step && st.steps ? ` (step ${st.step} of ${st.steps})` : '';
  return `${name} in progress${step}`;
}

/** Every branch Merge and Rebase can take: the local ones but the current, then the remote ones. */
export function otherBranches(refs: GitRefs | null): string[] {
  if (!refs) return [];
  const local = (refs.branches ?? []).filter((b) => !b.current).map((b) => b.name);
  const remote = (refs.remotes ?? []).flatMap((r) => (r.branches ?? []).filter((b) => b.name !== 'HEAD').map((b) => b.ref));
  return [...local, ...remote];
}

/** "origin/feature/x" → the remote and the branch on it; null when no remote has that prefix. */
export function splitRemoteRef(ref: string, remotes: readonly string[]): { remote: string; name: string } | null {
  const remote = [...remotes].sort((a, b) => b.length - a.length).find((r) => ref.startsWith(`${r}/`));
  return remote ? { remote, name: ref.slice(remote.length + 1) } : null;
}

/** The local name a remote branch is checked out as: "origin/feature/x" → "feature/x". */
export const trackingName = (ref: string, remotes: readonly string[]) => splitRemoteRef(ref, remotes)?.name ?? ref;

/** The git command a merge runs, as the Merge dialog shows it. */
export function mergeCommand(from: string, strategy: 'default' | 'noff' | 'squash'): string {
  return `git merge ${strategy === 'noff' ? '--no-ff ' : strategy === 'squash' ? '--squash ' : ''}${from}`;
}

/** Initials for an avatar: "Aruna Putri" → "A". */
export const initial = (name: string) => name.trim().charAt(0).toUpperCase() || '?';

/** A stable colour (0–7, the lane colours) for a name. */
export function nameColor(name: string): number {
  let n = 0;
  for (const ch of name) n = (n * 31 + ch.charCodeAt(0)) >>> 0;
  return n % 8;
}
