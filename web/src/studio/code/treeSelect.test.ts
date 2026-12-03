import { describe, expect, it } from 'vitest';
import { asFileKey, fileKey, type FileKey } from './paths';
import { movable, rangeOf, readDragPaths, topLevel, DRAG_PATH, DRAG_PATHS } from './treeSelect';

const k = (p: string) => fileKey('local', p) as FileKey;

describe('rangeOf', () => {
  const rows = ['/a', '/a/x', '/b', '/c', '/d'].map(k);
  it('takes the rows between the anchor and the row, both in, either way', () => {
    expect(rangeOf(rows, k('/a/x'), k('/c'))).toEqual(['/a/x', '/b', '/c'].map(k));
    expect(rangeOf(rows, k('/d'), k('/b'))).toEqual(['/b', '/c', '/d'].map(k));
    expect(rangeOf(rows, null, k('/b'))).toEqual([k('/b')]);
    expect(rangeOf(rows, k('/gone'), k('/b'))).toEqual([k('/b')]);
    expect(rangeOf(rows, k('/a'), k('/gone'))).toEqual([]);
  });
});

describe('topLevel and movable', () => {
  it('a folder goes with what it holds', () => {
    expect(topLevel(['/src', '/src/a.ts', '/src/lib/b.ts', '/docs/x.md', '/docs/x.md'].map(k))).toEqual(['/src', '/docs/x.md'].map(k));
  });
  it('moves what is not there already, never a folder into itself, never a fixed one', () => {
    const fixed = (x: FileKey) => x === k('/part');
    expect(movable(['/src/a.ts', '/b.ts', '/part', '/web'].map(k), k('/src'), fixed)).toEqual(['/b.ts', '/web'].map(k));
    // into its own child: refused
    expect(movable([k('/web')], k('/web/app'), fixed)).toEqual([]);
    // out of its parent, up to the root folder
    expect(movable([k('/web/app/x.ts')], k('/web'), fixed)).toEqual([k('/web/app/x.ts')]);
  });
});

describe('readDragPaths', () => {
  const dt = (data: Record<string, string>) => ({ getData: (t: string) => data[t] ?? '' }) as unknown as DataTransfer;
  const as = asFileKey;
  it('reads every dragged path, or the one of an older drag', () => {
    expect(readDragPaths(dt({ [DRAG_PATHS]: JSON.stringify([k('/a'), k('/b')]), [DRAG_PATH]: k('/a') }), as)).toEqual([k('/a'), k('/b')]);
    expect(readDragPaths(dt({ [DRAG_PATH]: k('/a') }), as)).toEqual([k('/a')]);
    expect(readDragPaths(dt({ [DRAG_PATHS]: 'not json', [DRAG_PATH]: k('/a') }), as)).toEqual([k('/a')]);
    expect(readDragPaths(dt({}), as)).toEqual([]);
  });
});
