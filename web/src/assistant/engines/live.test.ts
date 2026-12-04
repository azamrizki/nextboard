import { describe, expect, it, vi } from 'vitest';
import type { AssistantState, ClientAction, EngineEvents, TranscriptItem, TurnReply } from '../types';
import { LiveHandler } from './live';

function setup(turn: (text: string, signal?: AbortSignal) => Promise<TurnReply>) {
  const sent: Record<string, unknown>[] = [];
  const states: AssistantState[] = [];
  const items: TranscriptItem[] = [];
  const actions: ClientAction[] = [];
  const muted: boolean[] = [];
  const events: EngineEvents = {
    state: (s) => states.push(s),
    item: (i) => {
      const at = items.findIndex((x) => x.id === i.id);
      if (at < 0) items.push(i);
      else items[at] = i;
    },
    action: (a) => actions.push(a),
    level: () => undefined,
    error: () => undefined,
  };
  const turnSpy = vi.fn((_: string, text: string, signal?: AbortSignal) => turn(text, signal));
  const h = new LiveHandler({
    sessionId: 'v1',
    lang: 'id',
    send: (e) => sent.push(e),
    turn: turnSpy,
    tool: async () => ({ ok: true, say: 'Sudah.' }),
    events,
    muteOutput: (m) => muted.push(m),
    wait: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 20))),
  });
  return { h, sent, states, items, actions, muted, turnSpy };
}

const tick = () => new Promise((r) => setTimeout(r, 0));

describe('LiveHandler', () => {
  it('answers a delegation with the voice chat reply as commentary', async () => {
    const nav: ClientAction = { kind: 'navigate', url: '/memory' };
    const { h, sent, states, items, actions, turnSpy } = setup(async () => ({ reply: 'Arkan sedang menulis tes.', actions: [nav] }));
    h.handle({ type: 'session.started' });
    await h.started;
    h.handle({ type: 'session.input_transcript.delta', delta: 'Arkan lagi ', start_ms: 0, end_ms: 400 });
    h.handle({ type: 'session.input_transcript.delta', delta: 'ngapain?', start_ms: 400, end_ms: 800 });
    h.handle({ type: 'session.output_transcript.delta', delta: 'Sebentar, saya cek.' });
    h.handle({ type: 'session.delegation.created', offset_ms: 900, delegation: { id: 'd1', type: 'client', target: 'client' } });
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(turnSpy).toHaveBeenCalledWith('v1', 'Arkan lagi ngapain?', expect.any(AbortSignal));
    expect(sent[0]).toMatchObject({ type: 'session.commentary.append', delegation_id: 'd1', content: 'Arkan sedang menulis tes.' });
    expect(typeof sent[0].event_id).toBe('string');
    expect(actions).toEqual([nav]);
    expect(items.map((i) => [i.kind, 'text' in i ? i.text : '', 'final' in i ? i.final : undefined])).toEqual([
      ['user', 'Arkan lagi ngapain?', true],
      ['assistant', 'Sebentar, saya cek.', true],
    ]);
    expect(states).toEqual(['listening', 'speaking', 'thinking', 'listening']);
  });

  it('takes only the words since the last delegation', async () => {
    const { h, turnSpy } = setup(async () => ({ reply: 'ok', actions: [] }));
    h.handle({ type: 'session.input_transcript.delta', delta: 'satu' });
    h.handle({ type: 'session.delegation.created', delegation: { id: 'd1' } });
    await vi.waitFor(() => expect(turnSpy).toHaveBeenCalledTimes(1));
    h.handle({ type: 'session.input_transcript.delta', delta: 'dua' });
    h.handle({ type: 'session.delegation.created', delegation: { id: 'd2' } });
    await vi.waitFor(() => expect(turnSpy).toHaveBeenCalledTimes(2));
    expect(turnSpy.mock.calls.map((c) => c[1])).toEqual(['satu', 'dua']);
  });

  it('waits a moment for words that come after the delegation', async () => {
    const { h, turnSpy } = setup(async () => ({ reply: 'ok', actions: [] }));
    h.handle({ type: 'session.delegation.created', delegation: { id: 'd1' } });
    await tick();
    h.handle({ type: 'session.input_transcript.delta', delta: 'telat' });
    await vi.waitFor(() => expect(turnSpy).toHaveBeenCalledWith('v1', 'telat', expect.any(AbortSignal)));
  });

  it('gives up a delegation still waiting when a new one comes', async () => {
    const signals: AbortSignal[] = [];
    let n = 0;
    const { h, sent } = setup(
      (text, signal) =>
        new Promise((resolve, reject) => {
          signals.push(signal!);
          if (n++ === 0) signal!.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
          else resolve({ reply: `jawab ${text}`, actions: [] });
        }),
    );
    h.handle({ type: 'session.input_transcript.delta', delta: 'pertama' });
    h.handle({ type: 'session.delegation.created', delegation: { id: 'd1' } });
    await vi.waitFor(() => expect(signals).toHaveLength(1));
    h.handle({ type: 'session.input_transcript.delta', delta: 'kedua' });
    h.handle({ type: 'session.delegation.created', delegation: { id: 'd2' } });
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(signals[0].aborted).toBe(true);
    expect(sent[0]).toMatchObject({ delegation_id: 'd2', content: 'jawab kedua' });
  });

  it('closes with session.close and keeps the final usage', async () => {
    const { h, sent } = setup(async () => ({ reply: '', actions: [] }));
    h.handle({ type: 'session.usage.updated', usage: { seconds: 10 } });
    const closing = h.close(1000);
    expect(sent).toEqual([{ type: 'session.close' }]);
    h.handle({ type: 'session.closed', reason: 'close_requested', usage: { seconds: 42 } });
    await closing;
    expect(h.seconds).toBe(42);
  });

  it('says the session ended when GPT-Live closes it', () => {
    const { h, states, items } = setup(async () => ({ reply: '', actions: [] }));
    h.handle({ type: 'session.closed', reason: 'expired', usage: { seconds: 5 } });
    expect(states).toEqual(['closed']);
    expect(items[0]).toMatchObject({ kind: 'notice', text: 'GPT-Live: expired' });
  });

  it('interrupt silences GPT-Live until the owner speaks again', () => {
    const { h, muted } = setup(async () => ({ reply: '', actions: [] }));
    h.interrupt();
    h.handle({ type: 'session.output_transcript.delta', delta: 'bla' });
    h.handle({ type: 'session.input_transcript.delta', delta: 'stop' });
    expect(muted).toEqual([true, false]);
  });

  it('splits a long reply into appends GPT-Live takes', async () => {
    const long = 'kata '.repeat(500).trim();
    const { h, sent } = setup(async () => ({ reply: long, actions: [] }));
    h.handle({ type: 'session.input_transcript.delta', delta: 'cerita' });
    h.handle({ type: 'session.delegation.created', delegation: { id: 'd1' } });
    await vi.waitFor(() => expect(sent.length).toBeGreaterThan(1));
    for (const e of sent) expect(String(e.content).length).toBeLessThanOrEqual(1500);
    expect(sent.map((e) => e.content).join(' ')).toBe(long);
  });
});
