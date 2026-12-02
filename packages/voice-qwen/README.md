# @agentproto/voice-qwen

Qwen voice provider for [`@agentproto/voice`](../voice): realtime
speech-to-speech with `qwen-audio-3.1-realtime-flash` and full-duplex live
sessions with `qwen-audio-3.1-live` on Alibaba Cloud Model Studio (DashScope)
and QwenCloud. Talks to the vendor's WebSocket directly; no agent framework is
imported.

- **Realtime**: `wss://<WorkspaceId>.<region>.maas.aliyuncs.com/api-ws/v1/realtime?model=...`
  (the legacy `dashscope-intl.aliyuncs.com` domain still works; `workspaceId`,
  `region` and `wsBaseUrl` configure the endpoint). `Authorization: Bearer`,
  server-side turn detection, native turn end, barge-in with server-side
  cancellation, function calling, native input transcription (`fun-asr`).
  Selected with `VOICE_PROVIDER=qwen-realtime`.
- **Live**: `wss://<WorkspaceId>.<region>.maas.aliyuncs.com/api-ws/v1/live?model=qwen-audio-3.1-live`
  (QwenCloud `wss://ap-southeast-1.maas.qwencloudapi.com/api-ws/v1/live?...`
  without a workspace id; the legacy `/api-ws/v1/realtime` path is deprecated).
  Full duplex with background tasks: the foreground voice model listens while
  it speaks, turn end is the kit's logical silence window, tools are
  delegated. Selected with `VOICE_PROVIDER=qwen-live`. See
  [Qwen Live](#qwen-live-qwen-audio-31-live) below.

The API key is read lazily from `QWEN_API_KEY` (alias `DASHSCOPE_API_KEY`) and
is only ever sent as a bearer header, never in the URL. The Live engine reads
`QWEN_LIVE_API_KEY` first, then the same two variables.

```ts
import { createQwenProvider } from "@agentproto/voice-qwen"

const qwen = createQwenProvider({ workspaceId: "ws-xxxx" })
const session = await qwen.realtime!.start({ emit, hooks })
```

One realtime engine per provider: `createQwenProvider`'s realtime engine stays
`qwen-realtime`, and the Live engine is exposed separately —
`makeQwenLive` (the bare `RealtimeProvider`), or `createQwenLiveProvider` /
the `qwenLive` export as a provider of its own:

```ts
import { createQwenLiveProvider } from "@agentproto/voice-qwen"

const qwenLive = createQwenLiveProvider({ workspaceId: "ws-xxxx" })
const session = await qwenLive.realtime!.start({ emit, hooks })
```

## What is mapped

- **Open**: one `session.update` with the instructions
  (`hooks.getSystemPrompt`), the voice (`VoiceStartOptions.voiceId` wins over
  the config's `voiceId`; without either the field is omitted and the server
  default `longanqian_v3.1` applies), the turn detection (default
  `smart_turn_v2`, recommended by the docs: it filters backchannels and noises,
  which do not take the turn; `server_vad` is the server's own default), the
  tools (`hooks.getTools`, OpenAI-style `tools: [{ type: "function", function:
  { ... } }]`), and `input_audio_transcription: { model: "fun-asr" }` (plus the
  `language` of the start options when given).
- **Audio up**: `pushAudio` streams base64 PCM16LE mono 16 kHz frames as
  `input_audio_buffer.append` (no ack; the mic is sent continuously). The
  session accepts 16 kHz input only, without resampling.
- **Audio down**: `response.audio.delta` (base64 PCM16LE mono 24 kHz, no WAV
  header) is emitted as `emit.audio` at 24 kHz.
- **Transcripts**: `conversation.item.input_audio_transcription.delta` /
  `.completed` → `emit.userTranscript` (partial, then final) and
  `hooks.onTranscript`; `response.audio_transcript.delta` / `.done` →
  `emit.assistantTranscript` (partial, then final) and `hooks.onTranscript`.
- **Turn end (native)**: `response.done` with `status: "completed"` →
  `emit.responseComplete`.
- **Barge-in (server)**: when the user speaks over the reply, the server
  cancels the in-flight response itself — `response.done` with
  `status: "cancelled"` → `emit.interrupt`. `input_audio_buffer.speech_started`
  is an internal note only (the host clears its own playback buffer).
- **`interrupt()`**: sends `response.cancel`; the server answers with a
  `response.done status: "cancelled"`, which reports the interrupt. The
  descriptor declares `serverCancel: true`.
- **Function calling (native)**: a `function_call` item in
  `response.output_item.added` or the `response.done` output →
  `emit.toolCallStart` / `emit.toolCallEnd` with `hooks.onToolCall`, then the
  result goes back as `conversation.item.create` with a `function_call_output`
  item followed by `response.create`. A tool-call-only response does not
  complete the assistant turn: `responseComplete` fires from the response that
  speaks after the result.
- **`injectContext(text, role?)`**: a `conversation.item.create` message item,
  no reply requested. Role mapping: `user` → `user` / `input_text`, `system` →
  `system` / `input_text`, `assistant` → `model` / `output_text` (the API's
  message roles are user / system / model).
- **`commit()`**: a no-op in the automatic turn modes (`server_vad`,
  `smart_turn*`); in push-to-talk (`turnDetection: null` →
  `turn_detection: null`) it sends `input_audio_buffer.commit` followed by
  `response.create`.
- **`close()`**: closes the socket — this API has no `session.close` event.

## The declared duplex descriptor

The provider declares a duplex descriptor (`capabilities.duplex`, the same
object the session reports as what actually ran): `duplexMode: "vadTurns"`,
`listensWhileSpeaking: true`, `userInterjectionsTakeTurn: false`
(`smart_turn_v2` filters backchannels and noises), `modelInterjections: false`
(not documented for this API), `interruption: "server"`, `serverCancel: true`,
`turnEnd: "native"`, `transcription: "native"`, `contextInjection: true`,
`tools: "native"`, the published `qwen-audio-3.1` languages, PCM16 16 kHz in /
24 kHz out, `transport: ["websocket"]`, `voices: { catalog: true, cloning:
true }` (cloned voices via `voice_id` are accepted), `vad: "server"`.

## Left out of the contract, on purpose

- **No `say`** (`say: false`): the API has no client-authored speech request
  for this model.
- **Tools are frozen at open** (`refreshTools: false`): a new tool list would
  need a fresh `session.update`, which this provider does not send
  mid-session.
- **No usage accounting**: no usage event is documented for this API, so
  `getUsage()` reports the session's wall seconds and nothing else.
- **Ambient transcription** (`conversation.item.ambient_audio_transcription.*`,
  the smart_turn backchannels, not part of the conversation context) and
  `conversation.item.input_audio_transcription.failed` are not surfaced.
- **`pushText` and `hooks.loadHistory`** are not offered.

## Qwen Live (`qwen-audio-3.1-live`)

The Live API of Alibaba Cloud Model Studio / QwenCloud: full duplex with
background tasks. The URL's `model` query parameter (`qwen-audio-3.1-live`)
selects the service; the foreground voice model is chosen in `session.update` →
`session.model` (`qwen-audio-3.1-realtime-flash` by default, or
`qwen-audio-4.0-realtime-preview` via `foregroundModel`), and reasoning is
delegated to a backend (`delegation`, `{ type: "client" }` by default, or
`{ type: "responses", ... }`).

### What is mapped

- **Open**: one `session.update` with the foreground model
  (`cfg.foregroundModel`), the instructions (`hooks.getSystemPrompt`), the
  voice (`VoiceStartOptions.voiceId` wins over the config's `voiceId`; both
  default to `yunshu`, the server's default of the eight system voices), the
  turn detection (`turnDetection`, default `duplex`: the model keeps
  listening while it speaks and handles barge-in itself; `server_vad` moves
  turn detection to the server), the delegation, the tools (`hooks.getTools`,
  OpenAI-style `tools: [{ type: "function", function: { ... } }]`), and
  `input_audio_format` / `output_audio_format` (`pcm`).
- **Audio up**: `pushAudio` streams base64 PCM16LE mono 16 kHz frames as
  `session.input_audio.append` (no ack). 16 kHz input only, no resampling.
- **Audio down**: `session.output_audio.delta` (base64 PCM16LE mono 24 kHz)
  is emitted as `emit.audio` at 24 kHz.
- **Transcripts**: `session.input_transcript.delta` → `emit.userTranscript`
  (partial), `session.output_transcript.delta` → `emit.assistantTranscript`
  (partial). There is no documented completed event: the pending user
  utterance is finalized when the assistant starts to answer, and the
  assistant transcript when the turn closes; both reach `hooks.onTranscript`.
- **Turn end (logical)**: no turn-end event is documented for this service,
  so the kit's `createLogicalTurnEnd` closes the turn after `turnQuietMs`
  (default 1500 ms) without model output — `session.output_audio.delta` and
  `session.output_transcript.delta` arm the window — then emits the final
  `assistantTranscript` and `emit.responseComplete`.
- **`interrupt()`**: no cancellation event is documented either. The output is
  dropped locally (nothing the model still says reaches the host — dropped
  output keeps the quiet window armed, so the drop only lifts after genuine
  silence) and the cut is reported as `emit.interrupt`; the server is never
  asked to cancel (`serverCancel: false`). A user transcript lifts the drop.
  An interrupt with no assistant turn open is a no-op: it does not drop the
  next reply.
- **Function calling (frontend)**: a `function_call` item in `session.event`
  → `emit.toolCallStart` / `emit.toolCallEnd` with `hooks.onToolCall`, then
  the result goes back as a `session.item.create` `function_call_output`
  item. Each `call_id` is dispatched once.
- **`say(directive)`**: `session.commentary.append` (speakable context, spoken
  by the foreground model in its turn).
- **`injectContext(text, role?)`**: a system note is a
  `session.instruction.append`; a user or assistant note is a silent
  `session.item.create` message item (`input_text`). Neither requests a
  reply.
- **`muteInput()` / `unmuteInput()`** (typed on `QwenLiveSession`):
  `session.input_audio.mute` / `.unmute`, input-only, no payload.
- **Usage**: `session.usage.updated` / `session.closed` `usage.seconds` are
  cumulative and metered as increments on the session's usage record.
- **`commit()`**: a no-op — the foreground model detects the turns itself.
- **`close()`**: `session.close` (it carries an `event_id`, as the API
  requires), then the socket after `session.closed` or `closeTimeoutMs`
  (default 2000 ms), whichever comes first.

### The declared duplex descriptor

`duplexMode: "full"`, `listensWhileSpeaking: true` (`turn_detection:
"duplex"`), `userInterjectionsTakeTurn: false` (the foreground model filters
them), `modelInterjections: false` (not documented), `interruption:
"inModel"` (barge-in is handled by the foreground model, in the stream),
`serverCancel: false` (no cancellation event is documented),
`turnEnd: "logical"` (the kit's silence window), `transcription: "native"`
(both transcript deltas), `contextInjection: true`, `tools: "delegated"`
(background tasks run on the delegation backend), `languages: []` (the Live
pages do not list them), PCM16 16 kHz in / 24 kHz out, `transport:
["websocket"]`, `voices: { catalog: true, cloning: false }` (cloning is not
documented for the Live service), `vad: "model"`. With
`turnDetection: "server_vad"` the session instead reports what actually ran:
`duplexMode: "vadTurns"`, `listensWhileSpeaking: false`,
`userInterjectionsTakeTurn: true`, `vad: "server"` (the rest unchanged).

### Left out of the contract, on purpose

- **Delegation is the host's**: `tools: "delegated"` means the background
  tasks run on the delegation backend (the client, or a backend Responses
  model); the backend's `response.event` events (whose `response.completed`
  ends the backend response, not the spoken turn) are not surfaced. Frontend
  function calls ARE surfaced, but the delegation itself is not the kit's.
- **No `response.create` after a frontend tool result**: whether the service
  needs one to resume is not documented; the foreground model owns the turn
  flow and none is sent.
- **Tools are frozen at open** (`refreshTools: false`): a new tool list would
  need a fresh `session.update`, which this provider does not send
  mid-session.
- **`VoiceStartOptions.language` is not sent** (no language selector is
  documented in `session.update` for this service).
- **`session.thinking.append`, `response.item.create`, `response.create`**
  have no mapping in the kit's session surface and are not sent;
  **`pushText` and `hooks.loadHistory`** are not offered.

### Limits

The service allows **5 simultaneous WebSocket connections** per key and is
**billed by the second** (`usage.seconds`); the usage record carries the
vendor-reported audio seconds and nothing else.

## Status and testing

No DashScope key was available where these providers were written: every test
runs against a fake, scripted WebSocket (zero network, zero keys) and the wire
protocol was implemented from the published Alibaba Cloud Model Studio and
QwenCloud docs (realtime and Live WebSocket access, client events, server
events, user guides). Neither provider has been exercised against the real
endpoint — a first live run should watch for: the exact `session.update`
reply (`session.updated`), the function call arguments' arrival event
(assumed complete in `response.output_item.added` or the `response.done`
output for `qwen-realtime`, and in the `session.event` item for `qwen-live`,
whichever carries them), cloned-voice ids, and, for `qwen-live`, the exact
`input_audio_format` / `output_audio_format` values and the shape of the
`*.appended` acks.
