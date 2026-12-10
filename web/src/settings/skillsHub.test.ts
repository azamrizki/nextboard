import { describe, expect, it } from 'vitest';
import { skillKindOf, skillOn } from './skillsHub';

describe('skillOn', () => {
  it('is on with no entry, follows the switch, then the agent', () => {
    expect(skillOn(undefined, 'claude', 'x')).toBe(true);
    const s = { enabled: { x: false }, agents: { nextcode: { x: 'on' as const }, commit: { y: 'off' as const } } };
    expect(skillOn(s, 'claude', 'x')).toBe(false);
    expect(skillOn(s, 'nextcode', 'x')).toBe(true);
    expect(skillOn(s, 'commit', 'y')).toBe(false);
    expect(skillOn(s, 'codex', 'y')).toBe(true);
  });
});

describe('skillKindOf', () => {
  it('maps agents to the kinds that take skills', () => {
    expect(skillKindOf({ id: 'claude', base: '', source: 'builtin' })).toBe('claude');
    expect(skillKindOf({ id: 'nextcode', base: 'claude', source: 'builtin', engine: 'claude' })).toBe('nextcode');
    expect(skillKindOf({ id: 'my-cc', base: 'claude', source: 'custom' })).toBe('claude');
    expect(skillKindOf({ id: 'gemini', base: '', source: 'catalog' })).toBeNull();
    expect(skillKindOf({ id: 'opencode', base: '', source: 'catalog' })).toBe('opencode');
  });
});
