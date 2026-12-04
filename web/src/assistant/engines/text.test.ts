import { describe, expect, it } from 'vitest';
import { cleanForSpeech, splitSentences } from './text';
import { downsample, encodeWav } from './wav';
import { EnergyDetector } from './vad';

describe('cleanForSpeech', () => {
  it('drops markdown, code and links', () => {
    expect(cleanForSpeech('**Arkan** sudah _selesai_. Lihat [PR](https://github.com/x/y/pull/1).')).toBe('Arkan sudah selesai. Lihat PR.');
    expect(cleanForSpeech('Jalankan `npm test`:\n```\nnpm test\n```\nlalu cek.')).toBe('Jalankan npm test: lalu cek.');
    expect(cleanForSpeech('Buka https://example.com/a?b=1 sekarang', 'id')).toBe('Buka tautan sekarang');
    expect(cleanForSpeech('Open https://example.com now', 'en')).toBe('Open a link now');
  });

  it('turns lists and headings into plain speech', () => {
    expect(cleanForSpeech('# Ringkasan\n\n- satu\n- dua\n\n1. tiga')).toBe('Ringkasan. satu dua. tiga');
  });

  it('says a path by its last name and drops hub ids', () => {
    expect(cleanForSpeech('Saya ubah /home/me/app/src/main.go untuk s_ab12cd34ef.')).toBe('Saya ubah main.go untuk.');
  });
});

describe('splitSentences', () => {
  it('splits on sentence ends, not on decimals, versions or abbreviations', () => {
    expect(splitSentences('Versi 1.2 sudah rilis kemarin sore. Apakah kamu mau saya cek lagi? Baik sekali!')).toEqual([
      'Versi 1.2 sudah rilis kemarin sore.',
      'Apakah kamu mau saya cek lagi?',
      'Baik sekali!',
    ]);
    expect(splitSentences('Saya bertemu Dr. Budi di kantor tadi pagi. Dia sehat.')).toEqual(['Saya bertemu Dr. Budi di kantor tadi pagi.', 'Dia sehat.']);
  });

  it('joins very short pieces to the next one', () => {
    expect(splitSentences('Oke. Saya kirim pesannya ke Arkan sekarang.')).toEqual(['Oke. Saya kirim pesannya ke Arkan sekarang.']);
  });

  it('keeps the tail without an end mark and cuts long sentences', () => {
    expect(splitSentences('Satu kalimat panjang sekali. dan sisanya')).toEqual(['Satu kalimat panjang sekali.', 'dan sisanya']);
    const long = Array.from({ length: 40 }, (_, i) => `kata${i}`).join(', ');
    const parts = splitSentences(long, 100);
    expect(parts.length).toBeGreaterThan(2);
    for (const p of parts) expect(p.length).toBeLessThanOrEqual(100);
    expect(parts.join(' ').replace(/\s+/g, ' ')).toBe(long);
  });

  it('gives nothing for nothing', () => {
    expect(splitSentences('  ')).toEqual([]);
  });
});

describe('encodeWav', () => {
  it('writes a 16 kHz mono 16-bit WAV', () => {
    const buf = encodeWav(new Float32Array([0, 1, -1, 0.5, 2]), 16000);
    const v = new DataView(buf);
    const str = (at: number, n: number) => String.fromCharCode(...new Uint8Array(buf, at, n));
    expect(buf.byteLength).toBe(44 + 10);
    expect(str(0, 4)).toBe('RIFF');
    expect(v.getUint32(4, true)).toBe(36 + 10);
    expect(str(8, 8)).toBe('WAVEfmt ');
    expect(v.getUint16(20, true)).toBe(1);
    expect(v.getUint16(22, true)).toBe(1);
    expect(v.getUint32(24, true)).toBe(16000);
    expect(v.getUint32(28, true)).toBe(32000);
    expect(v.getUint16(34, true)).toBe(16);
    expect(str(36, 4)).toBe('data');
    expect(v.getUint32(40, true)).toBe(10);
    expect([0, 1, 2, 3, 4].map((i) => v.getInt16(44 + i * 2, true))).toEqual([0, 32767, -32768, 16384, 32767]);
  });

  it('downsamples 48 kHz to 16 kHz by averaging', () => {
    const out = downsample(new Float32Array([0.3, 0.3, 0.3, -0.6, -0.6, -0.6, 1]), 48000, 16000);
    expect(Array.from(out).map((x) => Math.round(x * 10) / 10)).toEqual([0.3, -0.6]);
  });
});

describe('EnergyDetector', () => {
  const frame = (amp: number, n = 480) => {
    const f = new Float32Array(n);
    for (let i = 0; i < n; i++) f[i] = amp * Math.sin(i / 3);
    return f;
  };

  it('finds a turn between silences and hands its audio at 16 kHz', () => {
    const ev: string[] = [];
    let audio: Float32Array | null = null;
    const d = new EnergyDetector(48000, { onSpeechStart: () => ev.push('start'), onSpeechEnd: (a) => (ev.push('end'), (audio = a)), onMisfire: () => ev.push('misfire') });
    for (let i = 0; i < 50; i++) d.push(frame(0.001)); // 0.5 s of room noise
    for (let i = 0; i < 60; i++) d.push(frame(0.3)); // 0.6 s of speech
    for (let i = 0; i < 100; i++) d.push(frame(0.001)); // 1 s of quiet
    expect(ev).toEqual(['start', 'end']);
    expect(audio).not.toBeNull();
    // speech + the pad before + the quiet after, at a third of the rate
    expect(audio!.length).toBeGreaterThan(0.6 * 16000);
    expect(audio!.length).toBeLessThan(2 * 16000);
  });

  it('calls a short noise a misfire', () => {
    const ev: string[] = [];
    const d = new EnergyDetector(48000, { onSpeechStart: () => ev.push('start'), onSpeechEnd: () => ev.push('end'), onMisfire: () => ev.push('misfire') });
    for (let i = 0; i < 20; i++) d.push(frame(0.001));
    for (let i = 0; i < 15; i++) d.push(frame(0.3)); // 150 ms
    for (let i = 0; i < 100; i++) d.push(frame(0.001));
    expect(ev).toEqual(['misfire']);
  });
});
