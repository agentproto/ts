---
"@agentproto/voice": patch
---

Split the cascade call pipeline into processors (utterance buffer, streaming STT state, barge-in detector, utterance transcript) with no change of behavior; the existing pipeline and defaults-conformance suites are the proof.
