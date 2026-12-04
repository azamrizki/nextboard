// Whether a voice assistant session is open in this tab: the browser voice (voice/tts.ts) leaves
// the attention lines to the assistant meanwhile (docs/API-voice.md §7). Its own module, so the
// browser voice does not load the assistant to ask.

let active = false;

export function assistantActive(): boolean {
  return active;
}

export function setAssistantActive(v: boolean) {
  active = v;
}
