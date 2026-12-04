import { describe, expect, it, vi } from 'vitest';
import type { AssistantState, ClientAction, EngineEvents, ToolResult, TranscriptItem } from '../types';
import { addUsage, RealtimeHandler, zeroTokens } from './realtime';

function setup(tool: (name: string, args: unknown) => Promise<ToolResult> = async () => ({ ok: true, say: 'ok' })) {
  const sent: Record<string, unknown>[] = [];
  const states: AssistantState[] = [];
  const items = new Map<string, TranscriptItem>();
  const actions: ClientAction[] = [];
  const events: EngineEvents = {
    state: (s) => states.push(s),
    item: (i) => items.set(i.id, i),
    action: (a) => actions.push(a),
    level: () => undefined,
    error: (m) => {
      throw new Error(m);
    },
  };
  const toolSpy = vi.fn((_: string, name: string, args: unknown) => tool(name, args));
  const h = new RealtimeHandler({ sessionId: 'v1', lang: 'id', send: (e) => sent.push(e), tool: toolSpy, events });
  return { h, sent, states, items, actions, toolSpy };
}

describe('RealtimeHandler', () => {
  it('writes the owner and the assistant into the transcript', async () => {
    const { h, items, states } = setup();
    await h.handle({ type: 'session.created' });
    await h.handle({ type: 'input_audio_buffer.speech_started', item_id: 'u1' });
    await h.handle({ type: 'input_audio_buffer.speech_stopped', item_id: 'u1' });
    await h.handle({ type: 'conversation.item.input_audio_transcription.delta', item_id: 'u1', delta: 'siapa ' });
    await h.handle({ type: 'conversation.item.input_audio_transcription.delta', item_id: 'u1', delta: 'butuh aku' });
    expect(items.get('u1')).toEqual({ id: 'u1', kind: 'user', text: 'siapa butuh aku', final: false });
    await h.handle({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'u1', transcript: 'Siapa butuh aku?' });
    expect(items.get('u1')).toEqual({ id: 'u1', kind: 'user', text: 'Siapa butuh aku?', final: true });
    await h.handle({ type: 'response.created' });
    await h.handle({ type: 'output_audio_buffer.started' });
    await h.handle({ type: 'response.output_audio_transcript.delta', item_id: 'a1', delta: 'Arkan ' });
    await h.handle({ type: 'response.output_audio_transcript.delta', item_id: 'a1', delta: 'butuh kamu.' });
    await h.handle({ type: 'response.output_audio_transcript.done', item_id: 'a1', transcript: 'Arkan butuh kamu.' });
    expect(items.get('a1')).toEqual({ id: 'a1', kind: 'assistant', text: 'Arkan butuh kamu.', final: true });
    await h.handle({ type: 'response.done', response: { status: 'completed', usage: { input_token_details: { audio_tokens: 100, text_tokens: 50, cached_tokens: 0 }, output_token_details: { audio_tokens: 80, text_tokens: 20 } } } });
    expect(states[states.length - 1]).toBe('speaking'); // the audio still plays
    await h.handle({ type: 'output_audio_buffer.stopped' });
    expect(states).toEqual(['listening', 'thinking', 'speaking', 'listening']);
    expect(h.tokens).toEqual({ audioIn: 100, audioInCached: 0, audioOut: 80, textIn: 50, textInCached: 0, textOut: 20 });
  });

  it('runs a function call as a hub tool and answers once the response is done', async () => {
    const nav: ClientAction = { kind: 'navigate', url: '/p/x/board' };
    const { h, sent, items, actions, toolSpy } = setup(async () => ({ ok: true, say: 'Dibuka.', action: nav }));
    await h.handle({ type: 'response.created' });
    await h.handle({ type: 'response.function_call_arguments.done', call_id: 'c1', name: 'open', arguments: '{"what":"board"}' });
    await h.handle({ type: 'response.done', response: { status: 'completed', output: [{ type: 'function_call' }] } });
    expect(toolSpy).toHaveBeenCalledWith('v1', 'open', { what: 'board' });
    expect(actions).toEqual([nav]);
    expect(items.get('tool_c1')).toMatchObject({ kind: 'tool', name: 'open', ok: true, detail: 'Dibuka.' });
    expect(sent).toEqual([
      { type: 'conversation.item.create', item: { type: 'function_call_output', call_id: 'c1', output: JSON.stringify({ ok: true, say: 'Dibuka.', action: nav }) } },
      { type: 'response.create' },
    ]);
  });

  it('shows a confirmation and answers it from the screen', async () => {
    let calls = 0;
    const { h, sent, items, states } = setup(async (name) => (calls++ === 0 ? { ok: true, needsConfirm: { confirmId: 'k1', question: 'Hentikan Arkan?' } } : { ok: true, say: `${name} done` }));
    await h.handle({ type: 'response.created' });
    await h.handle({ type: 'response.function_call_arguments.done', call_id: 'c1', name: 'stop_agent', arguments: '{"agent":"Arkan"}' });
    await h.handle({ type: 'response.done', response: {} });
    expect(items.get('confirm_k1')).toEqual({ id: 'confirm_k1', kind: 'confirm', confirmId: 'k1', question: 'Hentikan Arkan?' });
    await h.handle({ type: 'response.created' });
    await h.handle({ type: 'response.done', response: {} });
    expect(states[states.length - 1]).toBe('confirm');
    sent.length = 0;
    await h.confirm('k1', true);
    expect(items.get('confirm_k1')).toMatchObject({ done: 'yes' });
    expect(sent[0]).toMatchObject({ type: 'conversation.item.create', item: { type: 'message', role: 'system' } });
    expect(sent[1]).toEqual({ type: 'response.create' });
  });

  it('marks a confirmation done when the model confirms it by voice', async () => {
    let calls = 0;
    const { h, items } = setup(async () => (calls++ === 0 ? { ok: true, needsConfirm: { confirmId: 'k2', question: 'Kirim?' } } : { ok: true }));
    await h.handle({ type: 'response.function_call_arguments.done', call_id: 'c1', name: 'send_to_agent', arguments: '{}' });
    await h.handle({ type: 'response.done', response: {} });
    await h.handle({ type: 'response.function_call_arguments.done', call_id: 'c2', name: 'confirm', arguments: '{"confirmId":"k2","yes":false}' });
    await h.handle({ type: 'response.done', response: {} });
    expect(items.get('confirm_k2')).toMatchObject({ done: 'no' });
  });

  it('waits for the running response before asking for another', async () => {
    const { h, sent } = setup();
    await h.handle({ type: 'response.created' });
    h.sendText('halo');
    h.announce('Arkan selesai.');
    expect(sent.filter((e) => e.type === 'response.create')).toHaveLength(0);
    await h.handle({ type: 'response.done', response: {} });
    expect(sent.filter((e) => e.type === 'response.create')).toHaveLength(1);
    expect(sent.filter((e) => e.type === 'conversation.item.create')).toHaveLength(2);
  });

  it('interrupts: cancels the response and clears the audio', async () => {
    const { h, sent } = setup();
    await h.handle({ type: 'response.created' });
    h.interrupt();
    expect(sent).toEqual([{ type: 'response.cancel' }, { type: 'output_audio_buffer.clear' }]);
  });

  it('tells errors as notices, and tool failures on the card', async () => {
    const { h, items } = setup(async () => {
      throw new Error('hub down');
    });
    await h.handle({ type: 'error', error: { message: 'bad thing' } });
    await h.handle({ type: 'error', error: { code: 'response_cancel_not_active', message: 'x' } });
    await h.handle({ type: 'response.function_call_arguments.done', call_id: 'c9', name: 'overview', arguments: 'not json' });
    await h.handle({ type: 'response.done', response: {} });
    const notices = [...items.values()].filter((i) => i.kind === 'notice');
    expect(notices.map((n) => (n as { text: string }).text)).toEqual(['bad thing']);
    expect(items.get('tool_c9')).toMatchObject({ ok: false, detail: 'hub down' });
  });
});

describe('addUsage', () => {
  it('counts all input with the cached part beside it', () => {
    const t = addUsage(zeroTokens(), {
      input_token_details: { audio_tokens: 1000, text_tokens: 300, cached_tokens: 900, cached_tokens_details: { audio_tokens: 700, text_tokens: 200 } },
      output_token_details: { audio_tokens: 400, text_tokens: 50 },
    });
    expect(t).toEqual({ audioIn: 1000, audioInCached: 700, audioOut: 400, textIn: 300, textInCached: 200, textOut: 50 });
    const t2 = addUsage(t, { input_token_details: { audio_tokens: 10, text_tokens: 10, cached_tokens: 15 } });
    expect(t2).toMatchObject({ audioIn: 1010, audioInCached: 710, textIn: 310, textInCached: 205 });
  });
});
