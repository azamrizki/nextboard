// The voice assistant's controller (docs/API-voice.md §7): one session per tab, opened from a click
// or Ctrl+Space, its transcript, and what the hub's tools ask the browser to do. A plain external
// store read with useSyncExternalStore; the orb's levels have their own listeners, as they change
// many times a second.

import { useSyncExternalStore } from 'react';
import { errorMessage } from '../api';
import { toast } from '../components/Toast';
import { navigate, parseRoute } from '../lib/router';
import type { Attention, HubEvent } from '../lib/types';
import { store as hubStore } from '../store';
import { attentionLine, type LineLang } from '../voice/speech';
import { setAssistantActive } from './active';
import { onVoiceSessionGone, voiceApi } from './api';
import type { AssistantState, ClientAction, Engine, EngineEvents, TranscriptItem, VoiceContext, VoiceSessionInfo, VoiceSettings } from './types';

/** settings.voice as the hub has it by default (§2). */
export const DEFAULT_VOICE: VoiceSettings = {
  assistant: false,
  engine: 'pipeline',
  listen: 'whisper',
  speak: 'piper',
  brainModel: 'haiku',
  provider: '',
  realtimeModel: 'gpt-realtime-2.1-mini',
  liveModel: 'gpt-live-1.1',
  openaiVoice: 'marin',
  piperVoice: 'id_ID-news_tts-medium',
  language: 'id',
  idleCloseSec: 120,
  allowSend: true,
  allowOpen: true,
  allowRisky: false,
};

export function voiceSettingsOf(v: Partial<VoiceSettings> | undefined | null): VoiceSettings {
  return { ...DEFAULT_VOICE, ...(v ?? {}) };
}

/** The tab is hidden this long: the session ends. */
export const HIDDEN_CLOSE_MS = 60_000;
const IDLE_TICK_MS = 5_000;
/** Attention events this close together are one sentence. */
const BURST_MS = 700;

export interface AssistantView {
  open: boolean;
  state: AssistantState;
  items: TranscriptItem[];
  session?: VoiceSessionInfo;
  error?: string;
  muted: boolean;
  /** Talking to one NextCode chat (§5 talk_to_nextcode). */
  nextcode?: { sessionId: string; title: string };
}

export interface Levels {
  mic: number;
  out: number;
}

const CLOSED: AssistantView = { open: false, state: 'closed', items: [], muted: false };

/** What the hub is told about the page the owner is on (§3.2). */
export function contextOf(path: string, search = ''): VoiceContext {
  const r = parseRoute(path);
  const ctx: VoiceContext = { route: path + search };
  if ('projectId' in r && r.projectId) ctx.projectId = r.projectId;
  if (r.page === 'board' && r.workspaceId) ctx.workspaceId = r.workspaceId;
  return ctx;
}

const sameCtx = (a: VoiceContext | null, b: VoiceContext) => !!a && a.projectId === b.projectId && a.workspaceId === b.workspaceId && a.route === b.route;

/** A page of this app: a path on this origin, never a link out. */
function appUrl(url: string): string | null {
  if (!url.startsWith('/') || url.startsWith('//')) return null;
  return url;
}

type VoiceEvent =
  | { type: 'voiceAction'; voiceSessionId: string; action: ClientAction }
  | { type: 'attention'; attention: Attention };

export class AssistantController {
  private view: AssistantView = CLOSED;
  private listeners = new Set<() => void>();
  private levels: Levels = { mic: 0, out: 0 };
  private levelListeners = new Set<(l: Levels) => void>();

  private engine: Engine | null = null;
  /** Each start gets a number: what an older one still does is dropped. */
  private run = 0;
  private lastActivity = 0;
  private lastCtx: VoiceContext | null = null;
  private idleTimer: ReturnType<typeof setInterval> | null = null;
  private hiddenTimer: ReturnType<typeof setTimeout> | null = null;
  private offEvents: (() => void) | null = null;
  private burst: Record<'finished' | 'needsYou', string[]> = { finished: [], needsYou: [] };
  private burstTimer: ReturnType<typeof setTimeout> | null = null;
  private seq = 0;

  get = (): AssistantView => this.view;

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  getLevels = (): Levels => this.levels;

  subscribeLevels(fn: (l: Levels) => void): () => void {
    this.levelListeners.add(fn);
    return () => this.levelListeners.delete(fn);
  }

  private set(patch: Partial<AssistantView>) {
    this.view = { ...this.view, ...patch };
    this.listeners.forEach((l) => l());
  }

  private settings(): VoiceSettings {
    return voiceSettingsOf(hubStore.getState().settings?.voice);
  }

  /** Opens or ends the session (the header button, Ctrl+Space). */
  toggle() {
    if (this.view.open) void this.stop();
    else void this.start();
  }

  /**
   * Opens a session and starts listening. Call it from a click or a key press: the engine opens
   * the microphone and an AudioContext, which browsers allow only after a user gesture.
   */
  async start(): Promise<void> {
    if (this.view.open && this.view.state !== 'error' && this.view.state !== 'closed') return;
    const run = ++this.run;
    // the engines (and their speech libraries) load only when asked for, while the hub opens the session
    const engines = import('./engines');
    // a start given up before it gets there does not leave a rejection nobody handles
    engines.catch(() => undefined);
    // a retry after an error: what was left of the last try goes first
    await this.teardown();
    if (run !== this.run) return;
    this.set({ open: true, state: 'connecting', items: [], error: undefined, session: undefined, nextcode: undefined, muted: false });
    setAssistantActive(true);
    this.listen();
    let session: VoiceSessionInfo | undefined;
    try {
      const ctx = contextOf(window.location.pathname, window.location.search);
      session = await voiceApi.open(ctx);
      if (run !== this.run) {
        void voiceApi.close(session.id).catch(() => undefined);
        return;
      }
      this.lastCtx = ctx;
      this.set({ session });
      const { createEngine } = await engines;
      if (run !== this.run) {
        void voiceApi.close(session.id).catch(() => undefined);
        return;
      }
      const engine = createEngine({ session, settings: this.settings(), events: this.eventsFor(run) });
      this.engine = engine;
      if (this.view.muted) engine.setMuted(true);
      await engine.start();
      if (run !== this.run) return;
      this.touch();
      if (this.view.state === 'connecting') this.set({ state: 'listening' });
    } catch (err) {
      if (run !== this.run) return;
      this.fail(errorMessage(err));
    }
  }

  /** Ends the session: the engine stops, the hub forgets it, the panel closes. */
  async stop(): Promise<void> {
    this.run++;
    await this.teardown();
    this.set({ ...CLOSED });
    setAssistantActive(false);
  }

  /** Stops what is running (engine, hub session, timers, listeners); the view stays. */
  private async teardown() {
    const engine = this.engine;
    const session = this.view.session;
    this.engine = null;
    this.lastCtx = null;
    this.offEvents?.();
    this.offEvents = null;
    if (this.idleTimer) clearInterval(this.idleTimer);
    this.idleTimer = null;
    if (this.hiddenTimer) clearTimeout(this.hiddenTimer);
    this.hiddenTimer = null;
    if (this.burstTimer) clearTimeout(this.burstTimer);
    this.burstTimer = null;
    this.burst = { finished: [], needsYou: [] };
    this.setLevels(0, 0);
    if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', this.onVisibility);
    if (engine) await engine.stop().catch(() => undefined);
    if (session) await voiceApi.close(session.id).catch(() => undefined);
  }

  private fail(message: string) {
    this.set({ state: 'error', error: message });
    setAssistantActive(false);
    // the microphone and the hub session do not stay open behind an error: Retry opens new ones
    const run = this.run;
    void this.teardown().then(() => run === this.run && this.set({ session: undefined }));
  }

  private eventsFor(run: number): EngineEvents {
    const live = () => run === this.run;
    return {
      state: (s) => {
        if (!live()) return;
        if (s === 'closed') {
          void this.stop();
          return;
        }
        if (s === 'thinking' || s === 'speaking') this.touch();
        this.set({ state: s, ...(s === 'error' ? {} : { error: undefined }) });
      },
      item: (i) => {
        if (!live()) return;
        if (i.kind !== 'notice') this.touch();
        this.upsert(i);
      },
      action: (a) => live() && this.handleAction(a),
      level: (mic, out) => live() && this.setLevels(mic, out),
      error: (message) => live() && this.fail(message),
    };
  }

  private upsert(i: TranscriptItem) {
    const items = this.view.items;
    const at = items.findIndex((x) => x.id === i.id);
    this.set({ items: at < 0 ? [...items, i] : items.map((x, k) => (k === at ? i : x)) });
  }

  private notice(text: string) {
    this.upsert({ id: `n${++this.seq}`, kind: 'notice', text });
  }

  private setLevels(mic: number, out: number) {
    if (mic === this.levels.mic && out === this.levels.out) return;
    this.levels = { mic, out };
    this.levelListeners.forEach((l) => l(this.levels));
  }

  /** The owner or the assistant said something: the idle clock starts again. */
  private touch() {
    this.lastActivity = Date.now();
  }

  // ---- hub events, idle and hidden tab

  private listen() {
    this.touch();
    const offHub = hubStore.onEvent((ev) => this.onHubEvent(ev));
    // the hub restarted (or dropped the session): what is left here talks to nobody
    const offGone = onVoiceSessionGone((id) => {
      if (this.view.session?.id === id && this.view.state !== 'error') this.fail('The assistant’s session ended on the hub (it restarted?). Start it again.');
    });
    this.offEvents = () => {
      offHub();
      offGone();
    };
    this.idleTimer = setInterval(() => this.checkIdle(), IDLE_TICK_MS);
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', this.onVisibility);
      this.onVisibility();
    }
  }

  private checkIdle() {
    const v = this.view;
    if (!v.open || !v.session) return;
    // only while waiting for the owner: a long answer or a NextCode turn is not silence
    if (v.state !== 'listening' && v.state !== 'confirm') return;
    const limit = (v.session.idleCloseSec || this.settings().idleCloseSec) * 1000;
    if (Date.now() - this.lastActivity < limit) return;
    void this.stop();
    toast.info('The assistant closed after a while without speech.');
  }

  private onVisibility = () => {
    if (document.visibilityState === 'hidden') {
      if (this.hiddenTimer || !this.view.open) return;
      this.hiddenTimer = setTimeout(() => {
        this.hiddenTimer = null;
        if (this.view.open) void this.stop();
      }, HIDDEN_CLOSE_MS);
    } else if (this.hiddenTimer) {
      clearTimeout(this.hiddenTimer);
      this.hiddenTimer = null;
    }
  };

  private onHubEvent(ev: HubEvent) {
    const e = ev as unknown as VoiceEvent | { type: string };
    if (e.type === 'voiceAction') {
      const a = e as Extract<VoiceEvent, { type: 'voiceAction' }>;
      if (this.view.session && a.voiceSessionId === this.view.session.id) this.handleAction(a.action);
    } else if (e.type === 'attention') this.onAttention((e as Extract<VoiceEvent, { type: 'attention' }>).attention);
  }

  /** Who needs the owner or finished is said by the assistant while it is open (§7). */
  private onAttention(a: Attention) {
    if (a.kind !== 'needsYou' && a.kind !== 'finished') return;
    const v = this.view;
    if (!v.session || !this.engine) return;
    // its own brain and the chat it talks to answer out loud already
    if (a.sessionId === v.session.chatId || a.sessionId === v.nextcode?.sessionId) return;
    const name = a.handle || a.title || '';
    if (!this.burst[a.kind].includes(name)) this.burst[a.kind].push(name);
    if (!this.burstTimer) this.burstTimer = setTimeout(() => this.flushAttention(), BURST_MS);
  }

  private flushAttention() {
    this.burstTimer = null;
    const lang: LineLang = this.view.session?.language === 'en' ? 'en' : 'id';
    const lines: string[] = [];
    // who needs the owner first: it is the one to act on
    for (const kind of ['needsYou', 'finished'] as const) {
      if (this.burst[kind].length) lines.push(attentionLine(kind, this.burst[kind], lang));
      this.burst[kind] = [];
    }
    if (lines.length) this.engine?.announce(lines.join(' '));
  }

  // ---- what the owner does in the panel

  /** Runs what a tool asked the browser to do (§5), from the engine or a voiceAction event. */
  handleAction(a: ClientAction) {
    switch (a.kind) {
      case 'navigate': {
        const url = appUrl(a.url);
        if (url && url !== window.location.pathname + window.location.search) navigate(url);
        break;
      }
      case 'nextcode':
        if (this.view.nextcode?.sessionId === a.sessionId) break;
        this.set({ nextcode: { sessionId: a.sessionId, title: a.title } });
        this.notice(`Connected to NextCode “${a.title}”`);
        break;
      case 'leaveNextcode':
        if (!this.view.nextcode) break;
        this.set({ nextcode: undefined });
        this.notice('Back to the assistant');
        break;
      case 'say':
        this.engine?.announce(a.text);
        break;
    }
  }

  /** The page changed: the hub learns it (for "open this", §3.2). */
  setRoute(path: string, search = '') {
    const session = this.view.session;
    if (!session) return;
    const ctx = contextOf(path, search);
    if (sameCtx(this.lastCtx, ctx)) return;
    this.lastCtx = ctx;
    void voiceApi.context(session.id, ctx).catch(() => undefined);
  }

  sendText(text: string) {
    const t = text.trim();
    if (!t || !this.engine) return;
    this.touch();
    this.engine.sendText(t);
  }

  confirm(confirmId: string, yes: boolean) {
    if (!this.engine) return;
    this.touch();
    const it = this.view.items.find((x) => x.kind === 'confirm' && x.confirmId === confirmId);
    if (it && it.kind === 'confirm') this.upsert({ ...it, done: yes ? 'yes' : 'no' });
    this.engine.confirm(confirmId, yes);
  }

  interrupt() {
    this.engine?.interrupt();
  }

  setMuted(muted: boolean) {
    this.set({ muted });
    this.engine?.setMuted(muted);
  }

  /** Back to the general assistant from a NextCode chat. */
  leaveNextcode() {
    const session = this.view.session;
    if (session) void voiceApi.talk(session.id, '').catch(() => undefined);
    this.handleAction({ kind: 'leaveNextcode' });
  }
}

export const assistant = new AssistantController();

export function useAssistant(): AssistantView {
  return useSyncExternalStore(assistant.subscribe, assistant.get, assistant.get);
}

// ---- Ctrl+Space

/** Where Ctrl+Space belongs to what has the keyboard: a console, an editor, a field. */
export function keyBelongsToField(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null;
  if (!el || typeof el.closest !== 'function') return false;
  // the assistant's own message field: the shortcut still ends the session
  if (el.closest('.asst-panel')) return false;
  if (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName)) return true;
  return !!el.closest('.xterm, .cm-editor, .monaco-editor, [contenteditable="true"]');
}

/** Ctrl+Space (not ⌘, the OS's) outside a console or a field. */
export function isAssistantShortcut(e: Pick<KeyboardEvent, 'code' | 'key' | 'ctrlKey' | 'metaKey' | 'altKey' | 'shiftKey' | 'repeat' | 'target'>): boolean {
  if (!(e.code === 'Space' || e.key === ' ') || !e.ctrlKey || e.metaKey || e.altKey || e.shiftKey || e.repeat) return false;
  return !keyBelongsToField(e.target);
}
