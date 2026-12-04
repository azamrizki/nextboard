// The voice assistant's hub endpoints (docs/API-voice.md §3).

import { ApiError, apiRequest, isCode } from '../api';
import type { ToolResult, TurnReply, VoiceContext, VoiceSessionInfo, VoiceStatus, VoiceUsage } from './types';

const enc = encodeURIComponent;
const sess = (id: string) => `/api/voice/sessions/${enc(id)}`;

/** A request whose body or answer is not JSON (SDP, audio). */
async function raw(path: string, body: BodyInit, type: string | null, signal?: AbortSignal): Promise<Response> {
  const headers: Record<string, string> = { 'X-NextBoard': '1' };
  if (type) headers['Content-Type'] = type;
  const res = await fetch(path, { method: 'POST', body, headers, credentials: 'same-origin', signal });
  if (!res.ok) {
    const j = (await res.json().catch(() => ({}))) as { error?: string; code?: string };
    throw new ApiError(res.status, j.error || res.statusText || `HTTP ${res.status}`, j.code || '', j as Record<string, unknown>);
  }
  return res;
}

/** Told when the hub no longer knows a session (it restarted, or the session timed out). */
const goneListeners = new Set<(sessionId: string) => void>();
export function onVoiceSessionGone(fn: (sessionId: string) => void): () => void {
  goneListeners.add(fn);
  return () => goneListeners.delete(fn);
}
function watch<T>(id: string, p: Promise<T>): Promise<T> {
  return p.catch((err: unknown) => {
    if (isCode(err, 'voice_session_not_found')) goneListeners.forEach((fn) => fn(id));
    throw err;
  });
}

export const voiceApi = {
  status: () => apiRequest<VoiceStatus>('GET', '/api/voice'),
  open: (ctx: VoiceContext) => apiRequest<VoiceSessionInfo>('POST', '/api/voice/sessions', ctx),
  close: (id: string) => apiRequest<{ ok: boolean }>('DELETE', sess(id)),
  context: (id: string, ctx: VoiceContext) => watch(id, apiRequest<{ ok: boolean }>('POST', `${sess(id)}/context`, ctx)),
  /** OpenAI Realtime: the browser's SDP offer → the answer (§3.3). */
  realtime: async (id: string, offerSdp: string, signal?: AbortSignal) =>
    (await watch(id, raw(`${sess(id)}/realtime`, offerSdp, 'application/sdp', signal))).text(),
  live: (id: string, sdp: string) => watch(id, apiRequest<{ sdp: string; liveSessionId: string }>('POST', `${sess(id)}/live`, { sdp })),
  usage: (id: string, u: VoiceUsage) => apiRequest<{ ok: boolean; monthCost: number }>('POST', `${sess(id)}/usage`, u),
  tool: (id: string, name: string, args: unknown) => watch(id, apiRequest<ToolResult>('POST', `${sess(id)}/tools/${enc(name)}`, { args })),
  /** The NextCode chat the owner talks to directly; '' = back to the assistant (§3.4). */
  talk: (id: string, sessionId: string) => watch(id, apiRequest<{ ok: boolean }>('POST', `${sess(id)}/talk`, { sessionId })),
  turn: (id: string, text: string, signal?: AbortSignal) => watch(id, apiRequest<TurnReply>('POST', `${sess(id)}/turn`, { text }, { signal })),
  /** Speech to text through the hub: WAV 16 kHz mono (§3.5). */
  stt: async (wav: Blob, language: string, signal?: AbortSignal) => {
    const f = new FormData();
    f.append('audio', wav, 'speech.wav');
    f.append('language', language);
    return (await (await raw('/api/voice/stt', f, null, signal)).json()) as { text: string; seconds: number };
  },
  /** Text to speech through the hub: the audio's bytes (§3.5). */
  tts: async (text: string, voice?: string, signal?: AbortSignal) =>
    (await raw('/api/voice/tts', JSON.stringify({ text, voice }), 'application/json', signal)).arrayBuffer(),
  install: (engine: 'piper' | 'whisper') => apiRequest<{ state: string }>('POST', `/api/voice/local/${engine}/install`),
  uninstall: (engine: 'piper' | 'whisper') => apiRequest<{ ok: boolean }>('DELETE', `/api/voice/local/${engine}`),
};
