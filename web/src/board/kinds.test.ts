import { describe, expect, it } from 'vitest';
import type { BoardNode } from '../lib/types';
import { currentKind, DEFAULT_SIZE, isKnownKind, nodeLabel } from './kinds';

describe('renamed kinds', () => {
  it('reads an old branches card as the Git tile', () => {
    expect(currentKind('branches')).toBe('git');
    expect(currentKind('git')).toBe('git');
    expect(currentKind('note')).toBe('note');
    expect(currentKind('nope')).toBe('nope');
    expect(isKnownKind(currentKind('branches'))).toBe(true);
    expect(DEFAULT_SIZE.git).toBeDefined();
    expect(DEFAULT_SIZE.branches).toBeUndefined();
    const old = { id: 'n_abcdef1', kind: 'branches', x: 0, y: 0, w: 320, h: 420, data: { projectId: 'p_ab12cd34ef' } } as unknown as BoardNode;
    expect(nodeLabel(old)).toBe('Git');
    expect(nodeLabel({ ...old, kind: 'git' })).toBe('Git');
  });
});
