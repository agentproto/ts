---
"@agentproto/voice": minor
---

`VoiceEmit.interrupt(info?)` now carries `{ heardText, unheardText }` from the cascade engine: the text the caller had heard when a barge-in or a manual interrupt cut the turn, estimated from the audio delivered and the host's playback view (absent without a playback view). New exported type `InterruptInfo`.
