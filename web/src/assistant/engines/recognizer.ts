// The pipeline's `browser` hearing: the Web Speech API, continuous, with interim results. It
// stops by itself after a silence or a minute in Chrome, so it is started again while it is wanted.

interface Alt {
  transcript: string;
}
interface Result {
  isFinal: boolean;
  0: Alt;
}
interface RecEvent {
  resultIndex: number;
  results: ArrayLike<Result>;
}
interface Rec {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  start(): void;
  stop(): void;
  abort(): void;
  onresult: ((e: RecEvent) => void) | null;
  onerror: ((e: { error: string }) => void) | null;
  onend: (() => void) | null;
  onspeechstart: (() => void) | null;
}
type RecCtor = new () => Rec;

function ctor(): RecCtor | null {
  if (typeof window === 'undefined') return null;
  const w = window as unknown as { SpeechRecognition?: RecCtor; webkitSpeechRecognition?: RecCtor };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

export interface RecognizerCallbacks {
  interim(text: string): void;
  final(text: string): void;
  speechStart(): void;
  /** The microphone was refused, or recognition cannot run: the engine cannot hear. */
  fatal(code: string): void;
}

export class BrowserRecognizer {
  private rec: Rec | null = null;
  private wanted = false;
  private startedAt = 0;
  private quickEnds = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private lang: string,
    private cb: RecognizerCallbacks,
  ) {}

  static supported() {
    return !!ctor();
  }

  start() {
    this.wanted = true;
    this.open();
  }

  private open() {
    const C = ctor();
    if (!C || !this.wanted || this.rec) return;
    const r = new C();
    r.lang = this.lang;
    r.continuous = true;
    r.interimResults = true;
    r.onresult = (e) => {
      let interim = '';
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const res = e.results[i];
        if (res.isFinal) {
          const t = res[0].transcript.trim();
          if (t) this.cb.final(t);
        } else interim += res[0].transcript;
      }
      if (interim.trim()) this.cb.interim(interim.trim());
    };
    r.onspeechstart = () => this.cb.speechStart();
    r.onerror = (e) => {
      if (e.error === 'not-allowed' || e.error === 'service-not-allowed' || e.error === 'language-not-supported') {
        this.wanted = false;
        this.cb.fatal(e.error);
      }
      // no-speech, aborted, network, audio-capture: onend starts it again
    };
    r.onend = () => {
      if (this.rec !== r) return;
      this.rec = null;
      if (!this.wanted) return;
      // ending again and again at once (network down): wait a little more each time
      this.quickEnds = performance.now() - this.startedAt < 1000 ? this.quickEnds + 1 : 0;
      const delay = Math.min(5000, this.quickEnds * 400);
      this.timer = setTimeout(() => this.open(), delay);
    };
    this.rec = r;
    this.startedAt = performance.now();
    try {
      r.start();
    } catch {
      this.rec = null;
    }
  }

  stop() {
    this.wanted = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    const r = this.rec;
    this.rec = null;
    try {
      r?.abort();
    } catch {
      /* stopped */
    }
  }
}
