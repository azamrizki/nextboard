import { describe, expect, it, vi } from 'vitest';
import type { AssistantState, ClientAction, EngineEvents, TranscriptItem, TurnReply } from '../types';
import { isEcho, PipelineCore } from './pipeline';
import type { Speaker } from './speakers';

class FakeSpeaker implements Speaker {
  said: string[] = [];
  stops = 0;
  private done: (() => void) | null = null;
  private onAudio: (() => void) | undefined;
  speak(text: string, onAudio?: () => void) {
    this.said.push(text);
    this.onAudio = onAudio;
    return new Promise<void>((r) => (this.done = r));
  }
  /** The first sound plays. */
  sound() {
    this.onAudio?.();
  }
  /** The line is said to its end. */
  finish() {
    const d = this.done;
    this.done = null;
    d?.();
  }
  stop() {
    this.stops++;
    this.finish();
  }
  level() {
    return 0;
  }
  destroy() {}
}

function setup(turn: (text: string, signal?: AbortSignal) => Promise<TurnReply>, stt?: (wav: Blob) => Promise<{ text: string; seconds: number }>) {
  let now = 1000;
  const states: AssistantState[] = [];
  const items: TranscriptItem[] = [];
  const actions: ClientAction[] = [];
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
  const speaker = new FakeSpeaker();
  const turnSpy = vi.fn((_: string, text: string, signal?: AbortSignal) => turn(text, signal));
  const core = new PipelineCore({
    sessionId: 'v1',
    lang: 'id',
    events,
    speaker,
    turn: turnSpy,
    tool: async () => ({ ok: true, say: 'Sudah dihentikan.' }),
    stt: stt ? (wav) => stt(wav) : undefined,
    now: () => now,
  });
  core.setState('listening');
  states.length = 0;
  return { core, speaker, states, items, actions, turnSpy, advance: (ms: number) => (now += ms) };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

describe('PipelineCore', () => {
  it('hears, thinks, speaks the cleaned reply, runs actions, listens again', async () => {
    const nav: ClientAction = { kind: 'navigate', url: '/p/x/board' };
    const { core, speaker, states, items, actions, turnSpy } = setup(async () => ({ reply: '**Arkan** butuh kamu.', actions: [nav] }));
    core.interim('siapa butuh');
    core.final('siapa butuh aku');
    await flush();
    expect(turnSpy).toHaveBeenCalledWith('v1', 'siapa butuh aku', expect.any(AbortSignal));
    expect(actions).toEqual([nav]);
    expect(speaker.said).toEqual(['Arkan butuh kamu.']);
    expect(items).toMatchObject([
      { kind: 'user', text: 'siapa butuh aku', final: true },
      { kind: 'assistant', text: '**Arkan** butuh kamu.' },
    ]);
    speaker.finish();
    await flush();
    expect(states).toEqual(['thinking', 'speaking', 'listening']);
  });

  it('stops speaking when the owner talks over it, but not in the first moments of playback', async () => {
    const { core, speaker, states, advance } = setup(async () => ({ reply: 'Ini jawaban yang panjang.', actions: [] }));
    void core.utterance('halo');
    await flush();
    speaker.sound();
    core.speechStart(); // the speakers in the mic, just after the sound began
    expect(core.isSpeaking()).toBe(true);
    void core.speechEnd(new Float32Array(1600)); // that segment is dropped
    expect(core.isSpeaking()).toBe(true);
    advance(400);
    core.speechStart(); // the owner, later
    expect(core.isSpeaking()).toBe(false);
    expect(speaker.stops).toBeGreaterThan(0);
    expect(states[states.length - 1]).toBe('listening');
  });

  it('lets the recognizer alone never cut the assistant off (it hears the speakers too)', async () => {
    const { core } = setup(async () => ({ reply: 'Jawaban.', actions: [] }));
    void core.utterance('halo');
    await flush();
    core.speechStart(true);
    core.final('jawaban'); // its own voice
    expect(core.isSpeaking()).toBe(true);
  });

  it('gives up a turn still waiting when the owner finishes speaking again', async () => {
    const signals: AbortSignal[] = [];
    const { core, turnSpy, speaker } = setup(
      (text, signal) =>
        new Promise((resolve, reject) => {
          signals.push(signal!);
          if (text === 'pertama') signal!.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
          else resolve({ reply: 'Oke kedua.', actions: [] });
        }),
    );
    void core.utterance('pertama');
    await flush();
    void core.utterance('kedua');
    await flush();
    expect(turnSpy).toHaveBeenCalledTimes(2);
    expect(signals[0].aborted).toBe(true);
    expect(speaker.said).toEqual(['Oke kedua.']);
  });

  it('transcribes VAD segments through the hub and counts their seconds', async () => {
    const stt = vi.fn(async () => ({ text: 'buka papan', seconds: 1.5 }));
    const { core, turnSpy } = setup(async () => ({ reply: '', actions: [] }), stt);
    await core.speechEnd(new Float32Array(16000));
    await flush();
    expect(stt).toHaveBeenCalledTimes(1);
    const wav = (stt.mock.calls[0] as unknown as [Blob])[0];
    expect(wav.type).toBe('audio/wav');
    expect(wav.size).toBe(44 + 32000);
    expect(turnSpy).toHaveBeenCalledWith('v1', 'buka papan', expect.any(AbortSignal));
    expect(core.sttSeconds).toBe(1.5);
  });

  it('drops what the recognizer hears of the assistant right after it spoke', async () => {
    const { core, speaker, turnSpy } = setup(async () => ({ reply: 'Arkan sedang menulis tes sekarang.', actions: [] }));
    void core.utterance('arkan ngapain');
    await flush();
    speaker.finish();
    await flush();
    core.final('arkan sedang menulis tes');
    await flush();
    expect(turnSpy).toHaveBeenCalledTimes(1);
    core.final('kirim ke bintang');
    await flush();
    expect(turnSpy).toHaveBeenCalledTimes(2);
  });

  it('queues an announcement behind the running answer', async () => {
    const { core, speaker } = setup(async () => ({ reply: 'Jawaban.', actions: [] }));
    void core.utterance('halo');
    await flush();
    core.announce('Bintang selesai.');
    expect(speaker.said).toEqual(['Jawaban.']);
    speaker.finish();
    await flush();
    expect(speaker.said).toEqual(['Jawaban.', 'Bintang selesai.']);
  });

  it('confirms through the hub and says the result', async () => {
    const { core, speaker } = setup(async () => ({ reply: '', actions: [] }));
    await core.confirm('k1', true);
    expect(speaker.said).toEqual(['Sudah dihentikan.']);
  });

  it('a failed turn is a notice, not the end', async () => {
    const { core, items, states } = setup(async () => {
      throw new Error('boom');
    });
    await core.utterance('halo');
    expect(items[items.length - 1]).toMatchObject({ kind: 'notice' });
    expect(states[states.length - 1]).toBe('listening');
  });
});

describe('isEcho', () => {
  it('knows the assistant own words', () => {
    expect(isEcho('Arkan sedang menulis', 'Arkan sedang menulis tes.')).toBe(true);
    expect(isEcho('kirim ke Bintang', 'Arkan sedang menulis tes.')).toBe(false);
    expect(isEcho('', 'apa saja')).toBe(true);
  });
});
