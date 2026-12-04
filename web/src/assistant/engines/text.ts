// What the assistant says, made for the ear: Markdown, links, code and ids go, and a reply is cut
// into sentences that are spoken (or fetched as speech) one at a time.

/** Text written for reading, made fit to be read aloud. */
export function cleanForSpeech(text: string, lang: 'id' | 'en' = 'id'): string {
  const link = lang === 'id' ? 'tautan' : 'a link';
  return text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/<?https?:\/\/[^\s>)]+>?/g, link)
    .replace(/\b[a-z]{1,3}_[a-z0-9]{6,}\b/g, '') // hub ids: n_…, s_…, p_…
    .replace(/(?:~|\.{0,2})?(?:\/[\w.@+-]+){2,}\/?/g, (p) => p.split('/').filter(Boolean).pop() ?? '') // a path says its last name
    .replace(/^[ \t]{0,3}#{1,6}[ \t]+/gm, '')
    .replace(/^[ \t]*(?:[-*+]|\d+[.)])[ \t]+/gm, '')
    .replace(/^[ \t]*>[ \t]?/gm, '')
    .replace(/(\*\*|__|~~)(.+?)\1/g, '$2')
    .replace(/(^|\W)[*_](\S[^*_]*?)[*_](?=\W|$)/g, '$1$2')
    .replace(/[*#|<>]+/g, ' ')
    // a paragraph ends a sentence, unless a mark already does
    .replace(/(\S?)[ \t]*\n\s*\n\s*/g, (_, prev: string) => (prev && /[.?!:;,]/.test(prev) ? `${prev} ` : `${prev}. `))
    .replace(/\s*\n\s*/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .replace(/\s+([.,;:?!])/g, '$1')
    .replace(/([.?!])[.]+/g, '$1')
    .replace(/^[.\s]+/, '')
    .trim();
}

/** Common abbreviations whose dot does not end a sentence. */
const ABBREV = /(?:\b(?:dr|mr|mrs|ms|prof|st|jl|no|dll|dsb|yth|e\.g|i\.e|vs|etc|tgl|kab|kec)|\b[A-Z])\.$/i;

/**
 * A reply cut into sentences for speech, none longer than `max` characters (the hub's TTS takes
 * ≤ 600): a long sentence is cut at a comma or a space. Very short pieces join the next one.
 */
export function splitSentences(text: string, max = 300): string[] {
  const out: string[] = [];
  const s = text.replace(/\s+/g, ' ').trim();
  if (!s) return out;
  let start = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c !== '.' && c !== '?' && c !== '!' && c !== '…') continue;
    // a run of marks ("?!", "...") ends together
    let j = i;
    while (j + 1 < s.length && /[.?!…"')\]]/.test(s[j + 1])) j++;
    if (j + 1 < s.length && s[j + 1] !== ' ') {
      i = j;
      continue; // 3.14, v1.2, example.com
    }
    const piece = s.slice(start, j + 1);
    if (c === '.' && ABBREV.test(piece)) {
      i = j;
      continue;
    }
    out.push(piece.trim());
    start = j + 1;
    i = j;
  }
  if (start < s.length && s.slice(start).trim()) out.push(s.slice(start).trim());
  // short bits ("Oke.") go with what follows, so the voice does not stop after every word
  const joined: string[] = [];
  for (const p of out) {
    const last = joined[joined.length - 1];
    if (last !== undefined && last.length < 20 && last.length + 1 + p.length <= max) joined[joined.length - 1] = `${last} ${p}`;
    else joined.push(p);
  }
  return joined.flatMap((p) => cutLong(p, max));
}

function cutLong(p: string, max: number): string[] {
  const parts: string[] = [];
  let rest = p;
  while (rest.length > max) {
    const head = rest.slice(0, max);
    let at = Math.max(head.lastIndexOf(', '), head.lastIndexOf('; '), head.lastIndexOf(': '));
    if (at < max / 3) at = head.lastIndexOf(' ');
    if (at < max / 3) at = max - 1;
    parts.push(rest.slice(0, at + 1).trim());
    rest = rest.slice(at + 1).trim();
  }
  if (rest) parts.push(rest);
  return parts;
}

/** The BCP-47 tag for the assistant's language. */
export const bcp47 = (lang: 'id' | 'en') => (lang === 'en' ? 'en-US' : 'id-ID');

/** A short id for transcript items made in the browser. */
let seq = 0;
export const localId = (prefix: string) => `${prefix}${Date.now().toString(36)}${(seq++).toString(36)}`;

/** Spoken and written lines of the engines, in the assistant's language. */
const MSG = {
  insecure: { id: 'Mikrofon hanya bisa dipakai lewat HTTPS.', en: 'The microphone only works over HTTPS.' },
  denied: { id: 'Akses mikrofon ditolak browser. Izinkan mikrofon untuk halaman ini.', en: 'The browser blocked the microphone. Allow it for this page.' },
  noMic: { id: 'Tidak ada mikrofon.', en: 'No microphone found.' },
  micFailed: { id: 'Mikrofon tidak bisa dibuka', en: 'The microphone could not be opened' },
  noRecognition: { id: 'Browser ini tidak punya pengenalan suara. Pilih “Dengar” OpenAI atau Whisper di Pengaturan.', en: 'This browser has no speech recognition. Pick OpenAI or Whisper hearing in Settings.' },
  connectFailed: { id: 'Tidak bisa tersambung ke layanan suara', en: 'Could not connect to the voice service' },
  connectionLost: { id: 'Sambungan suara terputus.', en: 'The voice connection was lost.' },
  timeout: { id: 'Asisten terlalu lama menjawab.', en: 'The assistant took too long to answer.' },
  turnFailed: { id: 'Gagal mendapat jawaban', en: 'No answer' },
  sttFailed: { id: 'Gagal mengenali ucapan', en: 'Speech could not be transcribed' },
  ttsFailed: { id: 'Gagal membuat suara', en: 'Speech could not be made' },
  vadFallback: { id: 'Deteksi suara sederhana dipakai (model VAD gagal dimuat).', en: 'Using simple voice detection (the VAD model did not load).' },
} as const;

export type MsgKey = keyof typeof MSG;
export const msg = (lang: 'id' | 'en', key: MsgKey) => MSG[key][lang === 'en' ? 'en' : 'id'];

/** The message of anything thrown. */
export const errText = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** A fetch or request given up through an AbortController. */
export const isAbort = (err: unknown) => (err instanceof DOMException || err instanceof Error) && err.name === 'AbortError';
