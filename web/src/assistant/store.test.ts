// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Settings } from '../lib/types';
import { store as hubStore } from '../store';
import { assistantActive } from './active';
import type { Engine, EngineOptions, VoiceSessionInfo } from './types';

const h = vi.hoisted(() => ({ opts: null as EngineOptions | null, engine: null as Engine | null, gone: undefined as ((id: string) => void) | undefined }));

vi.mock('./engines', () => ({
  createEngine: (opts: EngineOptions) => {
    h.opts = opts;
    return h.engine;
  },
}));

vi.mock('./api', () => ({
  onVoiceSessionGone: (fn: (id: string) => void) => {
    h.gone = fn;
    return () => {
      h.gone = undefined;
    };
  },
  voiceApi: {
    open: vi.fn(),
    close: vi.fn(() => Promise.resolve({ ok: true })),
    context: vi.fn(() => Promise.resolve({ ok: true })),
    talk: vi.fn(() => Promise.resolve({ ok: true })),
  },
}));

import { voiceApi } from './api';
import { assistant, contextOf, isAssistantShortcut, voiceSettingsOf } from './store';

const SESSION: VoiceSessionInfo = { id: 'vs_ab12', chatId: 's_voicechat', engine: 'pipeline', language: 'id', idleCloseSec: 120 };

function fakeEngine(): Engine {
  return {
    kind: 'pipeline',
    start: vi.fn(() => Promise.resolve()),
    announce: vi.fn(),
    sendText: vi.fn(),
    confirm: vi.fn(),
    interrupt: vi.fn(),
    setMuted: vi.fn(),
    stop: vi.fn(() => Promise.resolve()),
  };
}

let hidden = false;
Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => (hidden ? 'hidden' : 'visible') });

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
  hidden = false;
  h.engine = fakeEngine();
  h.opts = null;
  vi.mocked(voiceApi.open).mockReset().mockResolvedValue(SESSION);
  vi.mocked(voiceApi.close).mockClear();
  vi.mocked(voiceApi.context).mockClear();
  hubStore.setSettings({ voice: voiceSettingsOf({ assistant: true }) } as unknown as Settings);
  window.history.replaceState(null, '', '/p/p_ab12cd34ef/w/w_1');
});

afterEach(async () => {
  await assistant.stop();
  vi.useRealTimers();
});

describe('assistant session', () => {
  it('opens a session for the page and starts listening', async () => {
    await assistant.start();
    expect(voiceApi.open).toHaveBeenCalledWith({ projectId: 'p_ab12cd34ef', workspaceId: 'w_1', route: '/p/p_ab12cd34ef/w/w_1' });
    expect(h.opts?.session).toEqual(SESSION);
    expect(h.opts?.settings.assistant).toBe(true);
    expect(h.engine!.start).toHaveBeenCalled();
    const v = assistant.get();
    expect(v.open).toBe(true);
    expect(v.state).toBe('listening');
    expect(assistantActive()).toBe(true);
  });

  it('stops the engine and closes the hub session', async () => {
    await assistant.start();
    await assistant.stop();
    expect(h.engine!.stop).toHaveBeenCalled();
    expect(voiceApi.close).toHaveBeenCalledWith('vs_ab12');
    expect(assistant.get().open).toBe(false);
    expect(assistantActive()).toBe(false);
  });

  it('shows an error and starts again on retry', async () => {
    vi.mocked(voiceApi.open).mockRejectedValueOnce(new Error('the budget is spent'));
    await assistant.start();
    expect(assistant.get()).toMatchObject({ open: true, state: 'error', error: 'the budget is spent' });
    await assistant.start();
    expect(assistant.get().state).toBe('listening');
    expect(assistant.get().error).toBeUndefined();
  });

  it('an engine error ends the engine and the hub session but keeps the panel', async () => {
    await assistant.start();
    h.opts!.events.error('microphone blocked');
    await vi.runOnlyPendingTimersAsync();
    expect(assistant.get()).toMatchObject({ open: true, state: 'error', error: 'microphone blocked' });
    expect(h.engine!.stop).toHaveBeenCalled();
    expect(voiceApi.close).toHaveBeenCalledWith('vs_ab12');
  });

  it('keeps transcript items and replaces a growing line', async () => {
    await assistant.start();
    h.opts!.events.item({ id: 'u1', kind: 'user', text: 'ada yang', final: false });
    h.opts!.events.item({ id: 'u1', kind: 'user', text: 'ada yang butuh aku?', final: true });
    expect(assistant.get().items).toEqual([{ id: 'u1', kind: 'user', text: 'ada yang butuh aku?', final: true }]);
  });

  it('marks a confirmation answered and passes it to the engine', async () => {
    await assistant.start();
    h.opts!.events.item({ id: 'c1', kind: 'confirm', confirmId: 'cf_1', question: 'Stop Arkan?' });
    assistant.confirm('cf_1', true);
    expect(h.engine!.confirm).toHaveBeenCalledWith('cf_1', true);
    expect(assistant.get().items[0]).toMatchObject({ kind: 'confirm', done: 'yes' });
  });

  it('tells the hub when the page changes, once per page', async () => {
    await assistant.start();
    assistant.setRoute('/p/p_ab12cd34ef/w/w_1');
    expect(voiceApi.context).not.toHaveBeenCalled();
    assistant.setRoute('/p/p_ab12cd34ef/code');
    assistant.setRoute('/p/p_ab12cd34ef/code');
    expect(voiceApi.context).toHaveBeenCalledTimes(1);
    expect(voiceApi.context).toHaveBeenCalledWith('vs_ab12', { projectId: 'p_ab12cd34ef', route: '/p/p_ab12cd34ef/code' });
  });
});

describe('client actions', () => {
  it('navigates inside the app only', async () => {
    await assistant.start();
    h.opts!.events.action({ kind: 'navigate', url: '/memory/p_ab12cd34ef' });
    expect(window.location.pathname).toBe('/memory/p_ab12cd34ef');
    h.opts!.events.action({ kind: 'navigate', url: 'https://example.com/x' });
    h.opts!.events.action({ kind: 'navigate', url: '//example.com/x' });
    expect(window.location.pathname).toBe('/memory/p_ab12cd34ef');
  });

  it('connects to a NextCode chat and back', async () => {
    await assistant.start();
    h.opts!.events.action({ kind: 'nextcode', sessionId: 's_nc1', title: 'Checkout Midtrans' });
    h.opts!.events.action({ kind: 'nextcode', sessionId: 's_nc1', title: 'Checkout Midtrans' });
    expect(assistant.get().nextcode).toEqual({ sessionId: 's_nc1', title: 'Checkout Midtrans' });
    expect(assistant.get().items.filter((i) => i.kind === 'notice')).toHaveLength(1);
    assistant.leaveNextcode();
    expect(assistant.get().nextcode).toBeUndefined();
    // the hub sends the next turns to the assistant again
    expect(voiceApi.talk).toHaveBeenCalledWith(SESSION.id, '');
  });

  it('stops when the hub no longer knows its session', async () => {
    await assistant.start();
    h.gone?.('vs_other');
    expect(assistant.get().state).not.toBe('error');
    h.gone?.(SESSION.id);
    expect(assistant.get().state).toBe('error');
    expect(assistant.get().error).toMatch(/ended on the hub/);
  });

  it('says what the hub asks it to say', async () => {
    await assistant.start();
    h.opts!.events.action({ kind: 'say', text: 'Checkout selesai.' });
    expect(h.engine.announce).toHaveBeenCalledWith('Checkout selesai.');
  });

  it('runs voiceAction events of its own session only', async () => {
    await assistant.start();
    hubStore.apply({ type: 'voiceAction', voiceSessionId: 'vs_other', action: { kind: 'nextcode', sessionId: 's_x', title: 'X' } } as never);
    expect(assistant.get().nextcode).toBeUndefined();
    hubStore.apply({ type: 'voiceAction', voiceSessionId: 'vs_ab12', action: { kind: 'nextcode', sessionId: 's_nc1', title: 'Checkout' } } as never);
    expect(assistant.get().nextcode?.sessionId).toBe('s_nc1');
  });
});

describe('closing by itself', () => {
  it('closes after idleCloseSec without speech while listening', async () => {
    await assistant.start();
    await vi.advanceTimersByTimeAsync(100_000);
    h.opts!.events.item({ id: 'u1', kind: 'user', text: 'halo', final: true });
    await vi.advanceTimersByTimeAsync(100_000);
    expect(assistant.get().open).toBe(true);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(assistant.get().open).toBe(false);
    expect(voiceApi.close).toHaveBeenCalledWith('vs_ab12');
  });

  it('does not close while thinking or speaking', async () => {
    await assistant.start();
    h.opts!.events.state('thinking');
    await vi.advanceTimersByTimeAsync(300_000);
    expect(assistant.get().open).toBe(true);
  });

  it('closes when the tab stays hidden for a minute', async () => {
    await assistant.start();
    hidden = true;
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(30_000);
    hidden = false;
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(40_000);
    expect(assistant.get().open).toBe(true);
    hidden = true;
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(61_000);
    expect(assistant.get().open).toBe(false);
  });
});

describe('attention while open', () => {
  const att = (id: string, kind: string, sessionId: string, handle: string) =>
    ({ type: 'attention', attention: { id, seq: 1, kind, sessionId, handle, agent: 'claude', machineName: 'This PC', projectId: 'p_ab12cd34ef', workspaceId: 'w_1', title: '', body: '', at: '' } }) as never;

  it('says who needs the owner, in one sentence per burst', async () => {
    await assistant.start();
    hubStore.apply(att('a1', 'needsYou', 's_1', 'Arkan'));
    hubStore.apply(att('a2', 'needsYou', 's_2', 'Bintang'));
    hubStore.apply(att('a3', 'needsYou', 's_voicechat', 'voice'));
    hubStore.apply(att('a4', 'error', 's_3', 'Citra'));
    await vi.advanceTimersByTimeAsync(800);
    expect(h.engine!.announce).toHaveBeenCalledTimes(1);
    const line = vi.mocked(h.engine!.announce).mock.calls[0][0];
    expect(line).toContain('Arkan');
    expect(line).toContain('Bintang');
    expect(line).not.toContain('voice');
  });
});

describe('helpers', () => {
  it('reads the page context', () => {
    expect(contextOf('/')).toEqual({ route: '/' });
    expect(contextOf('/memory/p_ab12cd34ef', '?q=1')).toEqual({ route: '/memory/p_ab12cd34ef?q=1', projectId: 'p_ab12cd34ef' });
  });

  it('keeps Ctrl+Space away from consoles and fields', () => {
    const key = (target: EventTarget | null, o: Partial<KeyboardEvent> = {}) =>
      isAssistantShortcut({ code: 'Space', key: ' ', ctrlKey: true, metaKey: false, altKey: false, shiftKey: false, repeat: false, target, ...o });
    document.body.innerHTML = `
      <div class="xterm"><textarea class="xterm-helper-textarea"></textarea></div>
      <input id="field" />
      <div contenteditable="true" id="ce"><span id="inner">x</span></div>
      <div class="cm-editor"><div id="cm">x</div></div>
      <div class="asst-panel"><input id="mine" /></div>
      <button id="btn">b</button>`;
    const $ = (s: string) => document.querySelector(s);
    expect(key(document.body)).toBe(true);
    expect(key($('#btn'))).toBe(true);
    expect(key($('.xterm-helper-textarea'))).toBe(false);
    expect(key($('#field'))).toBe(false);
    expect(key($('#inner'))).toBe(false);
    expect(key($('#cm'))).toBe(false);
    expect(key($('#mine'))).toBe(true);
    expect(key(document.body, { metaKey: true })).toBe(false);
    expect(key(document.body, { ctrlKey: false })).toBe(false);
    expect(key(document.body, { repeat: true })).toBe(false);
    expect(key(document.body, { code: 'KeyA', key: 'a' })).toBe(false);
  });
});
