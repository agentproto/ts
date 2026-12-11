---
"@agentproto/runtime": minor
---

Action gate (observe mode): one decision function (`action-gate.ts`) called at the native, imported and app tool call sites, backed by an action registry where a tool declares its action and effect class (`none`, `effect`, `always-ask`). In the default `observe` mode nothing changes for the call; an effectful call with no declared action is journaled as `would_deny` in `~/.agentproto/action-decisions.jsonl` and readable at `GET /action-decisions?windowMs=`. `AGENTPROTO_ACTION_GATE=enforce` makes the same decision blocking. No mandate and no ceiling yet.

The gate's default registry lists the read-only native tools explicitly; an undeclared tool annotated `readOnlyHint: true` (native or imported) is classified as no effect; each journal entry carries a `classification` (`unclassified` when the effect is unknown); the JSONL journal rotates at 10 MB to a single `.1` generation and the report reads both files.
