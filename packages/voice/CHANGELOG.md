# @agentproto/voice

## 1.0.0

### Major Changes

- 7d5eddd: Add owner-side voice provider setup. The voice registry reads a persistent local credential store with environment-variable transition fallback, the daemon exposes diagnostic voice provider status, and the CLI adds `agentproto voice setup`, `list`, `status`, and `prefs` for credential entry from stdin, file, or environment variable with bounded access verification. Failed rotations keep the existing valid profile, and secrets are never passed as command arguments or returned by tools.

### Minor Changes

- 4ad456e: Add optional rich file transcription to the AssemblyAI STT provider: speaker separation and multilingual code-switching request flags, segment/word/model/duration result fields, and explicit failures when a requested feature is missing instead of silent downgrades or resubmission.
- 37c791d: Add `voice_speak` to the daemon: an agent or a UI hands over a text, the host synthesizes it with a configured voice provider and gets back a playable audio file plus the usage data. The provider is resolved from the call, then from the owner's voice preferences (`synthesis`), then from a fixed order that keeps the cloud providers first and the on-device voice last as the no-key fallback; a provider that is not ready is answered with the exact command or variable that configures it, and nothing is synthesized. The text ceiling is explicit (4000 characters per call), the destination must sit inside the caller's own roots and is refused before any provider call, protected host paths are refused before writing, and the tool never retries a failed synthesis. Raw `audio/pcm` is wrapped in a WAVE container so every result is a file a player opens. Cost reports `measured`, `estimated` or `unknown`, never a zero for an unknown price: `TtsResult` gains an optional vendor-reported `costUsd`, which the local provider sets to a real zero. `toSpokenText` gains a `writtenForms` option so a host that cannot name the content language still strips markdown and links without reading digits with another language's rules.
- 79a81b3: Add file-path transcription support to `voice_transcribe`: keep the existing extract mode unchanged, accept an authorized local file path, resolve symlinks and check path permissions before reading, and stream the file to providers that support file-path input (Groq, OpenAI, AssemblyAI, ElevenLabs and Mistral wired) without loading the whole file into memory. Provider-declared max file sizes are enforced before upload with a clear error that names configured providers that can accept the file. File jobs are tracked (state, progress, result, cancel, resume id, retry once a job failed or was cancelled), persisted for restart safety, and report provider/model/processed duration/cost with an explicit measured, estimated, or unknown cost status.

### Patch Changes

- 8f1f1ec: Add `@agentproto/voice-local`: a generic on-device text-to-speech provider driven by model cards and pluggable engine adapters, shipped with the `ptts` engine and the `gradium/phonon-40m-fr` card (no bundled weights), and registered in the voice catalogue.
- 15c3bd6: Add `@agentproto/voice-mistral`: Voxtral 3.1 file transcription and speech generation, with the provider listed in the voice catalogue.
- Updated dependencies [b65741a]
  - @agentproto/provider-kit@0.9.1

## 0.5.2

### Patch Changes

- Updated dependencies [053219d]
  - @agentproto/provider-kit@0.9.0

## 0.5.1

### Patch Changes

- Updated dependencies [3852d25]
- Updated dependencies [9b14e0b]
  - @agentproto/provider-kit@0.8.0

## 0.5.0

### Minor Changes

- 9161c34: Add duplex capability descriptor, logical turn end and duplex harness; declare the descriptor on the OpenAI Live adapter, which now closes turns with the shared logical turn end and offers a server-side input mute
- a65ca67: Add qwen-live (qwen-audio-3.1-live full-duplex sessions) to @agentproto/voice-qwen with a duplex capability descriptor, and register the qwen-live provider in the voice catalog
- d0eae9b: Add the Qwen voice provider for @agentproto/voice: qwen-realtime (speech-to-speech with qwen-audio-3.1-realtime-flash), with a duplex capability descriptor; register it in the voice catalog
- 1f69a99: Add the measured turn-taking and listening bricks to the kit: `createSemanticTurnEnd` and `describeUtterance` (a turn end decided on what was said, with French and English language tables and `resolveSemanticTurnEnd` for spec validation), `createReplyHold` (keep the model's reply back until the semantic verdict commits), and the listening-cue family — `normalizeListeningCues`, `decideListeningCue`, `createListeningController`, `createNativeMurmurFilter`, `applyGain`/`trimSilence`, plus the shared `createCueLimiter` cadence limiter. All additive: the existing `createLogicalTurnEnd` API is unchanged, and nothing in the transport or the provider contracts changes. Configuration errors are raised as `VoiceConfigError`.

### Patch Changes

- 0223ee2: First release through npm trusted publishing (OIDC): published by the Release workflow without a stored npm token, with provenance. No code change.
- Updated dependencies [0223ee2]
  - @agentproto/provider-kit@0.7.2

## 0.4.0

### Minor Changes

- ec72854: OpenAI Live API and an HTTP voice transport.

  `@agentproto/voice-openai`: new `openai-live` realtime provider for `gpt-live-1.1` (`wss://api.openai.com/v1/live/sessions`): PCM16 audio both ways at 16 or 24 kHz, user and assistant transcripts, usage from the vendor's own seconds, `hooks.getSystemPrompt`, `say` and `injectContext`. Select it with `VOICE_PROVIDER=openai-live` (`makeOpenAILive`, `createOpenAILiveProvider`, `openaiLive`). The Live API has no turn-end event, no cancel event and no function calling in this contract: see the README for what is mapped and what is left out. The existing `openai-realtime` provider keeps its behavior, and gains `turnDetection` (`server_vad` threshold and silence, or `semantic_vad` eagerness) and `inputTranscription` (model, language) in `OpenAIRealtimeConfig`, also overridable per start call through `provider`; the defaults are unchanged. Its session now has `injectContext`.

  `@agentproto/voice`: `VoiceSession.injectContext?(text, role?)` adds a conversation item without asking for a reply (passed through by the realtime engine; the fake realtime provider records it). New HTTP transport for hosts whose proxy does not relay WebSocket, same wire protocol as the WebSocket one: `createHttpWireSocket` (a `WireSocket` for `attachVoiceSocket`: server-sent-event downstream with `Last-Event-ID` resume, sequenced `POST` batches upstream) in `@agentproto/voice/transport`, and `createHttpClientSocket` (a `ClientSocket` for `createVoiceClient`) in `@agentproto/voice/client`. Defaults: `providers.openai.liveModel`, `liveVoice`, `liveSampleRate`. The registry prefers the provider whose slug matches when a package exports several, and lists `openai-live` in the catalog.

### Patch Changes

- d4fc593: Weekly dependency refresh (minor-patch).
- d5f83d2: Make the realtime session `close()` idempotent: a second call reuses the first, so it no longer re-reads usage after the final record was delivered or closes the provider twice.
- Updated dependencies [d4fc593]
  - @agentproto/provider-kit@0.7.1

## 0.3.0

### Minor Changes

- 204413d: add browser transport: `@agentproto/voice/transport` (WebSocket server bridge with PCM binary frames, JSON control and playback clock) and `@agentproto/voice/client` (browser client with Web Audio capture and playback)
- 6e462b7: `VoiceEmit.interrupt(info?)` now carries `{ heardText, unheardText }` from the cascade engine: the text the caller had heard when a barge-in or a manual interrupt cut the turn, estimated from the audio delivered and the host's playback view (absent without a playback view). New exported type `InterruptInfo`.

### Patch Changes

- 87f3a20: add Groq voice provider (Whisper file transcription, OpenAI-compatible endpoint) and register it in the voice catalog with its default model
- 2dfa454: Split the cascade call pipeline into processors (utterance buffer, streaming STT state, barge-in detector, utterance transcript) with no change of behavior; the existing pipeline and defaults-conformance suites are the proof.

## 0.2.0

### Minor Changes

- bc39e63: Add `@agentproto/billing/spend` (`createHolds`: reserve before a metered action, settle at the real cost capped to the reserve, release on failure, sweep the holds a crash left open, all idempotent by key, on the AIP-49 `reserve`/`capture`/`release` verbs) and `guardVoiceCall` in `@agentproto/voice` (authorize before the call opens, poll a balance checkpoint with warn and cutoff, settle in a `finally`).

  Contract tests a host overlay runs on every upgrade are exported: `holdsContractCases` (`@agentproto/billing/contract-tests`) and `voiceBillingGateConformanceCases` (`@agentproto/voice/testing`).

- 83b3c87: Add `deltasToIterable` (callback brain to `AsyncIterable<string>`) and `usageToCatalogEvents` / `catalogModelId` / `normalizeModelId` (usage record to billable events keyed by a catalog model id, per-provider mapping supplied by the host), so hosts stop copying them. Usage entries and catalog events carry an optional, opaque `credentialSource` label, set with `UsageMeter.setCredentialSource`.
- 0364992: Add `VoiceStartOptions.onUsage`: the final usage record is handed to the host once when a cascade or realtime session closes (same content as `getUsage()` after `close()`). A throwing or rejecting sink is swallowed and never affects the session.
- fa96d71: Add `createPlaybackClock`, a server-side estimate of the client's playback queue (`sent`, `reset`, `queuedMs`, `waitBelow`) to pass as `CascadeOptions.playback`, so hosts no longer copy it.
- 797624c: Add a processor pipeline to the cascade engine: `Transformer` (on the path, measured budget, fail-open, circuit breaker) and `Observer` (off the path, read-only, bounded queue), `defineTransformer` / `defineObserver`, `ProcessorConfigError` raised at mount for missing or duplicate names, shared facets without `after`, and bad budgets, `processors` in the start options, `hooks.onProcessorEvent`, `session.getProcessorStats()`, and `BrainEvent` (`activity`, `tool-start`) so a long tool call resets the brain guards. The `textOut` point (reply text before sentence splitting and TTS) is active; `audioIn`, `transcript` and `audioOut` are reserved. `@agentproto/voice/testing` gains `runProcessorContractSuite` and `makeReferenceProcessorSession`.
- 615cb30: Add `spokenTextProcessor({ locale, stripLabels })` to `@agentproto/voice/text`: the reference `textOut` transformer, named `spoken-text`. It buffers streamed reply text up to a sentence boundary (or the end-of-reply chunk) before normalizing it, so numbers and dates are never cut between chunks; brain events pass through untouched.
- 1601a5a: STT usage entries now carry the vendor model that transcribed the utterance. `SttProvider` gains an optional `models: { stream?, file? }` (the realtime stream and file transcription run different models) and the cascade copies the one that produced each utterance onto the usage entry, as it already does for TTS. The ElevenLabs, OpenAI and AssemblyAI providers report theirs.
- f670111: Add `@agentproto/voice/text`: deterministic spoken-text normalization (`toSpokenText`, `normalizeWrittenForms`, `splitSpokenText`, `hasWrittenOnlyContent`, `SPEECH_CHARS_PER_SECOND`). Strips chat formatting and rewrites numbers, dates, times, money, percentages, ordinals, abbreviations and units to words in French and English. Host-specific labels to drop are passed with `stripLabels`; no length limit or environment variable is read.

## 0.1.0

### Minor Changes

- 1bd0a31: Add `@agentproto/voice-openai`, the OpenAI voice provider: Whisper file-based STT, HTTP TTS, and a GA Realtime WebSocket session (audio in/out, barge-in interruption, function-calling, usage metering). The provider registers under `openai` with a `whisper` STT value alias, ships recorded wire fixtures that the test suite secret-scans, and is declared in the `voice` registry's provider catalog.

  Also fix the voice cascade pipeline's `onTurnEnd` precedence: it no longer fires after `close()`, even when the turn ended voluntarily.

  `@agentproto/voice` becomes publishable (drops `"private": true`), so this release is its first publish (0.0.0 to 0.1.0).

- 5b792bc: Voice kit: new voice settings in `@agentproto/voice` defaults. Turn-level TTS mode (`ttsMode`, default `http-sentence`, `VOICE_TTS_MODE` spellings accepted via `ttsModeFromEnv`) and per-sentence transport (`ttsTransport`, streaming by default, `http` opt-out via `ttsTransportFromEnv`). Session mic-idle close (`idleMicMs`, default 60 s, 0 disables, `hooks.onMicIdle` notified). Three-guard STT dedup (`sttDedup`, on by default: duplicate transcripts within 5 s, assistant echo within 10 s at 60 % token overlap; `false` disables). PCM16 even-chunk alignment guarantee (`Pcm16ChunkAligner`, applied to every emitted audio frame). Data-only defaults for a future WebRTC/Opus transport and the per-vendor billing model ids. All existing tests stay green; defaults change, no existing value changes meaning.

### Patch Changes

- fdb4d55: Add `@agentproto/voice-gemini`, a Gemini Live (BidiGenerateContent) realtime provider for `@agentproto/voice`: one WebSocket per session, a single setup frame (bidi model, AUDIO responses, voice, both transcriptions, JSON-Schema tool declarations), base64 PCM16 input with `activityEnd` commits, tool-call round trips, interrupted-turn handling and usage mapping. `refreshTools()` reconnects with a fresh setup because the Live wire freezes tools at setup.

  Update the `gemini` provider defaults comment in `@agentproto/voice` to record that the model catalog's `google/gemini-live` entry now carries the same bidi Live model id.

- 81b8e59: Reopen the realtime transcription stream when it drops after a turn, instead of staying on file transcription (about 0.3 to 0.6 s slower per turn) for the rest of the call. A failed reopen is retried with a backoff and gives up after three attempts, falling back to file transcription as before.
- 23a5c2c: The TTS usage entry now carries the vendor model that ran. `TtsProvider` gets an optional `model`, the cascade passes it to the usage meter (which already accepted one but was never given it), and the ElevenLabs and OpenAI providers report theirs. Without it a host could only guess which model to price the characters against.
- Updated dependencies [765660d]
- Updated dependencies [1741e68]
- Updated dependencies [89258dd]
  - @agentproto/provider-kit@0.7.0
