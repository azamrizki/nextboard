// The `live` engine (docs/API-voice.md §1, §3.3): GPT-Live over WebRTC with client delegation.
// GPT-Live listens and speaks; when it decides a request needs work it sends
// `session.delegation.created`, and the browser asks the voice NextCode chat (POST …/turn) with what
// the owner said since the last delegation, then hands the reply back as
// `session.commentary.append`, which GPT-Live says in its own words.
// Event names: https://developers.openai.com/api/docs/guides/live-delegation and
// …/live-conversations (session.started, session.input_transcript.delta,
// session.output_transcript.delta, session.delegation.created {delegation:{id}},
// session.commentary.append {event_id, delegation_id, content}, session.instructions.append,
// session.usage.updated {usage:{seconds}}, session.close → session.closed {usage, reason}, error).
// LiveHandler is the data channel's logic, apart from WebRTC so it can be tested.

import { voiceApi } from '../api';
import type { AssistantState, Engine, EngineEvents, EngineOptions, ToolResult, TurnReply } from '../types';
import { channelOpen, closeRtc, openRtc, type RtcCall } from './media';
import { errText, isAbort, localId, msg } from './text';

/** GPT-Live takes up to 500 tokens per append: longer replies go in pieces. */
const APPEND_CHARS = 1500;

/** A delegation that came before its words: how long to wait for the transcript. */
const TRANSCRIPT_WAIT_MS = 1500;

export interface LiveDeps {
  sessionId: string;
  lang: 'id' | 'en';
  send(ev: Record<string, unknown>): void;
  turn(sessionId: string, text: string, signal?: AbortSignal): Promise<TurnReply>;
  tool(sessionId: string, name: string, args: unknown): Promise<ToolResult>;
  events: EngineEvents;
  /** Silences (or unsilences) GPT-Live's audio here: there is no event to cut its speech. */
  muteOutput(muted: boolean): void;
  wait?(ms: number): Promise<void>;
}

type ServerEvent = { type: string; [k: string]: any };

export class LiveHandler {
  seconds = 0;
  standbySeconds: number | undefined;
  reason = '';
  started: Promise<void>;
  closed: Promise<void>;
  closing = false;
  private onStarted!: () => void;
  private onClosed!: () => void;
  private since = '';
  private cur: { id: string; kind: 'user' | 'assistant'; text: string } | null = null;
  private inflight: AbortController | null = null;
  private state: AssistantState = 'connecting';
  private outMuted = false;
  private inputWaiters: (() => void)[] = [];

  constructor(private d: LiveDeps) {
    this.started = new Promise((r) => (this.onStarted = r));
    this.closed = new Promise((r) => (this.onClosed = r));
  }

  private setState(s: AssistantState) {
    if (s === this.state) return;
    this.state = s;
    this.d.events.state(s);
  }

  private wait(ms: number) {
    return this.d.wait ? this.d.wait(ms) : new Promise<void>((r) => setTimeout(r, ms));
  }

  private eventId() {
    return localId('evt_');
  }

  /** Ends the transcript line being written. */
  private finish() {
    if (this.cur) this.d.events.item({ id: this.cur.id, kind: this.cur.kind, text: this.cur.text, final: true });
    this.cur = null;
  }

  private line(kind: 'user' | 'assistant', delta: string) {
    if (this.cur?.kind !== kind) {
      this.finish();
      this.cur = { id: localId(kind === 'user' ? 'u' : 'a'), kind, text: '' };
    }
    this.cur.text += delta;
    this.d.events.item({ id: this.cur.id, kind, text: this.cur.text, final: false });
  }

  private unmute() {
    if (!this.outMuted) return;
    this.outMuted = false;
    this.d.muteOutput(false);
  }

  handle(ev: ServerEvent): void {
    switch (ev.type) {
      case 'session.started':
        this.onStarted();
        this.setState('listening');
        return;
      case 'session.input_transcript.delta': {
        const delta = String(ev.delta ?? '');
        this.since += delta;
        this.line('user', delta);
        this.unmute(); // the owner speaks again after "stop": GPT-Live's next words are heard
        if (this.state !== 'thinking') this.setState('listening');
        this.inputWaiters.splice(0).forEach((w) => w());
        return;
      }
      case 'session.output_transcript.delta':
        this.line('assistant', String(ev.delta ?? ''));
        if (!this.outMuted) this.setState('speaking');
        return;
      case 'session.delegation.created': {
        const id = ev.delegation?.id ?? ev.delegation_id;
        if (typeof id === 'string') void this.delegate(id);
        return;
      }
      case 'session.usage.updated':
        this.usage(ev.usage);
        return;
      case 'session.closed':
        this.usage(ev.usage);
        this.reason = String(ev.reason ?? '');
        this.finish();
        this.onClosed();
        if (!this.closing) {
          if (this.reason && this.reason !== 'close_requested') this.d.events.item({ id: localId('n'), kind: 'notice', text: `GPT-Live: ${this.reason}` });
          this.setState('closed');
        }
        return;
      case 'error': {
        const e = ev.error ?? {};
        this.d.events.item({ id: localId('n'), kind: 'notice', text: String(e.message ?? e.code ?? 'error') });
        return;
      }
    }
  }

  private usage(u: { seconds?: number; standby_seconds?: number } | undefined) {
    if (!u) return;
    // cumulative: the latest replaces the last
    if (typeof u.seconds === 'number') this.seconds = u.seconds;
    if (typeof u.standby_seconds === 'number') this.standbySeconds = u.standby_seconds;
  }

  /** What the owner said since the last delegation: waits a moment when the words come after it. */
  private async request(): Promise<string> {
    if (!this.since.trim()) {
      await Promise.race([new Promise<void>((r) => this.inputWaiters.push(r)), this.wait(TRANSCRIPT_WAIT_MS)]);
      // the rest of the sentence, a breath later
      if (this.since.trim()) await this.wait(300);
    }
    const text = this.since.trim();
    this.since = '';
    return text;
  }

  private append(type: 'session.commentary.append' | 'session.instructions.append', delegationId: string | null, content: string) {
    const parts = content.length > APPEND_CHARS ? (content.match(new RegExp(`[\\s\\S]{1,${APPEND_CHARS}}(?=\\s|$)|[\\s\\S]{1,${APPEND_CHARS}}`, 'g')) ?? [content]) : [content];
    for (const p of parts) this.d.send({ type, event_id: this.eventId(), delegation_id: delegationId, content: p.trim() });
  }

  /** Asks the voice NextCode chat; a delegation still waiting is given up (the hub interrupts its turn). */
  private async ask(text: string): Promise<TurnReply | null> {
    this.inflight?.abort();
    const ctl = new AbortController();
    this.inflight = ctl;
    this.setState('thinking');
    try {
      const r = await this.d.turn(this.d.sessionId, text, ctl.signal);
      if (ctl.signal.aborted) return null;
      r.actions?.forEach((a) => this.d.events.action(a));
      return r;
    } catch (err) {
      if (isAbort(err) || ctl.signal.aborted) return null;
      return { reply: `${msg(this.d.lang, 'turnFailed')}: ${errText(err)}`, actions: [] };
    } finally {
      if (this.inflight === ctl) {
        this.inflight = null;
        if (this.state === 'thinking') this.setState('listening');
      }
    }
  }

  async delegate(delegationId: string) {
    this.finish();
    const text = await this.request();
    if (this.closing) return;
    if (!text) {
      this.append('session.commentary.append', delegationId, "The owner's words were not heard clearly. Ask them to say it again.");
      return;
    }
    const r = await this.ask(text);
    if (!r || this.closing) return;
    this.append('session.commentary.append', delegationId, r.reply.trim() || (this.d.lang === 'en' ? 'Done.' : 'Selesai.'));
  }

  /** Typed text: the voice chat answers, and GPT-Live is told to say the answer. */
  async sendText(text: string) {
    this.finish();
    this.d.events.item({ id: localId('u'), kind: 'user', text, final: true });
    this.unmute();
    const r = await this.ask(text);
    if (!r || this.closing) return;
    this.append('session.instructions.append', null, `The owner typed: "${text}". Your assistant's answer is: "${r.reply}". Say that answer to the owner now, briefly.`);
  }

  announce(text: string) {
    this.unmute();
    this.append('session.instructions.append', null, `Tell the owner this now, briefly and in their language: ${text}`);
  }

  async confirm(confirmId: string, yes: boolean) {
    let result: ToolResult;
    try {
      result = await this.d.tool(this.d.sessionId, 'confirm', { confirmId, yes });
    } catch (err) {
      result = { ok: false, error: errText(err) };
    }
    if (result.action) this.d.events.action(result.action);
    this.append('session.instructions.append', null, `The owner answered "${yes ? 'yes' : 'no'}" on screen to a confirmation. Result: ${result.say ?? result.error ?? (result.ok ? 'done' : 'failed')}. Tell them in one short sentence.`);
  }

  /** Stops GPT-Live's voice here until the owner speaks again (no client event cuts its speech). */
  interrupt() {
    if (!this.outMuted) {
      this.outMuted = true;
      this.d.muteOutput(true);
    }
    this.finish();
    this.setState('listening');
  }

  /** session.close, then up to `ms` for session.closed and its final usage. */
  async close(ms = 3000) {
    this.closing = true;
    this.inflight?.abort();
    this.d.send({ type: 'session.close' });
    await Promise.race([this.closed, this.wait(ms)]);
  }
}

export class LiveEngine implements Engine {
  readonly kind = 'live' as const;
  private call: RtcCall | null = null;
  private h: LiveHandler;
  private stopping = false;
  private lang: 'id' | 'en';

  constructor(private o: EngineOptions) {
    this.lang = o.session.language ?? o.settings.language;
    this.h = new LiveHandler({
      sessionId: o.session.id,
      lang: this.lang,
      send: (ev) => {
        if (this.call?.dc.readyState === 'open') this.call.dc.send(JSON.stringify(ev));
      },
      turn: voiceApi.turn,
      tool: voiceApi.tool,
      events: o.events,
      muteOutput: (m) => {
        if (this.call) this.call.audio.muted = m;
      },
    });
  }

  async start() {
    const ev = this.o.events;
    ev.state('connecting');
    let call: RtcCall;
    try {
      // GPT-Live's guide sends the offer once ICE gathering is done
      call = await openRtc(this.lang, ev.level, async (offer) => (await voiceApi.live(this.o.session.id, offer)).sdp, true);
    } catch (err) {
      throw new Error(`${msg(this.lang, 'connectFailed')}: ${errText(err)}`, { cause: err });
    }
    if (this.stopping) {
      closeRtc(call);
      return;
    }
    this.call = call;
    call.dc.onmessage = (e) => {
      try {
        this.h.handle(JSON.parse(String(e.data)) as ServerEvent);
      } catch {
        /* not JSON */
      }
    };
    call.pc.onconnectionstatechange = () => {
      if (!this.stopping && call.pc.connectionState === 'failed') ev.error(msg(this.lang, 'connectionLost'));
    };
    call.dc.onclose = () => {
      if (!this.stopping && !this.h.closing) ev.error(msg(this.lang, 'connectionLost'));
    };
    await channelOpen(call.dc);
    // the HTTP call started the session: no session.start, only wait for session.started
    let t: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([this.h.started, new Promise<void>((_, rej) => (t = setTimeout(() => rej(new Error(msg(this.lang, 'connectFailed'))), 20000)))]).finally(() => clearTimeout(t));
  }

  announce(text: string) {
    this.h.announce(text);
  }

  sendText(text: string) {
    void this.h.sendText(text);
  }

  confirm(confirmId: string, yes: boolean) {
    void this.h.confirm(confirmId, yes);
  }

  interrupt() {
    this.h.interrupt();
  }

  setMuted(muted: boolean) {
    this.call?.mic.getAudioTracks().forEach((t) => (t.enabled = !muted));
    if (this.call) this.call.levels.muted = muted;
  }

  async stop() {
    if (this.stopping) return;
    this.stopping = true;
    const call = this.call;
    if (call?.dc.readyState === 'open') await this.h.close(3000);
    this.call = null;
    closeRtc(call);
    if (this.h.seconds > 0) {
      const u = { engine: 'live' as const, model: this.o.settings.liveModel, seconds: this.h.seconds, ...(this.h.standbySeconds !== undefined ? { standbySeconds: this.h.standbySeconds } : {}) };
      await voiceApi.usage(this.o.session.id, u).catch(() => undefined);
    }
  }
}
