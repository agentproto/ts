# @agentproto/voice-mistral

## 0.1.0

### Minor Changes

- 15c3bd6: Add `@agentproto/voice-mistral`: Voxtral 3.1 file transcription and speech generation, with the provider listed in the voice catalogue.

### Patch Changes

- 79a81b3: Add file-path transcription support to `voice_transcribe`: keep the existing extract mode unchanged, accept an authorized local file path, resolve symlinks and check path permissions before reading, and stream the file to providers that support file-path input (Groq, OpenAI, AssemblyAI, ElevenLabs and Mistral wired) without loading the whole file into memory. Provider-declared max file sizes are enforced before upload with a clear error that names configured providers that can accept the file. File jobs are tracked (state, progress, result, cancel, resume id, retry once a job failed or was cancelled), persisted for restart safety, and report provider/model/processed duration/cost with an explicit measured, estimated, or unknown cost status.
- Updated dependencies [8f1f1ec]
- Updated dependencies [15c3bd6]
- Updated dependencies [7d5eddd]
- Updated dependencies [4ad456e]
- Updated dependencies [37c791d]
- Updated dependencies [79a81b3]
  - @agentproto/voice@1.0.0
