# @agentproto/voice-gemini

Google Gemini provider for [`@agentproto/voice`](../voice). Talks to
`generativelanguage.googleapis.com` directly over WebSocket; no agent
framework is imported.

- **Realtime (Live)**: the bidirectional Live API,
  `wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent`,
  selected with `VOICE_PROVIDER=gemini-live`. One WebSocket per session, one
  `setup` message (model under `models/`, AUDIO response modalities, the
  prebuilt voice from the defaults, input and output audio transcription,
  tool declarations), audio in as base64 PCM16 (`audio/pcm;rate=<n>`),
  `activityEnd` as the reply commit (the API runs with its automatic VAD off,
  like the studio adapter), transcripts out on both sides, `turnComplete` as
  the end of turn, and `usageMetadata` mapped onto the kit's token buckets
  (undifferentiated counts, so they land in the text buckets).
- **Interruption**: the Live wire has no client-side cancel; `interrupt()`
  cuts playback client-side (one `interrupt`, no audio after it) and the next
  reply starts from the next `commit()`. The server's own cut
  (`serverContent.interrupted`) maps to the same event.
- **Tools are frozen at setup** on this wire (no session.update):
  `refreshTools()` reconnects the session with a fresh setup, mirroring the
  studio adapter.
- **STT / TTS**: not implemented; the kit composes them from the other
  providers (Whisper, ElevenLabs, AssemblyAI).

## Duplex descriptor

The provider declares `capabilities.duplex`, the same object on the provider
and on every session it starts (`VoiceSessionCapabilities.duplex` carries
what actually ran). It is purely declarative — `@agentproto/voice` attaches
no logic to it; it is data for hosts and for the duplex comparison harness
in `@agentproto/voice/testing`.

- `duplexMode: "vadTurns"` — turns are detected with the API's VAD, and a
  user interjection cancels the in-flight reply, so
  `listensWhileSpeaking: false` and `userInterjectionsTakeTurn: true`. The
  model produces no backchannels (`modelInterjections: false`).
- `interruption: "server"`, `serverCancel: true` — the API cuts the turn
  itself on barge-in: `serverContent.interrupted` ("the ongoing generation
  is canceled and discarded").
- `turnEnd: "native"` — `serverContent.turnComplete` ends the turn; no
  logical heuristic runs.
- `transcription: "native"` — `serverContent.inputTranscription` and
  `serverContent.outputTranscription`.
- `contextInjection: true` — `injectContext()` sends a `clientContent` turn
  with `turnComplete: false` (context only, no reply). The wire has no
  system turn: `system` maps to a `user` turn, `assistant` to the wire's
  `model` role.
- `tools: "native"` — `toolCall.functionCalls`, mapped to
  `toolCallStart`/`toolCallEnd` and `hooks.onToolCall`.
- `languages: []` — data only: the API documents 70+ languages (French
  included) but no fixed list is declared.
- `audio` — input `audio/pcm` 16 kHz, output `audio/pcm` 24 kHz,
  consistent with `inputSampleRates`/`outputSampleRate`.
- `transport: ["websocket"]`, `voices: { catalog: true, cloning: false }`
  (prebuilt voices only), `vad: "server"` — the API's
  `realtimeInputConfig.automaticActivityDetection`; a host can run its own
  VAD instead and drive turns with `realtimeInput.activityStart`/`End`
  (this provider's `commit()` sends `activityEnd`).

Limits, documented rather than invented:

- The kit-level `serverVad: false` describes this session, not the wire:
  the setup frame does not enable `automaticActivityDetection`, so turns
  are committed with `commit()` (`activityEnd`), like the studio adapter.
  The descriptor's `vad: "server"` names the API's own VAD.
- `toolCallCancellation` is received but not mapped: the kit has no event
  for a cancelled tool call. `goAway` is not surfaced either.

The API key is read from `GEMINI_API_KEY` (else `GOOGLE_API_KEY`, the
`@google/genai` convention) and travels only in the WebSocket URL query; it
never appears in a frame. Per-vendor defaults live in
`VOICE_DEFAULTS.providers.gemini` (`@agentproto/voice`).

Tests run on **scripted protocol frames**, written from the wire the studio
runs in production (no recorded fixtures: the only Google API key on this
machine answers 403 PERMISSION_DENIED, a billing-account issue only an
operator can lift). `scripts/record.mjs` turns the scripted frames into real
recordings once the account accepts requests again; see the comment at the
top of `src/__tests__/gemini.test.ts`.
