---
"@agentproto/runtime": minor
"@agentproto/voice": minor
"@agentproto/voice-groq": minor
"@agentproto/voice-openai": minor
"@agentproto/voice-assemblyai": patch
"@agentproto/voice-elevenlabs": patch
"@agentproto/voice-mistral": patch
---

Add file-path transcription support to `voice_transcribe`: keep the existing extract mode unchanged, accept an authorized local file path, resolve symlinks and check path permissions before reading, and stream the file to providers that support file-path input (Groq, OpenAI, AssemblyAI, ElevenLabs and Mistral wired) without loading the whole file into memory. Provider-declared max file sizes are enforced before upload with a clear error that names configured providers that can accept the file. File jobs are tracked (state, progress, result, cancel, resume id, retry once a job failed or was cancelled), persisted for restart safety, and report provider/model/processed duration/cost with an explicit measured, estimated, or unknown cost status.
