---
"@agentproto/voice": minor
"@agentproto/voice-openai": minor
---

OpenAI Live API and an HTTP voice transport.

`@agentproto/voice-openai`: new `openai-live` realtime provider for `gpt-live-1.1` (`wss://api.openai.com/v1/live/sessions`): PCM16 audio both ways at 16 or 24 kHz, user and assistant transcripts, usage from the vendor's own seconds, `hooks.getSystemPrompt`, `say` and `injectContext`. Select it with `VOICE_PROVIDER=openai-live` (`makeOpenAILive`, `createOpenAILiveProvider`, `openaiLive`). The Live API has no turn-end event, no cancel event and no function calling in this contract: see the README for what is mapped and what is left out. The existing `openai-realtime` provider keeps its behavior, and gains `turnDetection` (`server_vad` threshold and silence, or `semantic_vad` eagerness) and `inputTranscription` (model, language) in `OpenAIRealtimeConfig`, also overridable per start call through `provider`; the defaults are unchanged. Its session now has `injectContext`.

`@agentproto/voice`: `VoiceSession.injectContext?(text, role?)` adds a conversation item without asking for a reply (passed through by the realtime engine; the fake realtime provider records it). New HTTP transport for hosts whose proxy does not relay WebSocket, same wire protocol as the WebSocket one: `createHttpWireSocket` (a `WireSocket` for `attachVoiceSocket`: server-sent-event downstream with `Last-Event-ID` resume, sequenced `POST` batches upstream) in `@agentproto/voice/transport`, and `createHttpClientSocket` (a `ClientSocket` for `createVoiceClient`) in `@agentproto/voice/client`. Defaults: `providers.openai.liveModel`, `liveVoice`, `liveSampleRate`. The registry prefers the provider whose slug matches when a package exports several, and lists `openai-live` in the catalog.
