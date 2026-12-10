import { describe, expect, it } from 'vitest';
import { lintMessage, parseHeader, releaseOf, withHeader } from './conventional';

describe('parseHeader', () => {
  it('reads type, scope, ! and description', () => {
    expect(parseHeader('feat(db)!: read sqlite files over ssh')).toEqual({ type: 'feat', scope: 'db', breaking: true, description: 'read sqlite files over ssh' });
    expect(parseHeader('docs: correct the install steps')).toEqual({ type: 'docs', scope: '', breaking: false, description: 'correct the install steps' });
    expect(parseHeader('Added sqlite stuff')).toBeNull();
  });
});

describe('releaseOf', () => {
  it('maps to semantic-release', () => {
    expect(releaseOf('feat: x')).toBe('minor');
    expect(releaseOf('fix(api): x')).toBe('patch');
    expect(releaseOf('docs: x')).toBeNull();
    expect(releaseOf('refactor!: x')).toBe('major');
    expect(releaseOf('fix: x\n\nBREAKING CHANGE: the old flag is gone')).toBe('major');
    expect(releaseOf('fix: x\n\nBREAKING-CHANGE: gone')).toBe('major');
    expect(releaseOf('whatever')).toBeNull();
  });
});

describe('withHeader', () => {
  it('sets type, scope and ! on the first line', () => {
    expect(withHeader('fix: a b\n\nbody', { type: 'feat' })).toBe('feat: a b\n\nbody');
    expect(withHeader('feat: a b', { scope: 'db' })).toBe('feat(db): a b');
    expect(withHeader('feat(db): a b', { breaking: true })).toBe('feat(db)!: a b');
    expect(withHeader('feat(db)!: a b', { scope: '', breaking: false })).toBe('feat: a b');
    expect(withHeader('read files', { type: 'feat' })).toBe('feat: read files');
    expect(withHeader('', { scope: 'db' })).toBe('chore(db): ');
  });
});

describe('lintMessage', () => {
  it('is quiet for a good message and gives the release', () => {
    const l = lintMessage('feat(db): read sqlite files over ssh\n\nThe table editor could only open local files.');
    expect(l).toEqual({ ok: true, warnings: [], fix: undefined, bump: 'minor' });
  });

  it('says nothing about an empty message', () => {
    expect(lintMessage('  ').warnings).toEqual([]);
  });

  it('suggests a header for a plain subject', () => {
    const l = lintMessage('Added sqlite stuff + fixed grid.\n\nRead SQLite files.', 'db');
    expect(l.ok).toBe(false);
    expect(l.warnings[0]).toMatch(/not Conventional Commits/);
    expect(l.warnings[1]).toMatch(/two things/);
    expect(l.fix).toBe('feat(db): add sqlite stuff + fixed grid\n\nRead SQLite files.');
  });

  it('fixes the plain mistakes in one go', () => {
    const l = lintMessage('Feat: Added login.');
    expect(l.warnings.length).toBe(3);
    expect(l.fix).toBe('feat: add login');
    expect(l.bump).toBe('minor');
  });

  it('knows aliases and leaves unknown types to the owner', () => {
    expect(lintMessage('feature: add x').fix).toBe('feat: add x');
    const l = lintMessage('wip: add x');
    expect(l.warnings[0]).toMatch(/not a Conventional Commits type/);
    expect(l.fix).toBeUndefined();
    expect(l.bump).toBeNull();
  });

  it('checks the scope, the colon and the length', () => {
    expect(lintMessage('fix(): x').fix).toBe('fix: x');
    expect(lintMessage('fix(Data Grid): x').fix).toBe('fix(data-grid): x');
    expect(lintMessage('fix:x').fix).toBe('fix: x');
    expect(lintMessage('fix: ').warnings).toContain('Write a description after the colon.');
    const long = `fix: ${'a'.repeat(80)}`;
    expect(lintMessage(long).warnings).toEqual([`The subject is ${long.length} characters: keep it to 72.`]);
    expect(lintMessage(long).fix).toBeUndefined();
  });

  it('wants a blank line and an upper-case BREAKING CHANGE', () => {
    expect(lintMessage('fix: x\nbody').fix).toBe('fix: x\n\nbody');
    const l = lintMessage('fix: x\n\nbreaking change: the flag is gone');
    expect(l.fix).toBe('fix: x\n\nBREAKING CHANGE: the flag is gone');
    expect(l.bump).toBe('major');
  });
});
