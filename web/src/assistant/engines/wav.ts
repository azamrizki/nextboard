// Speech for the hub's STT (docs/API-voice.md §3.5): WAV, 16 kHz, mono, 16-bit PCM.

/** A RIFF/WAVE file of 16-bit mono PCM from float samples in -1..1. */
export function encodeWav(samples: Float32Array, sampleRate = 16000): ArrayBuffer {
  const buf = new ArrayBuffer(44 + samples.length * 2);
  const v = new DataView(buf);
  const str = (at: number, s: string) => {
    for (let i = 0; i < s.length; i++) v.setUint8(at + i, s.charCodeAt(i));
  };
  str(0, 'RIFF');
  v.setUint32(4, 36 + samples.length * 2, true);
  str(8, 'WAVE');
  str(12, 'fmt ');
  v.setUint32(16, 16, true); // fmt chunk size
  v.setUint16(20, 1, true); // PCM
  v.setUint16(22, 1, true); // mono
  v.setUint32(24, sampleRate, true);
  v.setUint32(28, sampleRate * 2, true); // byte rate
  v.setUint16(32, 2, true); // block align
  v.setUint16(34, 16, true); // bits per sample
  str(36, 'data');
  v.setUint32(40, samples.length * 2, true);
  for (let i = 0, at = 44; i < samples.length; i++, at += 2) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    v.setInt16(at, s < 0 ? Math.round(s * 0x8000) : Math.round(s * 0x7fff), true);
  }
  return buf;
}

/** Samples at `from` Hz to `to` Hz (lower): each output sample averages the input it covers. */
export function downsample(samples: Float32Array, from: number, to = 16000): Float32Array {
  if (from === to) return samples;
  if (from < to) throw new Error(`cannot upsample ${from} Hz to ${to} Hz`);
  const ratio = from / to;
  const out = new Float32Array(Math.floor(samples.length / ratio));
  for (let i = 0; i < out.length; i++) {
    const a = Math.floor(i * ratio);
    const b = Math.min(samples.length, Math.floor((i + 1) * ratio));
    let sum = 0;
    for (let k = a; k < b; k++) sum += samples[k];
    out[i] = b > a ? sum / (b - a) : 0;
  }
  return out;
}

/** The root mean square of a frame of samples. */
export function rms(frame: ArrayLike<number>, scale = 1): number {
  if (!frame.length) return 0;
  let sum = 0;
  for (let i = 0; i < frame.length; i++) {
    const s = frame[i] / scale;
    sum += s * s;
  }
  return Math.sqrt(sum / frame.length);
}
