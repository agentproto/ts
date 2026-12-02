# @agentproto/voice-qwen

Qwen voice provider for [`@agentproto/voice`](../voice): realtime
speech-to-speech with `qwen-audio-3.1-realtime-flash` on Alibaba Cloud Model
Studio (DashScope). Talks to the vendor's WebSocket directly; no agent
framework is imported.

- **Realtime**: `wss://<WorkspaceId>.<region>.maas.aliyuncs.com/api-ws/v1/realtime?model=...`
  (the legacy `dashscope-intl.aliyuncs.com` domain still works; `workspaceId`,
  `region` and `wsBaseUrl` configure the endpoint). `Authorization: Bearer`,
  server-side turn detection, native turn end, barge-in with server-side
  cancellation, function calling, native input transcription (`fun-asr`).
  Selected with `VOICE_PROVIDER=qwen-realtime`.

The API key is read lazily from `QWEN_API_KEY` (alias `DASHSCOPE_API_KEY`) and
is only ever sent as a bearer header, never in the URL.

```ts
import { createQwenProvider } from "@agentproto/voice-qwen"

const qwen = createQwenProvider({ workspaceId: "ws-xxxx" })
const session = await qwen.realtime!.start({ emit, hooks })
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

## Status and testing

No DashScope key was available where this provider was written: every test
runs against a fake, scripted WebSocket (zero network, zero keys) and the wire
protocol was implemented from the published Alibaba Cloud Model Studio docs
(audio realtime WebSocket access, client events, server events, user guides).
It has NOT been exercised against the real endpoint — a first live run should
watch for: the exact `session.update` reply (`session.updated`), the function
call arguments' arrival event (assumed complete in `response.output_item.added`
or the `response.done` output, whichever carries them), and cloned-voice ids.
