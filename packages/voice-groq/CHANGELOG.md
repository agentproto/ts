# @agentproto/voice-groq

## 0.2.0

### Minor Changes

- 79a81b3: Add file-path transcription support to `voice_transcribe`: keep the existing extract mode unchanged, accept an authorized local file path, resolve symlinks and check path permissions before reading, and stream the file to providers that support file-path input (Groq, OpenAI, AssemblyAI, ElevenLabs and Mistral wired) without loading the whole file into memory. Provider-declared max file sizes are enforced before upload with a clear error that names configured providers that can accept the file. File jobs are tracked (state, progress, result, cancel, resume id, retry once a job failed or was cancelled), persisted for restart safety, and report provider/model/processed duration/cost with an explicit measured, estimated, or unknown cost status.

### Patch Changes

- Updated dependencies [8f1f1ec]
- Updated dependencies [15c3bd6]
- Updated dependencies [7d5eddd]
- Updated dependencies [4ad456e]
- Updated dependencies [37c791d]
- Updated dependencies [79a81b3]
  - @agentproto/voice@1.0.0

## 0.1.4

### Patch Changes

- @agentproto/voice@0.5.2

## 0.1.3

### Patch Changes

- @agentproto/voice@0.5.1

## 0.1.2

### Patch Changes

- 0223ee2: First release through npm trusted publishing (OIDC): published by the Release workflow without a stored npm token, with provenance. No code change.
- Updated dependencies [0223ee2]
- Updated dependencies [9161c34]
- Updated dependencies [a65ca67]
- Updated dependencies [d0eae9b]
- Updated dependencies [1f69a99]
  - @agentproto/voice@0.5.0

## 0.1.1

### Patch Changes

- d4fc593: Weekly dependency refresh (minor-patch).
- Updated dependencies [d4fc593]
- Updated dependencies [ec72854]
- Updated dependencies [d5f83d2]
  - @agentproto/voice@0.4.0

## 0.1.0

### Minor Changes

- 87f3a20: add Groq voice provider (Whisper file transcription, OpenAI-compatible endpoint) and register it in the voice catalog with its default model

### Patch Changes

- Updated dependencies [204413d]
- Updated dependencies [87f3a20]
- Updated dependencies [6e462b7]
- Updated dependencies [2dfa454]
  - @agentproto/voice@0.3.0
