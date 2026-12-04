// Voice activity detection for the pipeline (docs/API-voice.md §1): when the owner starts and stops
// talking. Silero VAD (@ricky0123/vad-web on onnxruntime-web) runs in the page; its model, its
// AudioWorklet and ort's wasm are served by the hub from /assets/vad-<hash>/ (vite.config.ts puts them there),
// so the CSP's 'self' covers them: no CDN, no blob: workers (one thread, no proxy worker). It is
// loaded on demand, so the main bundle does not carry it. When it cannot load, a simple energy
// detector on the existing mic worklet (/mic-worklet.js) takes over.

import { downsample, rms } from './wav';

export interface VadCallbacks {
  /** Speech that lasted long enough to be the owner talking (barge-in). */
  onSpeechStart(): void;
  /** The owner stopped: their words, 16 kHz mono float samples. */
  onSpeechEnd(audio: Float32Array): void;
  /** Speech that started but was too short to be a turn. */
  onMisfire?(): void;
}

export interface Vad {
  readonly kind: 'silero' | 'energy';
  start(): Promise<void>;
  pause(): Promise<void>;
  destroy(): Promise<void>;
}

/** Where vite.config.ts put the VAD's files. */
declare const __NB_VAD_BASE__: string;
const base = () => (typeof __NB_VAD_BASE__ === 'string' ? __NB_VAD_BASE__ : '/vad/');

/** Silero first, the energy detector when it cannot load. `fellBack` says why it fell back. */
export async function createVad(stream: MediaStream, ctx: AudioContext, cb: VadCallbacks, fellBack?: (why: string) => void): Promise<Vad> {
  try {
    return await sileroVad(stream, ctx, cb);
  } catch (err) {
    fellBack?.(err instanceof Error ? err.message : String(err));
    return energyVad(stream, ctx, cb);
  }
}

async function sileroVad(stream: MediaStream, ctx: AudioContext, cb: VadCallbacks): Promise<Vad> {
  const { MicVAD } = await import('@ricky0123/vad-web');
  const v = await MicVAD.new({
    model: 'v5',
    baseAssetPath: base(),
    onnxWASMBasePath: base(),
    audioContext: ctx,
    processorType: 'AudioWorklet',
    startOnLoad: false,
    // the engine owns the mic: pausing the VAD must not stop its tracks
    getStream: async () => stream,
    pauseStream: async () => undefined,
    resumeStream: async () => stream,
    ortConfig: (ort) => {
      ort.env.logLevel = 'error';
      // threads and the proxy would start workers (blob: URLs are not allowed by the CSP)
      ort.env.wasm.numThreads = 1;
      ort.env.wasm.proxy = false;
    },
    positiveSpeechThreshold: 0.5,
    negativeSpeechThreshold: 0.35,
    preSpeechPadMs: 300,
    redemptionMs: 700,
    minSpeechMs: 300,
    onSpeechRealStart: () => cb.onSpeechStart(),
    onSpeechEnd: (audio) => cb.onSpeechEnd(audio),
    onVADMisfire: () => cb.onMisfire?.(),
  });
  return {
    kind: 'silero',
    start: () => v.start(),
    pause: () => v.pause(),
    destroy: () => v.destroy(),
  };
}

export interface EnergyOptions {
  /** Frames above the threshold before speech counts (ms). */
  startMs: number;
  /** Quiet before speech ends (ms). */
  endMs: number;
  /** Shorter speech is a misfire (ms). */
  minMs: number;
  /** Audio kept from before the start (ms). */
  padMs: number;
  /** A turn longer than this ends here (the hub's STT takes ≤ 60 s). */
  maxMs: number;
  /** The lowest RMS that is speech. */
  floor: number;
}

const ENERGY: EnergyOptions = { startMs: 120, endMs: 750, minMs: 300, padMs: 300, maxMs: 55_000, floor: 0.012 };

/**
 * The energy detector's logic: frames of float samples in, speech start and end out. The noise
 * floor follows the room while nobody speaks; speech is a few times louder than it.
 */
export class EnergyDetector {
  private noise = 0.005;
  private speaking = false;
  private loud = 0;
  private quiet = 0;
  private spoken = 0;
  private voiced = 0;
  private started = false;
  private pad: Float32Array[] = [];
  private padLen = 0;
  private chunks: Float32Array[] = [];
  private o: EnergyOptions;

  constructor(
    private rate: number,
    private cb: VadCallbacks,
    opts: Partial<EnergyOptions> = {},
  ) {
    this.o = { ...ENERGY, ...opts };
  }

  reset() {
    this.speaking = false;
    this.started = false;
    this.loud = this.quiet = this.spoken = this.voiced = 0;
    this.chunks = [];
    this.pad = [];
    this.padLen = 0;
  }

  push(frame: Float32Array) {
    const ms = (frame.length / this.rate) * 1000;
    const level = rms(frame);
    const threshold = Math.max(this.o.floor, this.noise * 3.5);
    const loud = level > threshold;
    if (!this.speaking) {
      if (!loud) this.noise = this.noise * 0.95 + level * 0.05;
      this.pad.push(frame);
      this.padLen += ms;
      while (this.pad.length > 1 && this.padLen - (this.pad[0].length / this.rate) * 1000 >= this.o.padMs) this.padLen -= (this.pad.shift()!.length / this.rate) * 1000;
      this.loud = loud ? this.loud + ms : 0;
      if (this.loud >= this.o.startMs) {
        this.speaking = true;
        this.chunks = this.pad;
        this.pad = [];
        this.padLen = 0;
        this.spoken = this.voiced = this.loud;
        this.quiet = 0;
      }
      return;
    }
    this.chunks.push(frame);
    this.spoken += ms;
    if (loud) this.voiced += ms;
    this.quiet = loud ? 0 : this.quiet + ms;
    if (!this.started && this.voiced >= this.o.minMs) {
      this.started = true;
      this.cb.onSpeechStart();
    }
    if (this.quiet >= this.o.endMs || this.spoken >= this.o.maxMs) this.end();
  }

  private end() {
    const voiced = this.voiced;
    const chunks = this.chunks;
    const started = this.started;
    this.reset();
    if (voiced < this.o.minMs || !started) {
      this.cb.onMisfire?.();
      return;
    }
    const all = new Float32Array(chunks.reduce((n, c) => n + c.length, 0));
    let at = 0;
    for (const c of chunks) {
      all.set(c, at);
      at += c.length;
    }
    this.cb.onSpeechEnd(downsample(all, this.rate, 16000));
  }
}

/** The energy detector on the mic worklet the desktop viewer uses (/mic-worklet.js: 16-bit frames). */
async function energyVad(stream: MediaStream, ctx: AudioContext, cb: VadCallbacks): Promise<Vad> {
  await ctx.audioWorklet.addModule('/mic-worklet.js');
  const det = new EnergyDetector(ctx.sampleRate, cb);
  let src: MediaStreamAudioSourceNode | null = null;
  let node: AudioWorkletNode | null = null;
  const pause = async () => {
    src?.disconnect();
    node?.port.close();
    node?.disconnect();
    src = null;
    node = null;
    det.reset();
  };
  return {
    kind: 'energy',
    async start() {
      if (node) return;
      node = new AudioWorkletNode(ctx, 'nb-mic', { numberOfInputs: 1, numberOfOutputs: 0, channelCount: 1, channelCountMode: 'explicit' });
      node.port.onmessage = (e) => {
        const pcm = new Int16Array(e.data as ArrayBuffer);
        const f = new Float32Array(pcm.length);
        for (let i = 0; i < pcm.length; i++) f[i] = pcm[i] / 32768;
        det.push(f);
      };
      src = ctx.createMediaStreamSource(stream);
      src.connect(node);
    },
    pause,
    destroy: pause,
  };
}
