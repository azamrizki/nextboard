import { describe, expect, it } from 'vitest';
import { applyLines, changedIds, hunkHeader, lineDiff, rangeIds, type DiffLine } from './lineStage';

const text = (...lines: string[]) => `${lines.join('\n')}\n`;

describe('lineDiff', () => {
  it('finds no change in the same text', () => {
    const d = lineDiff(text('a', 'b'), text('a', 'b'));
    expect(d.hunks).toEqual([]);
    expect(d.lines.every((l) => l.kind === 'ctx')).toBe(true);
  });

  it('marks added and deleted lines with both sides’ numbers', () => {
    const d = lineDiff(text('a', 'b', 'c'), text('a', 'B', 'c', 'd'));
    const changed = d.lines.filter((l) => l.kind !== 'ctx').map((l) => `${l.kind}:${l.text}:${l.old ?? ''}:${l.new ?? ''}`);
    expect(changed).toEqual(['del:b:2:', 'add:B::2', 'add:d::4']);
    expect(d.hunks).toHaveLength(1);
    expect(hunkHeader(d.hunks[0])).toBe('@@ -1,4 +1,5 @@');
  });

  it('cuts far apart changes into hunks of their own', () => {
    const base = Array.from({ length: 30 }, (_, i) => `l${i + 1}`);
    const work = [...base];
    work[1] = 'X';
    work[25] = 'Y';
    const d = lineDiff(text(...base), text(...work));
    expect(d.hunks).toHaveLength(2);
    expect(hunkHeader(d.hunks[0])).toBe('@@ -1,5 +1,5 @@');
    expect(d.hunks[1].oldStart).toBe(23);
  });

  it('diffs a new file and an emptied one', () => {
    expect(lineDiff('', text('x', 'y')).lines.filter((l) => l.kind === 'add').map((l) => l.text)).toEqual(['x', 'y']);
    expect(lineDiff(text('x'), '').lines.filter((l) => l.kind === 'del').map((l) => l.text)).toEqual(['x']);
  });

  it('finds a shortest diff in the middle of a file', () => {
    const d = lineDiff(text('a', 'b', 'c', 'a', 'b', 'b', 'a'), text('c', 'b', 'a', 'b', 'a', 'c'));
    expect(d.lines.filter((l) => l.kind !== 'ctx')).toHaveLength(5);
    // both sides come back whole
    expect(applyLines(d, () => true)).toBe(text('c', 'b', 'a', 'b', 'a', 'c'));
    expect(applyLines(d, () => false)).toBe(text('a', 'b', 'c', 'a', 'b', 'b', 'a'));
  });
});

describe('applyLines', () => {
  const base = text('one', 'two', 'three', 'four');
  const work = text('one', 'TWO', 'three', 'four', 'five');
  const d = lineDiff(base, work);
  const id = (kind: DiffLine['kind'], t: string) => d.lines.find((l) => l.kind === kind && l.text === t)!.id;

  it('stages only the chosen lines', () => {
    const add = id('add', 'five');
    expect(applyLines(d, (l) => l.id === add)).toBe(text('one', 'two', 'three', 'four', 'five'));
  });

  it('stages a deletion without its replacement', () => {
    const del = id('del', 'two');
    expect(applyLines(d, (l) => l.id === del)).toBe(text('one', 'three', 'four'));
  });

  it('unstages the chosen lines: the rest stays staged', () => {
    // HEAD → index diff; unstaging "five" keeps TWO
    const add = id('add', 'five');
    expect(applyLines(d, (l) => l.id !== add)).toBe(text('one', 'TWO', 'three', 'four'));
  });

  it('keeps a file without a final newline as it is', () => {
    const dd = lineDiff('a\nb', 'a\nb\nc');
    expect(applyLines(dd, () => false)).toBe('a\nb');
    expect(applyLines(dd, () => true)).toBe('a\nb\nc');
  });

  it('picks a range of changed lines only', () => {
    expect(rangeIds(d, 0, d.lines.length - 1)).toEqual(changedIds(d.lines));
    expect(rangeIds(d, id('add', 'TWO'), id('del', 'two'))).toEqual([id('del', 'two'), id('add', 'TWO')]);
  });
});
