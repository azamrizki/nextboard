// The voice assistant's shapes, shared by its engines (./engines) and its UI (docs/API-voice.md).

import type { VoiceSettings } from '../lib/types';

export type { VoiceSettings };

export type LocalState = 'absent' | 'installing' | 'ready' | 'failed';

export interface LocalEngine {
  state: LocalState;
  progress?: number;
  error?: string;
  sizeMB?: number;
}

/** GET /api/voice (§3.1). */
export interface VoiceStatus {
  settings: VoiceSettings;
  ready: { pipeline: boolean; realtime: boolean; live: boolean };
  missing: string[];
  local: { piper: LocalEngine; whisper: LocalEngine };
  monthCost: number;
  budget: number;
}

/** POST /api/voice/sessions (§3.2). */
export interface VoiceSessionInfo {
  id: string;
  chatId: string;
  engine: VoiceSettings['engine'];
  language: 'id' | 'en';
  idleCloseSec: number;
}

export interface VoiceContext {
  projectId?: string;
  workspaceId?: string;
  route?: string;
}

/** Something the browser does for a tool (§5). */
export type ClientAction =
  | { kind: 'navigate'; url: string }
  | { kind: 'nextcode'; sessionId: string; title: string }
  | { kind: 'leaveNextcode' }
  /** The assistant says this unasked (a NextCode chat that worked on is done). */
  | { kind: 'say'; text: string };

export interface ToolResult {
  ok: boolean;
  say?: string;
  data?: unknown;
  needsConfirm?: { confirmId: string; question: string };
  action?: ClientAction;
  error?: string;
}

/** POST …/turn (§3.4). */
export interface TurnReply {
  reply: string;
  actions: ClientAction[];
}

/** POST …/usage (§3.3). */
export interface VoiceUsage {
  engine: VoiceSettings['engine'];
  model: string;
  seconds?: number;
  standbySeconds?: number;
  tokens?: { audioIn: number; audioInCached: number; audioOut: number; textIn: number; textInCached: number; textOut: number };
  ttsChars?: number;
  sttSeconds?: number;
}

export type AssistantState = 'idle' | 'connecting' | 'listening' | 'thinking' | 'speaking' | 'confirm' | 'error' | 'closed';

/** One line of the session's transcript, or a tool's card. */
export type TranscriptItem =
  | { id: string; kind: 'user'; text: string; final: boolean }
  | { id: string; kind: 'assistant'; text: string; final: boolean }
  | { id: string; kind: 'tool'; name: string; label: string; ok?: boolean; detail?: string }
  | { id: string; kind: 'confirm'; confirmId: string; question: string; done?: 'yes' | 'no' }
  | { id: string; kind: 'notice'; text: string };

/** What an engine tells the UI. */
export interface EngineEvents {
  state(s: AssistantState): void;
  /** Adds an item, or replaces the one with the same id (a growing transcript line). */
  item(i: TranscriptItem): void;
  action(a: ClientAction): void;
  /** Mic level 0..1 and speaker level 0..1, for the orb. */
  level(mic: number, out: number): void;
  error(message: string): void;
}

/** An engine (pipeline | realtime | live): made by engines/index.ts createEngine. */
export interface Engine {
  readonly kind: VoiceSettings['engine'];
  /** Opens the mic and the connection; resolves when listening. */
  start(): Promise<void>;
  /** Says text out loud without the owner having spoken (announcements). */
  announce(text: string): void;
  /** Sends typed text as the owner's turn. */
  sendText(text: string): void;
  /** Answers a pending confirmation. */
  confirm(confirmId: string, yes: boolean): void;
  /** Stops the assistant's speech now (barge-in by button). */
  interrupt(): void;
  setMuted(muted: boolean): void;
  /** Closes everything and reports usage. */
  stop(): Promise<void>;
}

export interface EngineOptions {
  session: VoiceSessionInfo;
  settings: VoiceSettings;
  events: EngineEvents;
}
