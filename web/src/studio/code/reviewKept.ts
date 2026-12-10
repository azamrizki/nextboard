// What commits kept in review (docs/API-studio.md §7.10): grouped by commit, and the notice.

import type { ReviewKept } from '../types';

export const shortCommit = (hash: string) => hash.slice(0, 7);

/** One commit's kept files, newest commit first. */
export interface KeptGroup {
  commit: string;
  files: ReviewKept[];
}

/** Whole files kept by commit (a partly committed one stays pending, so it shows there). */
export function keptGroups(kept: ReviewKept[] | undefined): KeptGroup[] {
  const out: KeptGroup[] = [];
  for (const k of kept ?? []) {
    if (k.partial) continue;
    const g = out.find((x) => x.commit === k.commit);
    if (g) g.files.push(k);
    else out.push({ commit: k.commit, files: [k] });
  }
  return out;
}

/** The latest partial keep of a pending file of one agent, for its "1 of 3 left" mark. */
export function partialOf(kept: ReviewKept[] | undefined, session: string, path: string): ReviewKept | undefined {
  return kept?.find((k) => k.partial && k.sessionId === session && k.path === path);
}

/** "1 of 3 left", or "" when the counts are unknown. */
export function leftLabel(k: ReviewKept): string {
  return k.hunks && k.left !== undefined && k.left < k.hunks ? `${k.left} of ${k.hunks} left` : '';
}

const files = (n: number) => (n === 1 ? '1 file' : `${n} files`);

/** The notice after a commit kept files: a title, and a line about the partly committed ones. */
export function keptNotice(commit: string, full: string[], partial: string[]): { title: string; text: string } {
  const c = shortCommit(commit);
  const name = (p: string) => p.slice(p.lastIndexOf('/') + 1);
  const title = full.length ? `Commit ${c}: ${files(full.length)} kept in review` : `Commit ${c}: part of ${files(partial.length)} kept in review`;
  let text = '';
  if (partial.length === 1) text = `${name(partial[0])} was partly committed: the rest is still for review.`;
  else if (partial.length > 1) text = `${files(partial.length)} were partly committed: the rest is still for review.`;
  return { title, text };
}
