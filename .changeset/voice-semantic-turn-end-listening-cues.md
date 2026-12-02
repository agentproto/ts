---
"@agentproto/voice": minor
---

Add the measured turn-taking and listening bricks to the kit: `createSemanticTurnEnd` and `describeUtterance` (a turn end decided on what was said, with French and English language tables and `resolveSemanticTurnEnd` for spec validation), `createReplyHold` (keep the model's reply back until the semantic verdict commits), and the listening-cue family — `normalizeListeningCues`, `decideListeningCue`, `createListeningController`, `createNativeMurmurFilter`, `applyGain`/`trimSilence`, plus the shared `createCueLimiter` cadence limiter. All additive: the existing `createLogicalTurnEnd` API is unchanged, and nothing in the transport or the provider contracts changes. Configuration errors are raised as `VoiceConfigError`.
