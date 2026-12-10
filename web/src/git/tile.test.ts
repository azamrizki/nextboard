import { describe, expect, it } from 'vitest';
import type { GitCommit, GitFile } from '../studio/types';
import { miniGraph, operationOf, operationWord, shortAgo, splitConflicts, tabViewOf } from './tile';

const c = (hash: string, parents: string[] = []): GitCommit => ({ hash, short: hash, subject: hash, author: 'me', at: '', pushed: true, parents });
const f = (path: string, status: string): GitFile => ({ path, status, index: '', worktree: '', added: 0, deleted: 0, binary: false });

describe('git tile', () => {
  it('opens the view that fits: conflicts, then changes, else all', () => {
    expect(tabViewOf(null)).toBe('all');
    expect(tabViewOf({ merging: false, conflicts: 0, changed: 0, files: [] })).toBe('all');
    expect(tabViewOf({ merging: false, conflicts: 0, changed: 3, files: null })).toBe('changes');
    expect(tabViewOf({ merging: false, conflicts: 0, files: [f('a', 'modified')] })).toBe('changes');
    expect(tabViewOf({ merging: true, conflicts: 2, changed: 7, files: [] })).toBe('conflicts');
    expect(tabViewOf({ merging: false, operation: 'rebase', conflicts: 1, changed: 1, files: [] })).toBe('conflicts');
    // a merge whose conflicts are resolved has changes to commit
    expect(tabViewOf({ merging: true, conflicts: 0, changed: 2, files: [] })).toBe('changes');
  });

  it('names what is under way', () => {
    expect(operationOf(null)).toBe('');
    expect(operationOf({ merging: false })).toBe('');
    expect(operationOf({ merging: true })).toBe('merge');
    expect(operationOf({ merging: true, operation: 'cherry-pick' })).toBe('cherry-pick');
    expect(operationWord('merge')).toBe('Merging');
    expect(operationWord('rebase')).toBe('Rebasing');
    expect(operationWord('bisect')).toBe('Bisect under way');
    expect(operationWord('')).toBe('');
  });

  it('splits conflicts from files merged cleanly', () => {
    const { conflicts, clean } = splitConflicts([f('a', 'conflict'), f('b', 'modified'), f('c', 'conflict'), f('d', 'added')]);
    expect(conflicts.map((x) => x.path)).toEqual(['a', 'c']);
    expect(clean.map((x) => x.path)).toEqual(['b', 'd']);
  });

  it('lays out the last commits on their lanes', () => {
    // m merges b into a; both go back to r
    const list = [c('m', ['a', 'b']), c('a', ['r']), c('b', ['r']), c('r', ['q']), c('q', ['p']), c('p', ['o']), c('o', [])];
    const g = miniGraph(list, 6);
    expect(g.commits.map((x) => x.hash)).toEqual(['m', 'a', 'b', 'r', 'q', 'p']);
    expect(g.rows).toHaveLength(6);
    expect(g.lanes).toBe(2);
    expect(g.rows[0]).toMatchObject({ lane: 0, below: [{ lane: 0 }, { lane: 1 }] });
    expect(g.rows[2].lane).toBe(1);
    // b's line joins the lane that waits for r
    expect(g.rows[2].below.map((l) => l.lane)).toEqual([0]);
    expect(g.rows[3].lane).toBe(0);
    // the last row's line runs on to an older commit
    expect(g.rows[5].below).toEqual([{ lane: 0, color: g.rows[5].color }]);
  });

  it('keeps the lanes to a few', () => {
    // an octopus merge of five branches
    const list = [c('m', ['a', 'b', 'c', 'd', 'e']), c('a'), c('b'), c('c'), c('d'), c('e')];
    const g = miniGraph(list, 6, 3);
    expect(g.lanes).toBe(3);
    for (const r of g.rows) for (const l of [r, ...r.through, ...r.above, ...r.below]) expect(l.lane).toBeLessThan(3);
    expect(miniGraph([]).lanes).toBe(1);
  });

  it('says when in a narrow column', () => {
    const now = Date.parse('2026-12-10T12:00:00Z');
    expect(shortAgo('2026-12-10T11:59:30Z', now)).toBe('now');
    expect(shortAgo('2026-12-10T11:48:00Z', now)).toBe('12m');
    expect(shortAgo('2026-12-10T09:00:00Z', now)).toBe('3h');
    expect(shortAgo('2026-12-08T12:00:00Z', now)).toBe('2d');
    expect(shortAgo('2026-08-10T12:00:00Z', now)).toBe('4mo');
    expect(shortAgo('bad', now)).toBe('');
  });
});
