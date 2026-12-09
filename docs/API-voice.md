# Voice assistant (experimental)

A spoken assistant for the whole of NextBoard: the owner talks, it answers out loud, it can be
interrupted, and it acts on NextBoard (who needs me, tell an agent, ask the lead, open a board),
or it hands the conversation to one NextCode chat. Off by default (`settings.voice.assistant`).
It sits next to the older push-to-talk and dictation (docs/API-studio.md §11), which do not change.

Goal: fluent, NextBoard-native, and cheap: free by default on the subscriptions the owner already
has (the brain is a NextCode chat on the NextCode account), with paid engines to choose from.

## 1. Engines

An **engine** is how a turn is heard, thought and spoken. `settings.voice.engine`:

| Engine | Hears | Thinks | Speaks | Cost |
|---|---|---|---|---|
| `pipeline` (default) | `listen` | the voice NextCode chat (§4) | `speak` | free (`whisper` and `piper` by default) |
| `realtime` | OpenAI Realtime (`realtimeModel`, speech to speech) | the same model, with the tools of §5 | the same model | per token, the OpenAI provider |
| `live` | GPT-Live (`liveModel`) | the voice NextCode chat, through GPT-Live's client delegation (§3.3) | GPT-Live | per minute, the OpenAI provider |

`listen` (pipeline only): `browser` (Web Speech; audio goes to Google/Microsoft), `openai`
(`gpt-4o-mini-transcribe` through the hub), `whisper` (whisper.cpp on the hub, installed by the hub when in use, §3.6).
`speak` (pipeline only): `browser` (speechSynthesis), `piper` (Piper on the hub, installed by the hub when in use),
`openai` (`gpt-4o-mini-tts` through the hub).

The browser always finds turns itself in `pipeline`: a voice activity detector (Silero VAD in the
browser, `@ricky0123/vad-web`) says when the owner starts and stops talking, and stops the
assistant's speech the moment the owner talks over it (barge-in). `realtime` and `live` do their own
turn taking.

## 2. Settings (`settings.voice`, hub, JSON merge patch)

```jsonc
"voice": {
  "assistant": false,                 // the beta is on
  "engine": "pipeline",               // pipeline | realtime | live
  "listen": "whisper",                // browser | openai | whisper
  "speak": "piper",                   // browser | piper | openai
  "brainModel": "haiku",              // model of the voice NextCode chat ("" = NextCode's default)
  "provider": "",                     // OpenAI provider id (kind "openai") for openai/realtime/live; "" = none
  "realtimeModel": "gpt-realtime-2.1-mini",
  "liveModel": "gpt-live-1.1",
  "openaiVoice": "marin",             // alloy ash ballad coral echo sage shimmer verse marin cedar
  "piperVoice": "id_ID-news_tts-medium",
  "language": "id",                   // ISO 639-1 the assistant speaks and hears: id | en
  "idleCloseSec": 120,                // a session closes after this long without speech (30..900)
  "allowSend": true,                  // send to agents, the lead and NextCode without asking
  "allowOpen": true,                  // open pages without asking
  "allowRisky": false                 // answer a permission, stop an agent: ask "ya?" first when false
}
```

Validation: unknown values → `400 bad_setting`; `provider` must be an existing provider of kind
`openai` when non-empty. `engine` `realtime`/`live`, `listen:"openai"`, `speak:"openai"` need `provider`.

## 3. Hub endpoints (all `authed`, JSON unless said)

### 3.1 Status
- `GET /api/voice` → `{ settings: Voice, ready: {pipeline, realtime, live: bool}, missing: [string],
  local: {piper: LocalEngine, whisper: LocalEngine}, monthCost: number, budget: number }`
  where `LocalEngine = {state: "absent"|"installing"|"ready"|"failed", progress?: 0..1, error?, sizeMB?}`
  and `missing` says in plain words what an engine still needs ("an OpenAI provider", "Piper").

### 3.2 Sessions
- `POST /api/voice/sessions` `{projectId?, workspaceId?, route?}` → `201 {id, chatId, engine, language, idleCloseSec}`.
  Opens a voice session: makes (or reuses, per owner and project) the **voice NextCode chat** (§4),
  starts its CLI ahead of time (`Driver.Warm`), and checks the provider budget for paid engines
  (`402 voice_budget` when spent). `route` is the page the owner is on (for "open this").
  `409 voice_off` while `settings.voice.assistant` is off; `409 voice_needs_claude` when NextCode's
  account cannot run the voice chat.
- `DELETE /api/voice/sessions/{id}` → `{ok}`. Ends it.
- `POST /api/voice/sessions/{id}/context` `{projectId?, workspaceId?, route?}` → `{ok}`: the page changed.

### 3.3 OpenAI connections (the API key never leaves the hub; the browser's audio goes to OpenAI)
- `POST /api/voice/sessions/{id}/realtime` body = the browser's SDP offer (`Content-Type: application/sdp`)
  → the SDP answer (`application/sdp`). The hub posts a multipart form (`sdp`, `session`) to
  `https://api.openai.com/v1/realtime/calls` with the provider's key. `session` =
  `{type:"realtime", model, instructions, audio:{input:{transcription:{model:"gpt-4o-mini-transcribe", language}, turn_detection:{type:"semantic_vad"}}, output:{voice}}, tools: <§5 as function tools>, tool_choice:"auto"}`.
  The browser opens the data channel `oai-events` before its offer and runs function calls through §3.4.
- `POST /api/voice/sessions/{id}/live` `{sdp}` → `{sdp, liveSessionId}`. The hub calls
  `POST https://api.openai.com/v1/live/sessions` with
  `{session:{model, instructions, delegation:{type:"client"}}, transport:{type:"webrtc", sdp}}` and returns
  `transport.sdp`. On the data channel the browser answers `session.delegation.created` by asking the
  voice NextCode chat (`POST …/turn`, the request is the input transcript since the last delegation)
  and sends the reply as `session.commentary.append {delegation_id, content}`.
- `POST /api/voice/sessions/{id}/usage` `{engine, model, seconds?, standbySeconds?, tokens?: {audioIn, audioInCached, audioOut, textIn, textInCached, textOut}, ttsChars?, sttSeconds?}`
  → `{ok, monthCost}`. The browser reports what it used, before it ends the session (realtime: the
  sum of `response.done` usage, where `audioIn`/`textIn` count every input token and the `*Cached`
  fields the cached part of them; live: the `session.closed` usage). The hub prices it (§6) and writes
  a ledger entry with its cost on the provider. Speech through the hub (§3.5) is recorded by the hub
  as it runs: the browser does not report it.

### 3.4 Tools and turns
- `POST /api/voice/sessions/{id}/tools/{name}` `{args}` → `ToolResult` (§5). Runs one tool for the
  `realtime` engine (the browser forwards the model's function call).
- `POST /api/voice/sessions/{id}/turn` `{text}` → `{reply, actions: [ClientAction]}`. One spoken turn
  for `pipeline` and `live`: sends `text` to the voice NextCode chat, waits for the end of its turn
  (≤ 90 s, `504 voice_timeout`), and returns its last reply text plus the client actions its tools
  asked for during the turn. A turn that is still running is interrupted first (the owner spoke again).
  Streaming is optional: the web may also follow the chat's own WebSocket for early sentences.
- `POST /api/voice/sessions/{id}/talk` `{sessionId}` → `{ok}`: the NextCode chat the owner talks to
  directly (`talk_to_nextcode` sets it too); `""` = back to the assistant. While it is set, a turn goes
  to that chat as said (no context line), and its reply comes back for the ear with what it asks; the
  owner's words answer a question or permission it waits on; "kembali ke asisten" / "back to the
  assistant" ends it (`actions: [{kind:"leaveNextcode"}]`). A turn waits 60 s; past that the reply
  says it works on, and a `say` action tells the owner when it is done.

### 3.5 Speech through the hub (pipeline)
- `POST /api/voice/stt` multipart `audio` (WAV 16 kHz mono, ≤ 60 s), `language` → `{text, seconds}`.
  Uses `listen`: `openai` → `https://api.openai.com/v1/audio/transcriptions` (`gpt-4o-mini-transcribe`);
  `whisper` → the local whisper server. `409 voice_engine_missing` when not installed / no provider.
Errors of OpenAI and the local engines: `409 voice_engine_missing` (not installed, no provider or key),
`502 voice_upstream` (OpenAI's own message), `504 voice_timeout`, `502 voice_engine_failed`.

- `POST /api/voice/tts` `{text, voice?}` → `audio/wav` (or `audio/mpeg` for openai). Uses `speak`:
  `piper` → the local Piper process; `openai` → `https://api.openai.com/v1/audio/speech`
  (`gpt-4o-mini-tts`, `instructions: "Speak naturally, warm and brief"`). One sentence at a time (≤ 600 chars).

### 3.6 Local engines
The hub installs the ones `settings.voice` uses by itself (the assistant on, engine `pipeline`,
`listen:"whisper"`, `speak:"piper"`), when it starts and when the voice settings change; one that
failed is tried again only when the voice settings change. The endpoints below do it by hand.

- `POST /api/voice/local/{engine}/install` (`piper` | `whisper`) → `202 {state:"installing"}`; progress
  as `voiceLocal` events `{type:"voiceLocal", engine, state, progress?, error?}`.
  - Piper: release `2023.11.14-2` `piper_linux_x86_64.tar.gz` (pinned SHA-256) and the voice
    `id_ID-news_tts-medium.onnx` + `.json` (and `en_US-lessac-medium` for English), from
    `huggingface.co/rhasspy/piper-voices` (pinned SHA-256), into `<data>/voice/piper/`.
    Linux x86_64 and arm64 only.
  - Whisper: whisper.cpp source at a pinned tag, built with cmake (needs a C++ compiler and cmake;
    `failed` with that error otherwise), model `ggml-small-q5_1.bin` (pinned SHA-256), into
    `<data>/voice/whisper/` (only the binary and the model are kept). The hub starts `whisper-server`
    on a loopback port at the first transcription and stops it 5 minutes after the last one.
  - Downloads come only from GitHub and Hugging Face; each file's SHA-256 is checked as it downloads.
    `failed` is kept until the hub restarts. Not Linux: `501`.
- `DELETE /api/voice/local/{engine}` → `{ok}` removes it (`409 voice_installing` while installing).

## 4. The voice NextCode chat

A NextCode chat made for the assistant (`CreateRequest.Voice: true`, `panel: true`, no tile), one per
owner and project ("" for no project), reused across sessions while its conversation is under 40
turns (then a fresh one). It runs on the NextCode account (subscription by default) with model
`settings.voice.brainModel` and effort `low`, permission mode `bypassPermissions` with **no Claude
Code tools** (`--tools ""`): its only tools are the hub's voice tools over MCP (§5). Its system prompt
adds the voice persona:

> You are the owner's spoken assistant inside NextBoard. Everything you write is read aloud: answer in
> one to three short sentences, plain spoken language, no Markdown, no code, no lists, no paths, no ids.
> Speak the owner's language (Indonesian unless they speak English). Use the tools to look things up
> and act; never guess what agents are doing. Say what you are about to do in a few words when a tool
> takes time. For anything that cannot be undone, the tool asks for a confirmation: ask the owner
> "ya atau batal?" and call `confirm` with their answer. When the owner wants to talk to a NextCode
> chat directly, call `talk_to_nextcode`.

It is in no project or board and has no handle; sessions carry `voice: true` (and `voiceProject`) and
the web lists it nowhere. Its turns raise no attention.

## 5. Tools

The same tools, run by the hub, for every engine: over MCP for the voice NextCode chat (tool names
`mcp__nextboard__<name>`), and over §3.4 for `realtime`. Arguments name agents the way the owner says
them: a handle ("Arkan"), a NextCode chat title, or an id; the hub resolves them in the session's
project first, then everywhere (`didYouMean` when unsure).

| Tool | Args | Does | Permission |
|---|---|---|---|
| `overview` | `projectId?` | projects, their agents (handle, kind, state, what they do), busy NextCode chats | read |
| `needs_me` | — | agents waiting for the owner and what they ask | read |
| `agent_reply` | `agent` | the agent's last answer, shortened for the ear | read |
| `search_memory` | `query`, `projectId?` | memory passages | read |
| `send_to_agent` | `agent`, `text` | delivers to a console (delivery guard) or a NextCode chat | `allowSend` |
| `tell_lead` | `text`, `projectId?` | an order to the project's lead (`source:"voice"`) | `allowSend` |
| `answer_agent` | `agent`, `answer` | answers a waiting question or permission | `allowRisky` |
| `stop_agent` | `agent` | interrupts the agent's turn | `allowRisky` |
| `open` | `what` (`board`/`code`/`memory`/`nextcode`/`settings`), `projectId?`, `target?` | the browser opens that page | `allowOpen` |
| `talk_to_nextcode` | `chat?` (title or id; "" = the project's latest; "new"), `projectId?` | the owner now talks to that chat (§3.4 talk); not offered to `realtime`, which relays with `send_to_agent` and `agent_reply` | `allowOpen` |
| `confirm` | `confirmId`, `yes` | runs or drops an action that waited for a confirmation | — |

`ToolResult = {ok, say?, data?, needsConfirm?: {confirmId, question}, action?: ClientAction, error?}`.
A tool without permission returns `needsConfirm` instead of acting (held 2 minutes).
`ClientAction = {kind:"navigate", url} | {kind:"nextcode", sessionId, title} | {kind:"leaveNextcode"} | {kind:"say", text}`.
Actions asked for by the voice chat's tools are also published as a `voiceAction` event
`{type:"voiceAction", voiceSessionId, action}` so the browser holding that session runs them.

## 6. Cost

Recorded on the OpenAI provider's ledger (`ledgerEntry.Cost`, USD), counted in `monthCost` and the
budget like every other use, purpose `voice`:

| Model | Price |
|---|---|
| `gpt-realtime-2.1`, `gpt-realtime-2`, `gpt-realtime` | per 1M tokens: audio in 32, cached 0.40, audio out 64, text in 4, text out 24 |
| `gpt-realtime-2.1-mini`, `gpt-realtime-mini` | audio in 10, cached 0.30, audio out 20, text in 0.60, text out 2.40 |
| `gpt-live-1.1`, `gpt-live-1` | 0.05 per active minute, 0.02 per standby minute |
| `gpt-4o-mini-transcribe` | 0.003 per minute |
| `gpt-4o-mini-tts` | 0.015 per minute of speech (≈ 900 characters) |

A provider's own `prices` for the model win over these. `pipeline` on `browser`/`whisper`/`piper`
costs nothing but the NextCode account's usage.

## 7. Web (`web/src/assistant/`)

- The **Assistant** button in the app header (beta badge), only with `settings.voice.assistant`;
  `Ctrl+Space` (⌘+Space is the OS's) toggles it anywhere outside a console.
- Desktop: a panel bottom right (mockups/voice-assistant §1); phone (≤ 640 px): full screen with the
  big orb (§3). States: `connecting`, `listening`, `thinking`, `speaking`, `confirm`, `nextcode`
  (talking to a chat), `error`, `closed`.
- Transcript of the session in the panel; tool calls as action cards; a confirmation as a card with
  Ya / Batal (spoken "ya"/"batal" works too).
- While a session is open, `attention` events (`needsYou`, `finished`) of the owner's agents are said
  by the assistant (it replaces the browser voice's announcements for that time).
- Closes itself after `idleCloseSec` without speech, and when the tab is hidden for 60 s.
- The pipeline's voice activity detector (Silero, `@ricky0123/vad-web` with `onnxruntime-web`) is
  loaded only when a pipeline session starts; its model and WebAssembly are served by the hub from
  `assets/vad-<hash>/` (copied from node_modules at build), single-threaded and without workers, under
  the app's CSP. When it cannot load, an energy detector on the mic worklet takes its place.
- Settings › Voice gains a **Voice assistant** section, marked **Experimental** (off by default): on/off, engine, listen, speak, provider,
  models, voice, language, idle close, the four permissions, local engine install buttons with progress,
  and this month's cost.
