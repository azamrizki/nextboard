// The microphone, the audio context and the levels for the orb, shared by the engines.

import { msg } from './text';

/** The owner's microphone with echo cancellation on: the assistant's own voice must not come back as a turn. */
export async function openMic(lang: 'id' | 'en'): Promise<MediaStream> {
  if (typeof window !== 'undefined' && (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia)) throw new Error(msg(lang, 'insecure'));
  try {
    return await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
  } catch (err) {
    const name = err instanceof DOMException ? err.name : '';
    if (name === 'NotAllowedError' || name === 'SecurityError') throw new Error(msg(lang, 'denied'));
    if (name === 'NotFoundError' || name === 'OverconstrainedError') throw new Error(msg(lang, 'noMic'));
    throw new Error(`${msg(lang, 'micFailed')}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

export function stopStream(s: MediaStream | null | undefined) {
  s?.getTracks().forEach((t) => t.stop());
}

/** A running AudioContext. Made inside the click that opened the assistant, it may play at once. */
export async function audioContext(): Promise<AudioContext> {
  const ctx = new AudioContext({ latencyHint: 'interactive' });
  if (ctx.state === 'suspended') await ctx.resume().catch(() => undefined);
  return ctx;
}

/** A level 0..1 that looks alive on the orb from a frame's RMS. */
export const levelOf = (rmsValue: number) => Math.min(1, Math.sqrt(rmsValue) * 1.6);

/** An AnalyserNode's level now. */
export function analyserLevel(a: AnalyserNode, buf: Float32Array<ArrayBuffer>): number {
  a.getFloatTimeDomainData(buf);
  let sum = 0;
  for (let i = 0; i < buf.length; i++) sum += buf[i] * buf[i];
  return levelOf(Math.sqrt(sum / buf.length));
}

/**
 * Mic and speaker levels for the orb, sent about 20 times a second. The mic is an analyser on
 * the mic stream; the speaker an analyser on a stream or a node, or a function (speech the
 * browser says itself has no audio to measure).
 */
export class Levels {
  private mic: AnalyserNode | null = null;
  private out: AnalyserNode | null = null;
  private outFn: (() => number) | null = null;
  private buf = new Float32Array(512);
  private timer: ReturnType<typeof setInterval> | null = null;
  private sources: AudioNode[] = [];
  muted = false;

  constructor(private ctx: AudioContext) {}

  private analyser(): AnalyserNode {
    const a = this.ctx.createAnalyser();
    a.fftSize = 512;
    a.smoothingTimeConstant = 0.3;
    return a;
  }

  micStream(s: MediaStream) {
    const src = this.ctx.createMediaStreamSource(s);
    this.mic = this.analyser();
    src.connect(this.mic);
    this.sources.push(src);
  }

  outStream(s: MediaStream) {
    const src = this.ctx.createMediaStreamSource(s);
    this.out = this.analyser();
    src.connect(this.out);
    this.sources.push(src);
  }

  /** An analyser to put in the playback chain: node → it → destination. */
  outNode(): AnalyserNode {
    this.out = this.analyser();
    return this.out;
  }

  outLevel(fn: () => number) {
    this.outFn = fn;
  }

  start(report: (mic: number, out: number) => void) {
    if (this.timer) return;
    this.timer = setInterval(() => {
      const m = this.mic && !this.muted ? analyserLevel(this.mic, this.buf) : 0;
      const o = this.outFn ? this.outFn() : this.out ? analyserLevel(this.out, this.buf) : 0;
      report(m, o);
    }, 50);
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.sources.forEach((s) => s.disconnect());
    this.sources = [];
    this.mic?.disconnect();
    this.out?.disconnect();
  }
}

/** Waits until the peer connection has gathered its ICE candidates (at most `ms`). */
export function iceGathered(pc: RTCPeerConnection, ms = 2500): Promise<void> {
  if (pc.iceGatheringState === 'complete') return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(t);
      pc.removeEventListener('icegatheringstatechange', check);
      resolve();
    };
    const check = () => pc.iceGatheringState === 'complete' && done();
    const t = setTimeout(done, ms);
    pc.addEventListener('icegatheringstatechange', check);
  });
}

/** The parts of a WebRTC call to OpenAI both realtime and live use. */
export interface RtcCall {
  pc: RTCPeerConnection;
  dc: RTCDataChannel;
  mic: MediaStream;
  audio: HTMLAudioElement;
  ctx: AudioContext;
  levels: Levels;
}

/**
 * Opens the mic, a peer connection with it, the `oai-events` data channel and the speaker
 * (an <audio> element with the remote stream as srcObject: blob: URLs are not allowed by the CSP).
 * `answer` exchanges the offer for OpenAI's answer through the hub.
 */
export async function openRtc(lang: 'id' | 'en', report: (mic: number, out: number) => void, answer: (offer: string) => Promise<string>, waitIce = false): Promise<RtcCall> {
  const mic = await openMic(lang);
  let pc: RTCPeerConnection | null = null;
  let ctx: AudioContext | null = null;
  try {
    ctx = await audioContext();
    const levels = new Levels(ctx);
    levels.micStream(mic);
    const audio = document.createElement('audio');
    audio.autoplay = true;
    pc = new RTCPeerConnection();
    pc.ontrack = (e) => {
      const stream = e.streams[0] ?? new MediaStream([e.track]);
      audio.srcObject = stream;
      void audio.play().catch(() => undefined);
      levels.outStream(stream);
    };
    pc.addTrack(mic.getAudioTracks()[0], mic);
    const dc = pc.createDataChannel('oai-events');
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    if (waitIce) await iceGathered(pc);
    const sdp = await answer(pc.localDescription?.sdp ?? offer.sdp ?? '');
    await pc.setRemoteDescription({ type: 'answer', sdp });
    levels.start(report);
    return { pc, dc, mic, audio, ctx, levels };
  } catch (err) {
    pc?.close();
    stopStream(mic);
    void ctx?.close().catch(() => undefined);
    throw err;
  }
}

export function closeRtc(c: RtcCall | null) {
  if (!c) return;
  c.levels.stop();
  try {
    c.dc.close();
  } catch {
    /* closed */
  }
  c.pc.getSenders().forEach((s) => s.track?.stop());
  c.pc.close();
  stopStream(c.mic);
  c.audio.pause();
  c.audio.srcObject = null;
  void c.ctx.close().catch(() => undefined);
}

/** Resolves when the data channel is open (or rejects after `ms`). */
export function channelOpen(dc: RTCDataChannel, ms = 15000): Promise<void> {
  if (dc.readyState === 'open') return Promise.resolve();
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('data channel timeout')), ms);
    dc.addEventListener('open', () => (clearTimeout(t), resolve()), { once: true });
    dc.addEventListener('close', () => (clearTimeout(t), reject(new Error('data channel closed'))), { once: true });
  });
}
