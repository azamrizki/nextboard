// How a tool call shows as a card in the transcript (docs/API-voice.md §5).

const LABELS: Record<string, { id: string; en: string }> = {
  overview: { id: 'Melihat ringkasan', en: 'Looking at the overview' },
  needs_me: { id: 'Mencari yang butuh kamu', en: 'Checking who needs you' },
  agent_reply: { id: 'Membaca jawaban agen', en: "Reading the agent's answer" },
  search_memory: { id: 'Mencari di memori', en: 'Searching memory' },
  send_to_agent: { id: 'Mengirim ke agen', en: 'Sending to the agent' },
  tell_lead: { id: 'Memberi tahu lead', en: 'Telling the lead' },
  answer_agent: { id: 'Menjawab agen', en: 'Answering the agent' },
  stop_agent: { id: 'Menghentikan agen', en: 'Stopping the agent' },
  open: { id: 'Membuka halaman', en: 'Opening a page' },
  talk_to_nextcode: { id: 'Beralih ke NextCode', en: 'Switching to NextCode' },
  confirm: { id: 'Konfirmasi', en: 'Confirmation' },
};

/** "Mengirim ke agen · Arkan". */
export function toolLabel(name: string, args: unknown, lang: 'id' | 'en'): string {
  const base = LABELS[name]?.[lang] ?? name;
  const a = (args && typeof args === 'object' ? args : {}) as Record<string, unknown>;
  const who = [a.agent, a.chat, a.what, a.query].find((v) => typeof v === 'string' && v.trim());
  return who ? `${base} · ${String(who).slice(0, 60)}` : base;
}
