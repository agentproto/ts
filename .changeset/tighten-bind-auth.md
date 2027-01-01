---
"@agentproto/cli": patch
"@agentproto/runtime": patch
"@agentproto/sandbox": patch
"@agentproto/sandbox-box": patch
"@agentproto/sandbox-daytona": patch
"@agentproto/adapter-browser": patch
"@agentproto/adapter-browser-chrome": patch
"@agentproto/pairing": patch
"@agentproto/pairing-host": patch
"@agentproto/relay": patch
"@agentproto/rendezvous": patch
"@agentproto/sdk": patch
"@agentproto/voice-assemblyai": patch
"@agentproto/voice-elevenlabs": patch
"@agentproto/voice-gemini": patch
"@agentproto/voice-openai": patch
"@agentproto/voice-qwen": patch
---

Require an auth token when starting the daemon on a non-loopback bind address, and raise the minimum `ws` dependency to `^8.23.4`. Box and Daytona sandboxes created by an earlier version have no daemon token, so reconnecting to them is now refused: recreate them (nothing is deleted automatically).
