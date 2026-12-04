// The `realtime` engine (docs/API-voice.md §1, §3.3): OpenAI Realtime speech to speech over
// WebRTC. The hub trades the SDP offer for the answer with the provider's key; the model does its
// own turn taking (semantic VAD, barge-in on the server), and its function calls run as hub tools
// (§3.4). RealtimeHandler is the data channel's logic, apart from WebRTC so it can be tested.

import { voiceApi } from '../api';
import type { ClientAction, Engine, EngineEvents, EngineOptions, ToolResult, TranscriptItem, VoiceUsage } from '../types';
import { channelOpen, closeRtc, openRtc, type RtcCall } from './media';
import { errText, localId, msg } from './text';
import { toolLabel } from './tools';

type Tokens = NonNullable<VoiceUsage['tokens']>;

export const zeroTokens = (): Tokens => ({ audioIn: 0, audioInCached: 0, audioOut: 0, textIn: 0, textInCached: 0, textOut: 0 });

interface UsageDetails {
  text_tokens?: number;
  audio_tokens?: number;
  cached_tokens?: number;
  cached_tokens_details?: { text_tokens?: number; audio_tokens?: number };
}

/** Adds one `response.done` usage to the sum: uncached and cached input apart, as the hub prices them. */
export function addUsage(t: Tokens, u: { input_token_details?: UsageDetails; output_token_details?: UsageDetails } | undefined): Tokens {
  if (!u) return t;
  const i = u.input_token_details ?? {};
  const o = u.output_token_details ?? {};
  const audio = i.audio_tokens ?? 0;
  const text = i.text_tokens ?? 0;
  const cached = i.cached_tokens ?? 0;
  let cAudio: number;
  let cText: number;
  if (i.cached_tokens_details) {
    cAudio = i.cached_tokens_details.audio_tokens ?? 0;
    cText = i.cached_tokens_details.text_tokens ?? 0;
  } else {
    // no breakdown: the cache is mostly the conversation's audio
    cAudio = Math.min(cached, audio);
    cText = Math.min(cached - cAudio, text);
  }
  return {
    // totals, cached tokens included: the hub takes the cached part out (docs/API-voice.md §3.3)
    audioIn: t.audioIn + audio,
    audioInCached: t.audioInCached + cAudio,
    audioOut: t.audioOut + (o.audio_tokens ?? 0),
    textIn: t.textIn + text,
    textInCached: t.textInCached + cText,
    textOut: t.textOut + (o.text_tokens ?? 0),
  };
}

export interface RealtimeDeps {
  sessionId: string;
  lang: 'id' | 'en';
  send(ev: Record<string, unknown>): void;
  tool(sessionId: string, name: string, args: unknown): Promise<ToolResult>;
  events: EngineEvents;
}

type ServerEvent = { type: string; [k: string]: any };

export class RealtimeHandler {
  tokens = zeroTokens();
  private responding = false;
  private wantResponse = false;
  private pending: Promise<void>[] = [];
  private user = new Map<string, string>();
  private said = new Map<string, string>();
  private confirms = new Map<string, { itemId: string; question: string }>();
  private state: string = 'connecting';
  private audioOn = false;

  constructor(private d: RealtimeDeps) {}

  private setState(s: Parameters<EngineEvents['state']>[0]) {
    if (s === this.state) return;
    this.state = s;
    this.d.events.state(s);
  }

  /** Where the engine rests: listening, or waiting on a confirmation. */
  private rest() {
    this.setState(this.confirms.size ? 'confirm' : 'listening');
  }

  private notice(text: string) {
    this.d.events.item({ id: localId('n'), kind: 'notice', text });
  }

  /** Asks the model to answer now, or once the response it is giving is done. */
  requestResponse() {
    if (this.responding) {
      this.wantResponse = true;
      return;
    }
    this.responding = true;
    this.d.send({ type: 'response.create' });
  }

  private message(role: 'user' | 'system', text: string) {
    this.d.send({ type: 'conversation.item.create', item: { type: 'message', role, content: [{ type: 'input_text', text }] } });
  }

  async handle(ev: ServerEvent): Promise<void> {
    switch (ev.type) {
      case 'session.created':
        this.rest();
        return;
      case 'input_audio_buffer.speech_started':
        this.audioOn = false;
        this.setState('listening');
        return;
      case 'input_audio_buffer.speech_stopped':
        if (ev.item_id && !this.user.has(ev.item_id)) {
          this.user.set(ev.item_id, '');
          this.d.events.item({ id: ev.item_id, kind: 'user', text: '…', final: false });
        }
        this.setState('thinking');
        return;
      case 'conversation.item.input_audio_transcription.delta': {
        const text = (this.user.get(ev.item_id) ?? '') + (ev.delta ?? '');
        this.user.set(ev.item_id, text);
        this.d.events.item({ id: ev.item_id, kind: 'user', text, final: false });
        return;
      }
      case 'conversation.item.input_audio_transcription.completed': {
        const text = String(ev.transcript ?? this.user.get(ev.item_id) ?? '').trim();
        this.user.set(ev.item_id, text);
        this.d.events.item({ id: ev.item_id, kind: 'user', text: text || '…', final: true });
        return;
      }
      case 'conversation.item.input_audio_transcription.failed':
        this.d.events.item({ id: ev.item_id, kind: 'user', text: this.user.get(ev.item_id) || '…', final: true });
        return;
      case 'response.created':
        this.responding = true;
        if (this.state !== 'speaking') this.setState('thinking');
        return;
      case 'response.output_audio_transcript.delta':
      case 'response.output_text.delta': {
        const text = (this.said.get(ev.item_id) ?? '') + (ev.delta ?? '');
        this.said.set(ev.item_id, text);
        this.d.events.item({ id: ev.item_id, kind: 'assistant', text, final: false });
        if (ev.type === 'response.output_audio_transcript.delta') this.setState('speaking');
        return;
      }
      case 'response.output_audio_transcript.done':
      case 'response.output_text.done': {
        const text = String(ev.transcript ?? ev.text ?? this.said.get(ev.item_id) ?? '');
        this.said.set(ev.item_id, text);
        this.d.events.item({ id: ev.item_id, kind: 'assistant', text, final: true });
        return;
      }
      case 'output_audio_buffer.started':
        this.audioOn = true;
        this.setState('speaking');
        return;
      case 'output_audio_buffer.stopped':
      case 'output_audio_buffer.cleared':
        this.audioOn = false;
        if (!this.responding && !this.pending.length) this.rest();
        return;
      case 'response.function_call_arguments.done':
        this.pending.push(this.runTool(String(ev.call_id), String(ev.name), String(ev.arguments ?? '{}')));
        return;
      case 'response.done': {
        const r = ev.response ?? {};
        this.tokens = addUsage(this.tokens, r.usage);
        this.responding = false;
        if (r.status === 'failed') this.notice(r.status_details?.error?.message ?? 'response failed');
        if (this.pending.length) {
          const calls = this.pending;
          this.pending = [];
          await Promise.all(calls);
          this.wantResponse = false;
          this.requestResponse();
          return;
        }
        if (this.wantResponse) {
          this.wantResponse = false;
          this.requestResponse();
          return;
        }
        // a response without speech (or with its speech over) leaves the floor to the owner
        if (!this.audioOn) this.rest();
        return;
      }
      case 'error': {
        const e = ev.error ?? {};
        if (e.code === 'response_cancel_not_active') return;
        if (e.code === 'conversation_already_has_active_response') {
          this.wantResponse = true;
          return;
        }
        this.notice(String(e.message ?? 'error'));
        return;
      }
    }
  }

  private async runTool(callId: string, name: string, argsJson: string) {
    let args: Record<string, unknown> = {};
    try {
      args = JSON.parse(argsJson || '{}') as Record<string, unknown>;
    } catch {
      /* the model's arguments were not JSON: the tool says what it misses */
    }
    const id = `tool_${callId}`;
    const card: TranscriptItem = { id, kind: 'tool', name, label: toolLabel(name, args, this.d.lang) };
    this.d.events.item(card);
    let result: ToolResult;
    try {
      result = await this.d.tool(this.d.sessionId, name, args);
    } catch (err) {
      result = { ok: false, error: errText(err) };
    }
    this.d.events.item({ ...card, ok: result.ok, detail: result.say ?? result.error });
    if (name === 'confirm' && typeof args.confirmId === 'string') this.confirmed(args.confirmId, args.yes === true);
    if (result.action) this.d.events.action(result.action as ClientAction);
    if (result.needsConfirm) this.askConfirm(result.needsConfirm.confirmId, result.needsConfirm.question);
    this.d.send({ type: 'conversation.item.create', item: { type: 'function_call_output', call_id: callId, output: JSON.stringify(result) } });
  }

  private askConfirm(confirmId: string, question: string) {
    const itemId = `confirm_${confirmId}`;
    this.confirms.set(confirmId, { itemId, question });
    this.d.events.item({ id: itemId, kind: 'confirm', confirmId, question });
  }

  private confirmed(confirmId: string, yes: boolean) {
    const c = this.confirms.get(confirmId);
    if (!c) return;
    this.confirms.delete(confirmId);
    this.d.events.item({ id: c.itemId, kind: 'confirm', confirmId, question: c.question, done: yes ? 'yes' : 'no' });
  }

  /** The owner answered a confirmation on screen: the hub runs or drops it, and the model hears how it went. */
  async confirm(confirmId: string, yes: boolean) {
    const question = this.confirms.get(confirmId)?.question ?? '';
    this.confirmed(confirmId, yes);
    let result: ToolResult;
    try {
      result = await this.d.tool(this.d.sessionId, 'confirm', { confirmId, yes });
    } catch (err) {
      result = { ok: false, error: errText(err) };
    }
    if (result.action) this.d.events.action(result.action);
    this.message(
      'system',
      `The owner answered "${yes ? 'yes' : 'no'}" on screen to the confirmation "${question}" (confirmId ${confirmId}); it is done, do not call confirm for it again. Result: ${JSON.stringify(result)}. Tell the owner the outcome in one short sentence.`,
    );
    this.requestResponse();
  }

  sendText(text: string) {
    this.d.events.item({ id: localId('u'), kind: 'user', text, final: true });
    this.message('user', text);
    this.setState('thinking');
    this.requestResponse();
  }

  announce(text: string) {
    this.message('system', `Tell the owner this now, briefly and in their language, in your own words: ${text}`);
    this.requestResponse();
  }

  interrupt() {
    if (this.responding) this.d.send({ type: 'response.cancel' });
    this.d.send({ type: 'output_audio_buffer.clear' });
    this.wantResponse = false;
    this.audioOn = false;
    this.rest();
  }

  hasUsage() {
    return Object.values(this.tokens).some((n) => n > 0);
  }
}

export class RealtimeEngine implements Engine {
  readonly kind = 'realtime' as const;
  private call: RtcCall | null = null;
  private h: RealtimeHandler;
  private stopping = false;
  private lang: 'id' | 'en';

  constructor(private o: EngineOptions) {
    this.lang = o.session.language ?? o.settings.language;
    this.h = new RealtimeHandler({
      sessionId: o.session.id,
      lang: this.lang,
      send: (ev) => {
        if (this.call?.dc.readyState === 'open') this.call.dc.send(JSON.stringify(ev));
      },
      tool: voiceApi.tool,
      events: o.events,
    });
  }

  async start() {
    const ev = this.o.events;
    ev.state('connecting');
    let call: RtcCall;
    try {
      call = await openRtc(this.lang, ev.level, (offer) => voiceApi.realtime(this.o.session.id, offer));
    } catch (err) {
      throw new Error(`${msg(this.lang, 'connectFailed')}: ${errText(err)}`, { cause: err });
    }
    if (this.stopping) {
      closeRtc(call);
      return;
    }
    this.call = call;
    call.dc.onmessage = (e) => {
      let data: ServerEvent;
      try {
        data = JSON.parse(String(e.data)) as ServerEvent;
      } catch {
        return;
      }
      void this.h.handle(data);
    };
    call.pc.onconnectionstatechange = () => {
      if (!this.stopping && call.pc.connectionState === 'failed') ev.error(msg(this.lang, 'connectionLost'));
    };
    call.dc.onclose = () => {
      if (!this.stopping) ev.error(msg(this.lang, 'connectionLost'));
    };
    await channelOpen(call.dc);
    ev.state('listening');
  }

  announce(text: string) {
    this.h.announce(text);
  }

  sendText(text: string) {
    this.h.sendText(text);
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
    this.stopping = true;
    const call = this.call;
    this.call = null;
    closeRtc(call);
    if (this.h.hasUsage()) {
      await voiceApi.usage(this.o.session.id, { engine: 'realtime', model: this.o.settings.realtimeModel, tokens: this.h.tokens }).catch(() => undefined);
    }
  }
}
