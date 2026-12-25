# @agentproto/voice-openai

## 0.4.2

### Patch Changes

- @agentproto/voice@0.5.2

## 0.4.1

### Patch Changes

- @agentproto/voice@0.5.1

## 0.4.0

### Minor Changes

- 9161c34: Add duplex capability descriptor, logical turn end and duplex harness; declare the descriptor on the OpenAI Live adapter, which now closes turns with the shared logical turn end and offers a server-side input mute

### Patch Changes

- 0223ee2: First release through npm trusted publishing (OIDC): published by the Release workflow without a stored npm token, with provenance. No code change.
- Updated dependencies [0223ee2]
- Updated dependencies [9161c34]
- Updated dependencies [a65ca67]
- Updated dependencies [d0eae9b]
- Updated dependencies [1f69a99]
  - @agentproto/voice@0.5.0

## 0.3.0

### Minor Changes

- ec72854: OpenAI Live API and an HTTP voice transport.

  `@agentproto/voice-openai`: new `openai-live` realtime provider for `gpt-live-1.1` (`wss://api.openai.com/v1/live/sessions`): PCM16 audio both ways at 16 or 24 kHz, user and assistant transcripts, usage from the vendor's own seconds, `hooks.getSystemPrompt`, `say` and `injectContext`. Select it with `VOICE_PROVIDER=openai-live` (`makeOpenAILive`, `createOpenAILiveProvider`, `openaiLive`). The Live API has no turn-end event, no cancel event and no function calling in this contract: see the README for what is mapped and what is left out. The existing `openai-realtime` provider keeps its behavior, and gains `turnDetection` (`server_vad` threshold and silence, or `semantic_vad` eagerness) and `inputTranscription` (model, language) in `OpenAIRealtimeConfig`, also overridable per start call through `provider`; the defaults are unchanged. Its session now has `injectContext`.

  `@agentproto/voice`: `VoiceSession.injectContext?(text, role?)` adds a conversation item without asking for a reply (passed through by the realtime engine; the fake realtime provider records it). New HTTP transport for hosts whose proxy does not relay WebSocket, same wire protocol as the WebSocket one: `createHttpWireSocket` (a `WireSocket` for `attachVoiceSocket`: server-sent-event downstream with `Last-Event-ID` resume, sequenced `POST` batches upstream) in `@agentproto/voice/transport`, and `createHttpClientSocket` (a `ClientSocket` for `createVoiceClient`) in `@agentproto/voice/client`. Defaults: `providers.openai.liveModel`, `liveVoice`, `liveSampleRate`. The registry prefers the provider whose slug matches when a package exports several, and lists `openai-live` in the catalog.

### Patch Changes

- d4fc593: Weekly dependency refresh (minor-patch).
- Updated dependencies [d4fc593]
- Updated dependencies [ec72854]
- Updated dependencies [d5f83d2]
  - @agentproto/voice@0.4.0

## 0.2.1

### Patch Changes

- Updated dependencies [204413d]
- Updated dependencies [87f3a20]
- Updated dependencies [6e462b7]
- Updated dependencies [2dfa454]
  - @agentproto/voice@0.3.0

## 0.2.0

### Minor Changes

- 1601a5a: STT usage entries now carry the vendor model that transcribed the utterance. `SttProvider` gains an optional `models: { stream?, file? }` (the realtime stream and file transcription run different models) and the cascade copies the one that produced each utterance onto the usage entry, as it already does for TTS. The ElevenLabs, OpenAI and AssemblyAI providers report theirs.

### Patch Changes

- Updated dependencies [bc39e63]
- Updated dependencies [83b3c87]
- Updated dependencies [0364992]
- Updated dependencies [fa96d71]
- Updated dependencies [797624c]
- Updated dependencies [615cb30]
- Updated dependencies [1601a5a]
- Updated dependencies [f670111]
  - @agentproto/voice@0.2.0

## 0.1.1

### Patch Changes

- 8e61d2f: Weekly dependency refresh (minor-patch).

## 0.1.0

### Minor Changes

- 1bd0a31: Add `@agentproto/voice-openai`, the OpenAI voice provider: Whisper file-based STT, HTTP TTS, and a GA Realtime WebSocket session (audio in/out, barge-in interruption, function-calling, usage metering). The provider registers under `openai` with a `whisper` STT value alias, ships recorded wire fixtures that the test suite secret-scans, and is declared in the `voice` registry's provider catalog.

  Also fix the voice cascade pipeline's `onTurnEnd` precedence: it no longer fires after `close()`, even when the turn ended voluntarily.

  `@agentproto/voice` becomes publishable (drops `"private": true`), so this release is its first publish (0.0.0 to 0.1.0).

### Patch Changes

- 5b792bc: Remove private product and repository names from comments, docs, examples and tests.

  `@agentproto/auth` no longer ships a vendor provider: the `acmeAuthProvider`-style builtin export is removed and `BUILTIN_AUTH_PROVIDERS` is empty, so the registry starts empty. A host declares its own provider with `parseAuthProviderManifest` (or `defineAuthProvider`) and `registerAuthProvider`, which already existed. Breaking for code that imported the old export or looked the old id up without registering it.

  `@agentproto/role-catalog`: the legacy role map export is now `LEGACY_OPERATOR_ROLE_MAP`.

  `@agentproto/apps` (session-steward): new `extraClosableOrigins` input appended to the closable origin list in force. The generic default roots are `orchestrator` and `orchestrator:*`; a host that stamps its own root label adds it with `extraClosableOrigins`.

  The private Replicate fine-tune entry is dropped from the model catalog.

- 23a5c2c: The TTS usage entry now carries the vendor model that ran. `TtsProvider` gets an optional `model`, the cascade passes it to the usage meter (which already accepted one but was never given it), and the ElevenLabs and OpenAI providers report theirs. Without it a host could only guess which model to price the characters against.
- Updated dependencies [1bd0a31]
- Updated dependencies [fdb4d55]
- Updated dependencies [5b792bc]
- Updated dependencies [81b8e59]
- Updated dependencies [23a5c2c]
  - @agentproto/voice@0.1.0
