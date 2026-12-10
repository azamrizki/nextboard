import { describe, expect, it } from 'vitest';
import type { ReviewKept } from '../types';
import { keptGroups, keptNotice, leftLabel, partialOf } from './reviewKept';

const k = (path: string, commit: string, extra: Partial<ReviewKept> = {}): ReviewKept => ({ path, sessionId: 's1', name: '@a', commit, at: '2026-12-10T10:00:00Z', ...extra });

describe('reviewKept', () => {
  it('groups whole files by commit, newest first, and leaves partial ones out', () => {
    const groups = keptGroups([k('a.ts', 'c2'), k('b.ts', 'c2'), k('h.go', 'c2', { partial: true, hunks: 3, left: 1 }), k('x.md', 'c1')]);
    expect(groups.map((g) => [g.commit, g.files.map((f) => f.path)])).toEqual([
      ['c2', ['a.ts', 'b.ts']],
      ['c1', ['x.md']],
    ]);
    expect(keptGroups(undefined)).toEqual([]);
  });

  it('finds the partial keep of a pending file and labels it', () => {
    const kept = [k('h.go', 'c2', { partial: true, hunks: 3, left: 1 }), k('h.go', 'c2', { sessionId: 's2' })];
    const p = partialOf(kept, 's1', 'h.go');
    expect(p && leftLabel(p)).toBe('1 of 3 left');
    expect(partialOf(kept, 's2', 'h.go')).toBeUndefined();
    expect(leftLabel(k('h.go', 'c', { partial: true }))).toBe('');
  });

  it('words the notice', () => {
    expect(keptNotice('a1b2c3d4e5', ['a.ts', 'b.ts', 'c.ts'], ['internal/shop/handler.go'])).toEqual({
      title: 'Commit a1b2c3d: 3 files kept in review',
      text: 'handler.go was partly committed: the rest is still for review.',
    });
    expect(keptNotice('a1b2c3d4e5', ['a.ts'], [])).toEqual({ title: 'Commit a1b2c3d: 1 file kept in review', text: '' });
    expect(keptNotice('a1b2c3d4e5', [], ['a.ts', 'b.ts']).title).toBe('Commit a1b2c3d: part of 2 files kept in review');
  });
});
