---
"@agentproto/runtime": minor
"@agentproto/voice": minor
"@agentproto/voice-groq": minor
"@agentproto/voice-openai": minor
"@agentproto/voice-assemblyai": patch
"@agentproto/voice-elevenlabs": patch
"@agentproto/voice-mistral": patch
---

Add file-path transcription support to `voice_transcribe`: keep the existing extract mode unchanged, accept an authorized local file path, resolve symlinks and check path permissions before reading, and stream the file to a provider that supports file-path input (Groq/OpenAI wired) without loading the whole file into memory. File jobs are tracked (state, progress, result, cancel, resume id), persisted for restart safety, and report provider/model/processed duration/cost with an explicit measured, estimated, or unknown cost status. A daemon restart marks interrupted jobs as unknown without resending.
