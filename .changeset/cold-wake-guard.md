---
"@agentproto/runtime": minor
---

New `coldWakeGuard` context-continuity setting (`{ mode: "off" | "auto", atPct, idleMinutes }`, default `off`). With `mode: "auto"`, a prompt that reaches an idle session at or above `atPct` of context that has been idle for more than `idleMinutes` (the provider prompt cache is cold) makes the daemon checkpoint the session and deliver the prompt to a fresh continuation instead of replaying the whole history. The rapid-continuation cap applies; when it refuses, the prompt stays on the session. A busy session is never continued by the guard.
