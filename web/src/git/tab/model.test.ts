import { describe, expect, it } from 'vitest';
import { logFilterQuery, type GitRefs } from '../../studio/api';
import { readState } from '../../studio/code/persist';
import { hasFilter, mergeCommand, operationTitle, otherBranches, searchFilter, splitRemoteRef, trackingName } from './model';
import { asGitView, isGitTabId } from './view';

describe('searchFilter', () => {
  it('maps each field to its /log parameter', () => {
    expect(searchFilter('message', ' fix login ')).toEqual({ q: 'fix login' });
    expect(searchFilter('author', 'aruna')).toEqual({ author: 'aruna' });
    expect(searchFilter('path', 'src/a.ts')).toEqual({ path: 'src/a.ts' });
    expect(searchFilter('content', 'MAX_COMMITS')).toEqual({ pickaxe: 'MAX_COMMITS' });
    expect(searchFilter('sha', '7d20e9b')).toEqual({ sha: '7d20e9b' });
  });

  it('gives no filter for text the hub would refuse', () => {
    expect(searchFilter('message', '  ')).toEqual({});
    expect(searchFilter('sha', 'abc')).toEqual({});
    expect(searchFilter('sha', 'xyz123')).toEqual({});
    expect(searchFilter('message', 'a\nb')).toEqual({});
    expect(hasFilter({})).toBe(false);
    expect(hasFilter({ q: 'x' })).toBe(true);
  });

  it('becomes a query string with only the filled fields', () => {
    expect(logFilterQuery({ q: 'a b', author: '', sha: ' ' })).toBe('q=a%20b');
    expect(logFilterQuery({ path: 'src/x.ts', pickaxe: 'y' })).toBe('path=src%2Fx.ts&pickaxe=y');
  });
});

describe('operationTitle', () => {
  it('says how far a rebase is', () => {
    expect(operationTitle({ operation: 'rebase', step: 2, steps: 5 })).toBe('Rebase in progress (step 2 of 5)');
    expect(operationTitle({ operation: 'merge' })).toBe('Merge in progress');
    expect(operationTitle({})).toBe('');
  });
});

describe('branches', () => {
  const refs: GitRefs = {
    head: 'main',
    branches: [
      { name: 'main', sha: '1', current: true, ahead: 0, behind: 0 },
      { name: 'feature/x', sha: '2', current: false, ahead: 0, behind: 0 },
    ],
    remotes: [
      { name: 'origin', fetchUrl: '', pushUrl: '', branches: [{ name: 'main', ref: 'origin/main', sha: '1' }, { name: 'HEAD', ref: 'origin/HEAD', sha: '1' }] },
      { name: 'origin-2', fetchUrl: '', pushUrl: '', branches: [{ name: 'fix/y', ref: 'origin-2/fix/y', sha: '3' }] },
    ],
    tags: [],
    stashes: [],
    submodules: [],
    worktrees: [],
    truncated: false,
  };

  it('lists what Merge and Rebase can take', () => {
    expect(otherBranches(refs)).toEqual(['feature/x', 'origin/main', 'origin-2/fix/y']);
    expect(otherBranches(null)).toEqual([]);
  });

  it('splits a remote branch by the longest remote name', () => {
    expect(splitRemoteRef('origin-2/fix/y', ['origin', 'origin-2'])).toEqual({ remote: 'origin-2', name: 'fix/y' });
    expect(trackingName('origin/feature/x', ['origin'])).toBe('feature/x');
    expect(splitRemoteRef('feature/x', ['origin'])).toBeNull();
  });

  it('shows the merge command of each strategy', () => {
    expect(mergeCommand('fix/y', 'default')).toBe('git merge fix/y');
    expect(mergeCommand('fix/y', 'noff')).toBe('git merge --no-ff fix/y');
    expect(mergeCommand('fix/y', 'squash')).toBe('git merge --squash fix/y');
  });
});

describe('the Commit graph tab becomes the Git tab', () => {
  it('reads the old kind as the Git tab on All Commits', () => {
    expect(asGitView({ kind: 'graph', part: 'pt_1' })).toEqual({ kind: 'git', part: 'pt_1', show: 'all' });
    expect(asGitView({ kind: 'git', part: 'pt_1', repo: 'app', show: 'changes' })).toEqual({ kind: 'git', part: 'pt_1', repo: 'app', show: 'changes' });
    expect(asGitView({ kind: 'git', show: 'nope' })).toEqual({ kind: 'git' });
    expect(asGitView({ kind: 'review' })).toBeNull();
    expect(asGitView(null)).toBeNull();
    expect(isGitTabId('graph:pt_1')).toBe(true);
    expect(isGitTabId('git')).toBe(true);
    expect(isGitTabId('/home/me/app/a.ts')).toBe(false);
  });

  it('keeps a saved Git tab, and turns a saved Commit graph into one', () => {
    const saved = {
      v: 2,
      groups: [
        { tabs: [{ path: '', preview: false, view: { kind: 'graph', part: 'pt_1' } }, { path: '', preview: false, view: { kind: 'review' } }], active: 'graph:pt_1' },
        { tabs: [{ path: '', preview: false, view: { kind: 'git', part: 'pt_2', repo: 'api' }, pinned: true }], active: 'git' },
      ],
    } as unknown as Parameters<typeof readState>[0];
    const got = readState(saved, 'local');
    expect(got.groups?.[0].tabs).toEqual([{ path: '', preview: false, view: { kind: 'git', part: 'pt_1' } }]);
    expect(got.groups?.[0].active).toBe('git');
    expect(got.groups?.[1].tabs).toEqual([{ path: '', preview: false, view: { kind: 'git', part: 'pt_2', repo: 'api' }, pinned: true }]);
  });
});
