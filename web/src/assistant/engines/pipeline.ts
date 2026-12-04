// The `pipeline` engine (docs/API-voice.md §1), free by default: the browser finds the owner's
// turns (Silero VAD), hears them (`listen`: Web Speech, or the hub's STT on a 16 kHz WAV), the
// voice NextCode chat thinks (POST …/turn), and the reply is spoken (`speak`: speechSynthesis, or
// the hub's TTS sentence by sentence). The owner talking over the assistant stops it at once
// (barge-in), and a turn still waiting when they finish speaking again is given up (the hub
// interrupts it). PipelineCore is that logic, apart from the browser's audio so it can be tested.

import { ApiError } from '../../api';
import { voiceApi } from '../api';
import type { AssistantState, Engine, EngineEvents, EngineOptions, ToolResult, TurnReply } from '../types';
import { audioContext, Levels, openMic, stopStream } from './media';
import { BrowserRecognizer } from './recognizer';
import { BrowserSpeaker, HubSpeaker, type Speaker } from './speakers';
import { bcp47, cleanForSpeech, errText, isAbort, localId, msg } from './text';
import { createVad, type Vad } from './vad';
import { encodeWav } from './wav';

/** The owner's voice in the first moments of playback may be the speakers in the mic: not a barge-in yet. */
export const ECHO_GRACE_MS = 250;

/** Recognized text that is mostly the words the assistant just said is its own voice coming back. */
export function isEcho(heard: string, said: string): boolean {
  const words = (s: string) => s.toLowerCase().normalize('NFKD').replace(/[^\p{L}\p{N}\s]/gu, ' ').split(/\s+/).filter(Boolean);
  const h = words(heard);
  if (!h.length) return true;
  const s = new Set(words(said));
  if (!s.size) return false;
  return h.filter((w) => s.has(w)).length / h.length >= 0.6;
}

export interface CoreDeps {
  sessionId: string;
  lang: 'id' | 'en';
  events: EngineEvents;
  speaker: Speaker;
  turn(sessionId: string, text: string, signal?: AbortSignal): Promise<TurnReply>;
  tool(sessionId: string, name: string, args: unknown): Promise<ToolResult>;
  /** Speech to text for VAD segments (openai / whisper hearing). */
  stt?(wav: Blob, language: string, signal?: AbortSignal): Promise<{ text: string; seconds: number }>;
  now?(): number;
}

export class PipelineCore {
  state: AssistantState = 'connecting';
  sttSeconds = 0;
  private inflight: AbortController | null = null;
  private sttCtl: AbortController | null = null;
  private speaking = false;
  private speakSeq = 0;
  private audioAt = -Infinity;
  private lastSaid = '';
  private saidEndedAt = -Infinity;
  /** The VAD's current segment began inside the echo grace: it is not the owner's turn. */
  private ignoreSegment = false;
  private queue: string[] = [];
  private interimId: string | null = null;
  private now: () => number;

  constructor(private d: CoreDeps) {
    this.now = d.now ?? (() => performance.now());
  }

  setState(s: AssistantState) {
    if (s === this.state) return;
    this.state = s;
    this.d.events.state(s);
  }

  private notice(text: string) {
    this.d.events.item({ id: localId('n'), kind: 'notice', text });
  }

  isSpeaking() {
    return this.speaking;
  }

  /** The VAD heard the owner start (or the recognizer did, with `fromRecognizer`). */
  speechStart(fromRecognizer = false) {
    if (!this.speaking) {
      this.ignoreSegment = false;
      return;
    }
    // the recognizer hears the speakers too: only the echo-cancelled VAD may cut the assistant off
    if (fromRecognizer) return;
    if (this.now() - this.audioAt < ECHO_GRACE_MS) {
      this.ignoreSegment = true;
      return;
    }
    this.bargeIn();
  }

  /** The owner talks over the assistant: it stops now and listens. */
  bargeIn() {
    this.ignoreSegment = false;
    this.queue = [];
    this.stopSpeaking();
    this.setState('listening');
  }

  private stopSpeaking() {
    if (!this.speaking) return;
    this.speakSeq++;
    this.speaking = false;
    this.saidEndedAt = this.now();
    this.d.speaker.stop();
  }

  /** The VAD's segment of the owner's speech (openai / whisper hearing). */
  async speechEnd(audio: Float32Array) {
    if (this.ignoreSegment || this.speaking) {
      this.ignoreSegment = false;
      return;
    }
    if (!this.d.stt) return;
    this.sttCtl?.abort();
    const ctl = new AbortController();
    this.sttCtl = ctl;
    if (!this.inflight) this.setState('thinking');
    let text = '';
    try {
      const r = await this.d.stt(new Blob([encodeWav(audio, 16000)], { type: 'audio/wav' }), this.d.lang, ctl.signal);
      text = r.text.trim();
      this.sttSeconds += r.seconds || audio.length / 16000;
    } catch (err) {
      if (ctl.signal.aborted || isAbort(err)) return;
      this.notice(`${msg(this.d.lang, 'sttFailed')}: ${errText(err)}`);
    } finally {
      if (this.sttCtl === ctl) this.sttCtl = null;
    }
    if (ctl.signal.aborted) return;
    if (!text) {
      if (!this.inflight && !this.speaking) this.setState('listening');
      return;
    }
    void this.utterance(text);
  }

  /** The recognizer's running words (browser hearing). */
  interim(text: string) {
    if (this.speaking) return;
    this.interimId ??= localId('u');
    this.d.events.item({ id: this.interimId, kind: 'user', text, final: false });
  }

  /** The recognizer's final words (browser hearing): the owner's turn, unless it is the assistant's own voice. */
  final(text: string) {
    if (this.speaking) return;
    // a recognizer is late: what it hears just after the assistant spoke may be its voice
    if (this.now() - this.saidEndedAt < 1500 && isEcho(text, this.lastSaid)) {
      if (this.interimId) this.d.events.item({ id: this.interimId, kind: 'user', text: '…', final: true });
      this.interimId = null;
      return;
    }
    void this.utterance(text);
  }

  /** One turn of the owner's: the voice chat answers, a turn still waiting is given up. */
  async utterance(raw: string) {
    const text = raw.trim();
    const id = this.interimId ?? localId('u');
    this.interimId = null;
    if (!text) return;
    this.stopSpeaking();
    this.queue = [];
    this.inflight?.abort();
    const ctl = new AbortController();
    this.inflight = ctl;
    this.d.events.item({ id, kind: 'user', text, final: true });
    this.setState('thinking');
    let r: TurnReply;
    try {
      r = await this.d.turn(this.d.sessionId, text, ctl.signal);
    } catch (err) {
      if (ctl.signal.aborted || isAbort(err)) return;
      this.inflight = null;
      this.notice(err instanceof ApiError && err.status === 504 ? msg(this.d.lang, 'timeout') : `${msg(this.d.lang, 'turnFailed')}: ${errText(err)}`);
      this.afterSpeech();
      return;
    }
    if (ctl.signal.aborted) return;
    this.inflight = null;
    for (const a of r.actions ?? []) this.d.events.action(a);
    await this.say(r.reply);
  }

  /** Says a line (a reply, an announcement); resolves when it is said, cut off or replaced. */
  async say(text: string) {
    const spoken = cleanForSpeech(text, this.d.lang);
    if (!spoken) {
      this.afterSpeech();
      return;
    }
    this.d.events.item({ id: localId('a'), kind: 'assistant', text: text.trim(), final: true });
    this.stopSpeaking();
    const my = ++this.speakSeq;
    this.speaking = true;
    this.lastSaid = spoken;
    this.audioAt = -Infinity; // no sound yet: no echo either, the owner may cut in
    this.ignoreSegment = false;
    this.setState('speaking');
    try {
      await this.d.speaker.speak(spoken, () => {
        if (my === this.speakSeq) this.audioAt = this.now();
      });
    } catch (err) {
      if (my === this.speakSeq) this.notice(`${msg(this.d.lang, 'ttsFailed')}: ${errText(err)}`);
    }
    if (my !== this.speakSeq) return;
    this.speaking = false;
    this.saidEndedAt = this.now();
    this.afterSpeech();
  }

  /** Speech is over: what waits is said, else the owner has the floor. */
  private afterSpeech() {
    if (this.inflight || this.sttCtl) {
      this.setState('thinking');
      return;
    }
    const next = this.queue.shift();
    if (next !== undefined) {
      void this.say(next);
      return;
    }
    this.setState('listening');
  }

  /** An announcement: said now, or after what is being said or thought. */
  announce(text: string) {
    if (this.speaking || this.inflight || this.sttCtl) {
      this.queue.push(text);
      return;
    }
    void this.say(text);
  }

  sendText(text: string) {
    this.interimId = null;
    void this.utterance(text);
  }

  /** A confirmation answered on screen: the hub runs or drops it, and the assistant says how it went. */
  async confirm(confirmId: string, yes: boolean) {
    let r: ToolResult;
    try {
      r = await this.d.tool(this.d.sessionId, 'confirm', { confirmId, yes });
    } catch (err) {
      r = { ok: false, error: errText(err) };
    }
    if (r.action) this.d.events.action(r.action);
    const line = r.say ?? (r.ok ? (this.d.lang === 'en' ? (yes ? 'Done.' : 'Cancelled.') : yes ? 'Sudah.' : 'Dibatalkan.') : r.error);
    if (line) this.announce(line);
  }

  interrupt() {
    this.queue = [];
    this.stopSpeaking();
    this.afterSpeech();
  }

  /** Everything given up: speech, the turn, the transcription. */
  close() {
    this.queue = [];
    this.stopSpeaking();
    this.inflight?.abort();
    this.inflight = null;
    this.sttCtl?.abort();
    this.sttCtl = null;
  }
}

export class PipelineEngine implements Engine {
  readonly kind = 'pipeline' as const;
  private core: PipelineCore | null = null;
  private mic: MediaStream | null = null;
  private ctx: AudioContext | null = null;
  private levels: Levels | null = null;
  private vad: Vad | null = null;
  private rec: BrowserRecognizer | null = null;
  private speaker: Speaker | null = null;
  private stopped = false;
  private muted = false;
  private lang: 'id' | 'en';

  constructor(private o: EngineOptions) {
    this.lang = o.session.language ?? o.settings.language;
  }

  async start() {
    const { settings, session, events } = this.o;
    const lang = this.lang;
    events.state('connecting');
    const browserHearing = settings.listen === 'browser';
    if (browserHearing && !BrowserRecognizer.supported()) throw new Error(msg(lang, 'noRecognition'));
    try {
      this.mic = await openMic(lang);
      this.ctx = await audioContext();
      const ctx = this.ctx;
      this.levels = new Levels(ctx);
      this.levels.micStream(this.mic);
      if (settings.speak === 'browser' && BrowserSpeaker.supported()) {
        const s = new BrowserSpeaker(bcp47(lang));
        this.speaker = s;
        this.levels.outLevel(() => s.level());
      } else {
        const voice = settings.speak === 'openai' ? settings.openaiVoice : settings.piperVoice && settings.piperVoice.toLowerCase().startsWith(lang) ? settings.piperVoice : undefined;
        const s = new HubSpeaker(ctx, this.levels.outNode(), (text, signal) => voiceApi.tts(text, voice, signal));
        this.speaker = s;
        this.levels.outLevel(() => s.level());
      }
      const core = new PipelineCore({
        sessionId: session.id,
        lang,
        events,
        speaker: this.speaker,
        turn: voiceApi.turn,
        tool: voiceApi.tool,
        stt: browserHearing ? undefined : voiceApi.stt,
      });
      this.core = core;
      this.vad = await createVad(
        this.mic,
        ctx,
        {
          onSpeechStart: () => !this.muted && core.speechStart(),
          onSpeechEnd: (audio) => {
            if (!this.muted && !browserHearing) void core.speechEnd(audio);
          },
        },
        (why) => {
          console.warn('voice: Silero VAD did not load, energy VAD instead:', why);
          events.item({ id: localId('n'), kind: 'notice', text: msg(lang, 'vadFallback') });
        },
      );
      if (this.stopped) return this.teardown();
      await this.vad.start();
      if (browserHearing) {
        this.rec = new BrowserRecognizer(bcp47(lang), {
          interim: (t) => core.interim(t),
          final: (t) => core.final(t),
          speechStart: () => core.speechStart(true),
          fatal: (code) => events.error(code === 'not-allowed' || code === 'service-not-allowed' ? msg(lang, 'denied') : `${msg(lang, 'noRecognition')} (${code})`),
        });
        if (!this.muted) this.rec.start();
      }
      this.levels.start(events.level);
      core.setState('listening');
    } catch (err) {
      this.teardown();
      throw err;
    }
  }

  announce(text: string) {
    this.core?.announce(text);
  }

  sendText(text: string) {
    this.core?.sendText(text);
  }

  confirm(confirmId: string, yes: boolean) {
    void this.core?.confirm(confirmId, yes);
  }

  interrupt() {
    this.core?.interrupt();
  }

  setMuted(muted: boolean) {
    this.muted = muted;
    this.mic?.getAudioTracks().forEach((t) => (t.enabled = !muted));
    if (this.levels) this.levels.muted = muted;
    if (!this.rec) return;
    if (muted) this.rec.stop();
    else this.rec.start();
  }

  private teardown() {
    this.core?.close();
    this.rec?.stop();
    this.rec = null;
    void this.vad?.destroy().catch(() => undefined);
    this.vad = null;
    this.speaker?.destroy();
    this.levels?.stop();
    stopStream(this.mic);
    this.mic = null;
    void this.ctx?.close().catch(() => undefined);
    this.ctx = null;
  }

  async stop() {
    // the hub records what its speech to text and text to speech cost as they run
    this.stopped = true;
    this.teardown();
  }

}
