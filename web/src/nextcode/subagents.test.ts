import { describe, expect, it } from 'vitest';
import type { Stream } from './reducer';
import { clockText, countStates, currentSubAgents, subAgentInfo, workedFor } from './subagents';
import type { Item, Request } from './types';

const at = (s: number) => new Date(Date.UTC(2026, 11, 2, 10, 0, s)).toISOString();
const card = (id: string, status: string, extra: Partial<Item['tool']> = {}, parent = 'toolu_group', s = 0): Item => ({
  id,
  kind: 'tool',
  at: at(s),
  parent,
  tool: { name: 'Agent', input: { description: `Task ${id}`, prompt: 'Do it' }, status, ...extra } as Item['tool'],
});
const call = (id: string, parent: string, name: string, input: unknown, status = 'done', s = 5): Item => ({ id, kind: 'tool', at: at(s), parent, tool: { name, input, status } as Item['tool'] });

describe('subAgentInfo', () => {
  it('says what a working one does now: its running call, else what it streams', () => {
    const c = card('agent_a', 'running');
    const kids = [call('agent_a/t1', 'agent_a', 'Read', { file_path: '/w/src/a.ts' }), call('agent_a/t2', 'agent_a', 'Bash', { command: 'pnpm vitest run' }, 'running', 9)];
    const a = subAgentInfo(c, kids, [], []);
    expect(a).toMatchObject({ name: 'Task agent_a', state: 'working', tools: 2, now: 'Bash pnpm vitest run', nowTool: 'Bash' });
    expect(a.end).toBeUndefined();
    const writing = subAgentInfo(c, [kids[0]], [{ id: 's1', kind: 'text', parent: 'agent_a', text: 'So' } as Stream], []);
    expect(writing.now).toBe('Writing…');
    expect(subAgentInfo(c, [], [], []).now).toBe('Starting…');
  });
  it('needs the owner when a request of its own waits', () => {
    const c = card('agent_b', 'running');
    const r = { id: 'agent_b/req1', kind: 'permission', tool: 'Bash', input: { command: 'rm -rf old' }, parent: 'agent_b', at: at(30) } as Request;
    const other = { ...r, id: 'x', parent: 'agent_c' } as Request;
    expect(subAgentInfo(c, [], [], [other]).state).toBe('working');
    const a = subAgentInfo(c, [], [], [r]);
    expect(a).toMatchObject({ state: 'needs', now: 'Asks to use Bash rm -rf old' });
    expect(a.end).toBe(Date.parse(at(30)));
  });
  it('tells how it ended and how long it worked', () => {
    const done = subAgentInfo(card('agent_c', 'done', { output: '## Report\n14 new tests, all pass', ended: at(91) }), [], [], []);
    expect(done).toMatchObject({ state: 'done', now: 'Report' });
    expect(workedFor(done, Date.now())).toBe('1:31');
    const failed = subAgentInfo(card('agent_d', 'error', { output: 'The sub-agent failed: rate limit' }), [call('agent_d/t', 'agent_d', 'Bash', {}, 'done', 40)], [], []);
    expect(failed).toMatchObject({ state: 'failed', now: 'The sub-agent failed: rate limit' });
    // no end recorded (Claude Code's own Task): its latest step
    expect(failed.end).toBe(Date.parse(at(40)));
  });
});

describe('currentSubAgents', () => {
  it('takes the cards after the last message, not a sub-agent own sub-agents', () => {
    const items: Item[] = [
      card('agent_old', 'done', {}, 'toolu_g0'),
      { id: 'u1', kind: 'user', at: at(1), text: 'port it' },
      { id: 'toolu_group', kind: 'tool', at: at(2), tool: { name: 'mcp__nextboard__agent', input: {}, status: 'running' } },
      card('agent_a', 'running'),
      card('agent_b', 'done'),
      card('agent_a/inner', 'running', {}, 'agent_a'),
      { id: 'toolu_task', kind: 'tool', at: at(3), tool: { name: 'Task', input: { description: 'Look around' }, status: 'running' } },
    ];
    const list = currentSubAgents(items, new Map(), new Map(), []);
    expect(list.map((a) => a.id)).toEqual(['agent_a', 'agent_b', 'toolu_task']);
    expect(countStates(list)).toMatchObject({ working: 2, done: 1 });
  });
  it('keeps one still at work before a message sent meanwhile', () => {
    const items: Item[] = [
      { id: 'u1', kind: 'user', at: at(1), text: 'port it' },
      card('agent_a', 'running', {}, 'toolu_g'),
      card('agent_b', 'done', {}, 'toolu_g'),
      { id: 'u2', kind: 'user', at: at(9), text: 'and the docs' },
    ];
    expect(currentSubAgents(items, new Map(), new Map(), []).map((a) => a.id)).toEqual(['agent_a']);
  });
});

describe('clockText', () => {
  it('reads as a clock', () => {
    expect(clockText(5_000)).toBe('0:05');
    expect(clockText(91_000)).toBe('1:31');
    expect(clockText(3_723_000)).toBe('1:02:03');
    expect(clockText(-5)).toBe('0:00');
  });
});
