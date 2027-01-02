---
"@agentproto/runtime": minor
"@agentproto/voice": minor
"@agentproto/voice-local": patch
---

Add `voice_speak` to the daemon: an agent or a UI hands over a text, the host synthesizes it with a configured voice provider and gets back a playable audio file plus the usage data. The provider is resolved from the call, then from the owner's voice preferences (`synthesis`), then from a fixed order that keeps the cloud providers first and the on-device voice last as the no-key fallback; a provider that is not ready is answered with the exact command or variable that configures it, and nothing is synthesized. The text ceiling is explicit (4000 characters per call), the destination must sit inside the caller's own roots and is refused before any provider call, protected host paths are refused before writing, and the tool never retries a failed synthesis. Raw `audio/pcm` is wrapped in a WAVE container so every result is a file a player opens. Cost reports `measured`, `estimated` or `unknown`, never a zero for an unknown price: `TtsResult` gains an optional vendor-reported `costUsd`, which the local provider sets to a real zero. `toSpokenText` gains a `writtenForms` option so a host that cannot name the content language still strips markdown and links without reading digits with another language's rules.
