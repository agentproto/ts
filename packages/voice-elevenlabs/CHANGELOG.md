# @agentproto/voice-elevenlabs

## 0.2.6

### Patch Changes

- 9ef9da3: Require an auth token when starting the daemon on a non-loopback bind address, and raise the minimum `ws` dependency to `^8.23.4`. Box and Daytona sandboxes created by an earlier version have no daemon token, so reconnecting to them is now refused: recreate them (nothing is deleted automatically).
- 79a81b3: Add file-path transcription support to `voice_transcribe`: keep the existing extract mode unchanged, accept an authorized local file path, resolve symlinks and check path permissions before reading, and stream the file to providers that support file-path input (Groq, OpenAI, AssemblyAI, ElevenLabs and Mistral wired) without loading the whole file into memory. Provider-declared max file sizes are enforced before upload with a clear error that names configured providers that can accept the file. File jobs are tracked (state, progress, result, cancel, resume id, retry once a job failed or was cancelled), persisted for restart safety, and report provider/model/processed duration/cost with an explicit measured, estimated, or unknown cost status.
- Updated dependencies [8f1f1ec]
- Updated dependencies [15c3bd6]
- Updated dependencies [7d5eddd]
- Updated dependencies [4ad456e]
- Updated dependencies [37c791d]
- Updated dependencies [79a81b3]
  - @agentproto/voice@1.0.0

## 0.2.5

### Patch Changes

- @agentproto/voice@0.5.2

## 0.2.4

### Patch Changes

- @agentproto/voice@0.5.1

## 0.2.3

### Patch Changes

- 0223ee2: First release through npm trusted publishing (OIDC): published by the Release workflow without a stored npm token, with provenance. No code change.
- Updated dependencies [0223ee2]
- Updated dependencies [9161c34]
- Updated dependencies [a65ca67]
- Updated dependencies [d0eae9b]
- Updated dependencies [1f69a99]
  - @agentproto/voice@0.5.0

## 0.2.2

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

- 4a1f0b5: Add `@agentproto/voice-elevenlabs`, the ElevenLabs voice provider for `@agentproto/voice`: TTS (HTTP + WebSocket), Scribe file streaming STT and the S2S conversational agent over WebSocket, plus hallucination detection. The package ships its built `dist/` (`files: dist, README.md, LICENSE`), talks to ElevenLabs directly, and registers in the `voice` registry's provider catalog. First npm release: `0.0.0` → `0.1.0` (minor changeset; publish decision owner + second opinion, 2026-11-21).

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
