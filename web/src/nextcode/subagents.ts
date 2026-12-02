// What the chat says about its sub-agents (mockups/nextcode-subagents, DESIGN.md §3.20): each one's
// state, what it is doing now and for how long, read from the items and streams the hub already
// sends (a sub-agent's card is a tool call "Agent" or "Task"; its work has the card as parent).

import { groupItems, groupStreams, type ChatState, type Stream } from './reducer';
import { toolArg, toolLabel } from './tools';
import type { Item, Request } from './types';

/** A sub-agent's own card: NextCode's "Agent" (one per task of its agent tool) or Claude Code's Task/Agent. */
export const isSubAgentCard = (it: Item) => it.kind === 'tool' && !!it.tool && (it.tool.name === 'Agent' || it.tool.name === 'Task');

export type SubAgentState = 'working' | 'needs' | 'done' | 'failed' | 'stopped';

export interface SubAgentInfo {
  id: string;
  /** Its task, short. */
  name: string;
  state: SubAgentState;
  /** Tool calls it made. */
  tools: number;
  /** What it does now (working, needs), or how it ended. */
  now: string;
  /** The tool of `now`, for its icon; "" when it writes or ended. */
  nowTool: string;
  /** ms since the epoch. */
  start: number;
  /** When it finished, or stopped to wait for the owner; absent while it works. */
  end?: number;
}

const str = (v: unknown) => (typeof v === 'string' ? v : '');
const firstLine = (s: string) =>
  s
    .split('\n')
    .map((l) => l.replace(/^#+\s*|^[-*]\s+|\*\*/g, '').trim())
    .find(Boolean) ?? '';
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** The task of a sub-agent's card, short. */
export function subAgentName(it: Item): string {
  const o = (it.tool?.input ?? {}) as Record<string, unknown>;
  return clip(str(o.description) || firstLine(str(o.prompt)) || 'Sub-agent', 80);
}

/** A request of a sub-agent: its parent is the card or one of its own calls. */
const isOf = (r: Request, id: string) => !!r.parent && (r.parent === id || r.parent.startsWith(`${id}/`));

export function subAgentInfo(it: Item, children: Item[], streams: Stream[], requests: Request[]): SubAgentInfo {
  const tool = it.tool!;
  const start = Date.parse(it.at) || 0;
  const calls = children.filter((c) => c.kind === 'tool' && c.tool);
  const last = children[children.length - 1];
  const lastAt = last ? Date.parse(last.at) || start : start;
  const base = { id: it.id, name: subAgentName(it), tools: calls.length, start };
  const ended = tool.ended ? Date.parse(tool.ended) : 0;
  if (tool.status !== 'running') {
    const out = firstLine(tool.output ?? '');
    const state: SubAgentState = tool.status === 'done' ? 'done' : tool.status === 'error' ? 'failed' : 'stopped';
    return { ...base, state, now: clip(out || (state === 'done' ? 'Done' : 'Stopped'), 140), nowTool: '', end: ended || lastAt };
  }
  const asks = requests.filter((r) => isOf(r, it.id));
  if (asks.length) {
    const r = asks[0];
    const what = r.kind === 'question' ? 'Asks you a question' : r.kind === 'plan' ? 'Has a plan for you' : `Asks to use ${toolLabel(r.tool)} ${toolArg(r.tool, r.input, true)}`.trim();
    return { ...base, state: 'needs', now: clip(what, 140), nowTool: r.tool, end: Date.parse(r.at) || undefined };
  }
  // what it does now: a call still running, what it streams, else its latest call
  const running = [...calls].reverse().find((c) => c.tool!.status === 'running');
  if (running) return { ...base, state: 'working', now: clip(`${toolLabel(running.tool!.name)} ${toolArg(running.tool!.name, running.tool!.input, true)}`.trim(), 140), nowTool: running.tool!.name };
  const s = streams[streams.length - 1];
  if (s && !s.ended) {
    if (s.kind === 'tool') return { ...base, state: 'working', now: `${toolLabel(s.name || 'Tool')} …`, nowTool: s.name || '' };
    return { ...base, state: 'working', now: s.kind === 'thinking' ? 'Thinking…' : 'Writing…', nowTool: '' };
  }
  const done = calls[calls.length - 1];
  if (done) return { ...base, state: 'working', now: clip(`${toolLabel(done.tool!.name)} ${toolArg(done.tool!.name, done.tool!.input, true)}`.trim(), 140), nowTool: done.tool!.name };
  return { ...base, state: 'working', now: 'Starting…', nowTool: '' };
}

/**
 * The sub-agents of the current turn: the cards after the owner's last message, and any still at
 * work before it (a message sent while they work waits behind them), in the order they began
 * (NextCode's under its agent tool's card, Claude Code's own Task calls).
 */
export function currentSubAgents(items: Item[], children: Map<string, Item[]>, streams: Map<string, Stream[]>, requests: Request[]): SubAgentInfo[] {
  let from = 0;
  for (let i = items.length - 1; i >= 0; i--) {
    if (items[i].kind === 'user' && !items[i].parent) {
      from = i + 1;
      break;
    }
  }
  const out: SubAgentInfo[] = [];
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    // a sub-agent's own sub-agents stay inside its card
    if (!isSubAgentCard(it) || (it.parent && items.some((p) => p.id === it.parent && isSubAgentCard(p)))) continue;
    if (i < from && it.tool!.status !== 'running') continue;
    out.push(subAgentInfo(it, children.get(it.id) ?? [], streams.get(it.id) ?? [], requests));
  }
  return out;
}

/** "1:05", "12:40", "1:02:03". */
export function clockText(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
}

/** How long it worked, by `now` while it works. */
export const workedFor = (a: SubAgentInfo, now: number) => clockText((a.end ?? now) - a.start);

/** How many are in each state. */
export function countStates(list: SubAgentInfo[]): Record<SubAgentState, number> {
  const c: Record<SubAgentState, number> = { working: 0, needs: 0, done: 0, failed: 0, stopped: 0 };
  for (const a of list) c[a.state]++;
  return c;
}

export const STATE_LABEL: Record<SubAgentState, string> = { working: 'working', needs: 'needs you', done: 'done', failed: 'failed', stopped: 'stopped' };

/** The current turn's sub-agents of a whole chat (a board card's header, which has the chat but not its tree). */
export function chatSubAgents(state: ChatState): SubAgentInfo[] {
  const tree = groupItems(state.items);
  return currentSubAgents(state.items, tree.children, groupStreams(state.streams, tree.ids).children, state.requests);
}
