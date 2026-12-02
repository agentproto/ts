# @agentproto/voice-openai

OpenAI provider for [`@agentproto/voice`](../voice). Talks to api.openai.com
directly over HTTP and WebSocket; no agent framework is imported.

- **STT (file)**: Whisper, `POST /v1/audio/transcriptions` (multipart). The
  historical `VOICE_STT_PROVIDER=whisper` value resolves here.
- **TTS (file)**: `POST /v1/audio/speech` with `response_format: "pcm"`, raw
  PCM16 mono 24 kHz.
- **Realtime**: the GA Realtime API, `wss://api.openai.com/v1/realtime?model=...`,
  `Authorization: Bearer`, server VAD, native barge-in, function calling.
  Selected with `VOICE_PROVIDER=openai-realtime`.

- **Live API** (`gpt-live-1.1`): `wss://api.openai.com/v1/live/sessions`, selected with
  `VOICE_PROVIDER=openai-live` (`makeOpenAILive`, `createOpenAILiveProvider`, `openaiLive`).
  Maps to the `RealtimeProvider` contract: PCM16 up and down (16 or 24 kHz, fixed at start),
  user and assistant transcripts, server-side turn taking and barge-in, usage (the vendor's
  cumulative billable seconds), `hooks.getSystemPrompt`, `say` (`session.commentary.append`)
  and `injectContext` (`session.thinking.append`, or `session.instructions.append` for a
  `system` note). The session is an `OpenAILiveSession`: `VoiceSession` plus a server-side
  input mute, `muteInput()` / `unmuteInput()` (`session.input_audio.mute` /
  `session.input_audio.unmute`, no payload). The protocol was checked against the real
  endpoint once (start, audio up and down, both transcripts, close with usage); `say`,
  `injectContext` and the mute events follow the published reference and are covered by the
  fake-socket tests only — they were not exercised against the real endpoint.

  The provider declares a duplex descriptor (`capabilities.duplex`, the same data the
  session reports as what actually ran): `duplexMode: "full"`, `listensWhileSpeaking: true`,
  `userInterjectionsTakeTurn: false`, `modelInterjections: true`, `interruption: "inModel"`,
  `serverCancel: false`, `turnEnd: "logical"`, `transcription: "native"`,
  `contextInjection: true`, `tools: "delegated"`, `languages: []`, PCM16 at the session rate
  both ways, `transport: ["websocket"]`, `voices: { catalog: true, cloning: false }`,
  `vad: "model"`.

  Left out of the contract, on purpose:
  - **No turn-end event.** The published reference states "Transcript deltas have no item ID
    or event that marks a completed conversational turn". The assistant turn is closed (final
    transcript, `responseComplete`) by the kit's logical turn end (`createLogicalTurnEnd`
    from `@agentproto/voice`) after `turnQuietMs` without output (default 1500 ms).
  - **No cancel event, from the client or the server.** `interrupt()` stops emitting the
    model's audio and reports the cut; it cannot stop the model, and the server never
    cancels the in-flight reply either. Barge-in is the model's own. The input mute is
    input-only: per the reference, "Muting input does not cancel backend work or stop
    generated speech". `interruptOnUserSpeech: true` also reports a barge-in when a user
    transcript starts during a turn (off by default: the transcript can lag the speech).
  - **Reasoning delegation and tools.** The Live API hands reasoning to a backend
    (`delegation`, default `{ type: "client" }`; `{ type: "responses", ... }` runs a Responses
    model at OpenAI). Its tools and events are not surfaced: `functionCalling` is false,
    `hooks.getTools` and `hooks.onToolCall` are not used, and there is no `pushText` (a text
    turn needs a Responses delegation).
  - `hooks.loadHistory` is not sent.

Realtime turn detection and input transcription are configurable (defaults unchanged):
`makeOpenAIRealtime({ turnDetection: { type: "semantic_vad", eagerness: "low" },
inputTranscription: { model: "gpt-4o-transcribe", language: "en" } })`, or per start call with
`provider: { turnDetection, inputTranscription }`. Both sessions offer `injectContext(text, role?)`
on the realtime side: a conversation item, no response requested.

The API key is read from `OPENAI_API_KEY` and is never put in a URL or a
frame. Per-vendor defaults live in `VOICE_DEFAULTS.providers.openai`
(`@agentproto/voice`). Tests replay exchanges recorded once against the real
API (`scripts/record.mjs`) from `src/__tests__/fixtures/`; a test scans every
fixture for keys, authorization headers and account identifiers.
