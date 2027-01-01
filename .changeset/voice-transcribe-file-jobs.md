---
"@agentproto/runtime": minor
---

Add local file transcription jobs to `voice_transcribe`: keep the existing extract mode unchanged, accept an authorized local file path, resolve symlinks and check path permissions before reading, run the transcription as a tracked job (state, progress, result, cancel, resume id), and report provider/model/processed duration/cost with an explicit measured, estimated, or unknown cost status (never zero unless the cost is actually zero).
