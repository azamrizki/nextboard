// The voice assistant's hub endpoints (docs/API-voice.md §3).

import { ApiError, apiRequest } from '../api';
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

export const voiceApi = {
  status: () => apiRequest<VoiceStatus>('GET', '/api/voice'),
  open: (ctx: VoiceContext) => apiRequest<VoiceSessionInfo>('POST', '/api/voice/sessions', ctx),
  close: (id: string) => apiRequest<{ ok: boolean }>('DELETE', sess(id)),
  context: (id: string, ctx: VoiceContext) => apiRequest<{ ok: boolean }>('POST', `${sess(id)}/context`, ctx),
  /** OpenAI Realtime: the browser's SDP offer → the answer (§3.3). */
  realtime: async (id: string, offerSdp: string, signal?: AbortSignal) =>
    (await raw(`${sess(id)}/realtime`, offerSdp, 'application/sdp', signal)).text(),
  live: (id: string, sdp: string) => apiRequest<{ sdp: string; liveSessionId: string }>('POST', `${sess(id)}/live`, { sdp }),
  usage: (id: string, u: VoiceUsage) => apiRequest<{ ok: boolean; monthCost: number }>('POST', `${sess(id)}/usage`, u),
  tool: (id: string, name: string, args: unknown) => apiRequest<ToolResult>('POST', `${sess(id)}/tools/${enc(name)}`, { args }),
  /** The NextCode chat the owner talks to directly; '' = back to the assistant (§3.4). */
  talk: (id: string, sessionId: string) => apiRequest<{ ok: boolean }>('POST', `${sess(id)}/talk`, { sessionId }),
  turn: (id: string, text: string, signal?: AbortSignal) => apiRequest<TurnReply>('POST', `${sess(id)}/turn`, { text }, { signal }),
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
