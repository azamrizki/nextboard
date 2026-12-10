import { describe, expect, it } from 'vitest';
import { followRows, type Work } from './TableView';
import type { RowsPage } from './types';

const page = (ids: number[]): RowsPage => ({ columns: [{ name: 'id', type: 'int' }, { name: 'name', type: 'text' }], rows: ids.map((id) => [id, `n${id}`]), total: ids.length, ms: 1 }) as RowsPage;
const work = (edits: [number, Record<string, unknown>][], deleted: number[] = []): Work => ({ edits: new Map(edits), deleted: new Set(deleted), added: [] });

describe('followRows', () => {
  it('moves edits and deletes to their rows by key', () => {
    const r = followRows(work([[0, { name: 'x' }]], [2]), page([1, 2, 3]), page([3, 1, 2]), ['id']);
    expect(r?.lost).toBe(0);
    expect([...r!.work.edits]).toEqual([[1, { name: 'x' }]]);
    expect([...r!.work.deleted]).toEqual([0]);
  });

  it('drops the edits of a row gone and counts it once', () => {
    const r = followRows(work([[1, { name: 'x' }]], [1]), page([1, 2]), page([1, 3]), ['id']);
    expect(r?.lost).toBe(1);
    expect(r!.work.edits.size).toBe(0);
    expect(r!.work.deleted.size).toBe(0);
  });

  it('leaves the work when the rows stay where they were, or there is no key', () => {
    expect(followRows(work([[0, { name: 'x' }]]), page([1, 2]), page([1, 2]), ['id'])).toBeNull();
    expect(followRows(work([[0, { name: 'x' }]]), page([1, 2]), page([2, 1]), [])).toBeNull();
    expect(followRows(work([]), page([1, 2]), page([2, 1]), ['id'])).toBeNull();
  });
});
