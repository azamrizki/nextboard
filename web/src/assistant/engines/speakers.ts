// How the pipeline speaks (settings.voice.speak, docs/API-voice.md §1): the browser's own
// speechSynthesis, or the hub's TTS (Piper or OpenAI) one sentence at a time, played through the
// AudioContext (decodeAudioData + AudioBufferSourceNode: no blob: URLs under the CSP).

import { pickVoice } from '../../voice/speech';
import { isAbort, splitSentences } from './text';

export interface Speaker {
  /** Says text (already cleaned for speech); resolves when it is said or stopped. `onAudio` when the first sound plays. */
  speak(text: string, onAudio?: () => void): Promise<void>;
  /** Stops at once. */
  stop(): void;
  /** The speaker's level now, 0..1. */
  level(): number;
  destroy(): void;
}

let voices: Promise<SpeechSynthesisVoice[]> | null = null;

function loadVoices(): Promise<SpeechSynthesisVoice[]> {
  const now = window.speechSynthesis.getVoices();
  if (now.length) return Promise.resolve(now);
  voices ??= new Promise((resolve) => {
    const done = () => resolve(window.speechSynthesis.getVoices());
    window.speechSynthesis.addEventListener?.('voiceschanged', done, { once: true });
    setTimeout(done, 1000);
  });
  return voices;
}

/** speechSynthesis: an utterance per sentence (Chrome cuts long ones off), the device's best voice for the language. */
export class BrowserSpeaker implements Speaker {
  private seq = 0;
  private active = false;
  private since = 0;

  constructor(private lang: string) {}

  static supported() {
    return typeof window !== 'undefined' && typeof window.speechSynthesis !== 'undefined';
  }

  async speak(text: string, onAudio?: () => void): Promise<void> {
    const my = ++this.seq;
    const synth = window.speechSynthesis;
    const list = await loadVoices();
    if (my !== this.seq) return;
    const voice = pickVoice(list, this.lang, '');
    const parts = splitSentences(text, 280);
    if (synth.paused) synth.resume();
    this.active = true;
    this.since = performance.now();
    let first = true;
    try {
      for (const p of parts) {
        if (my !== this.seq) return;
        await new Promise<void>((resolve) => {
          const u = new SpeechSynthesisUtterance(p);
          u.lang = voice?.lang ?? this.lang;
          if (voice) u.voice = voice;
          u.onstart = () => {
            if (first) onAudio?.();
            first = false;
          };
          u.onend = () => resolve();
          u.onerror = () => resolve();
          synth.speak(u);
        });
      }
    } finally {
      if (my === this.seq) this.active = false;
    }
  }

  stop() {
    this.seq++;
    this.active = false;
    try {
      window.speechSynthesis.cancel();
    } catch {
      /* no speech */
    }
  }

  /** The browser's speech cannot be measured: a calm pulse while it talks. */
  level() {
    if (!this.active) return 0;
    const t = (performance.now() - this.since) / 1000;
    return 0.25 + 0.2 * Math.abs(Math.sin(t * 5.3) * Math.sin(t * 2.1));
  }

  destroy() {
    this.stop();
  }
}

export type FetchTts = (text: string, signal: AbortSignal) => Promise<ArrayBuffer>;

/**
 * The hub's TTS: a sentence's audio is fetched while the one before plays, decoded by the
 * AudioContext and played through `out` (an analyser for the orb, then the speakers).
 */
export class HubSpeaker implements Speaker {
  private seq = 0;
  private ctl: AbortController | null = null;
  private src: AudioBufferSourceNode | null = null;
  private buf = new Float32Array(512);
  chars = 0;

  constructor(
    private ctx: AudioContext,
    private out: AnalyserNode,
    private fetchTts: FetchTts,
  ) {
    out.connect(ctx.destination);
  }

  async speak(text: string, onAudio?: () => void): Promise<void> {
    this.stop();
    const my = ++this.seq;
    const ctl = new AbortController();
    this.ctl = ctl;
    const parts = splitSentences(text, 500);
    const fetches: Promise<ArrayBuffer>[] = [];
    const get = (i: number) => {
      if (i < parts.length && !fetches[i]) {
        fetches[i] = this.fetchTts(parts[i], ctl.signal);
        fetches[i].catch(() => undefined); // awaited below; a stop leaves it
        this.chars += parts[i].length;
      }
      return fetches[i];
    };
    let first = true;
    for (let i = 0; i < parts.length; i++) {
      let bytes: ArrayBuffer;
      try {
        bytes = await get(i);
      } catch (err) {
        if (isAbort(err) || my !== this.seq) return;
        throw err;
      }
      get(i + 1); // the next sentence is on its way while this one plays
      if (my !== this.seq) return;
      const audio = await this.ctx.decodeAudioData(bytes.slice(0));
      if (my !== this.seq) return;
      await new Promise<void>((resolve) => {
        const s = this.ctx.createBufferSource();
        s.buffer = audio;
        s.connect(this.out);
        s.onended = () => resolve();
        this.src = s;
        s.start();
        if (first) onAudio?.();
        first = false;
      });
      if (my !== this.seq) return;
    }
    this.src = null;
  }

  stop() {
    this.seq++;
    this.ctl?.abort();
    this.ctl = null;
    const s = this.src;
    this.src = null;
    if (s) {
      // the promise waiting on it ends with it
      try {
        s.stop();
      } catch {
        s.onended?.(new Event('ended'));
      }
    }
  }

  level() {
    if (!this.src) return 0;
    this.out.getFloatTimeDomainData(this.buf);
    let sum = 0;
    for (let i = 0; i < this.buf.length; i++) sum += this.buf[i] * this.buf[i];
    return Math.min(1, Math.sqrt(Math.sqrt(sum / this.buf.length)) * 1.6);
  }

  destroy() {
    this.stop();
    this.out.disconnect();
  }
}
