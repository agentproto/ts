---
"@agentproto/runtime": minor
---

`usage_rollup` can answer a window from the local usage journal alone, without opening a transcript per session — which is what a 30- or 90-day window used to cost (30 000 to 55 000 transcript opens; measured 68 s and 238 s for the first call). Three things had to be true first.

**The journal now records money exactly.** `costUsd`/`paidCostUsd` stay decimal strings, but in the fewest decimals that read back as the same `number` instead of a fixed twelve, which silently dropped the last digits of a double (`0.1213908` where the transcript holds `0.12139080000000001`). Records are stamped `agentproto/usage/v2`; the older `v1` records are still read, and a session holding one is never served from the journal — its transcript stays the source, so an existing journal keeps working unchanged.

**The reader projects every counter the writer mirrors**, including the activity and context ones (`turns`, `toolCalls`, `durationMs`, `contextSize`, `contextUsed`) it used to drop, so a journal-served session is not thinner than a transcript-served one.

**A complete import is what unlocks it — and an incomplete one locks it back.** A journal can be missing a session's earlier snapshots and no record says so, so a clean `importUsageJournal` pass (no failed append, no unreadable transcript, no snapshot it could not represent) now stamps `usage/.complete-through`, and only then may a rollup be served from the journal. The marker is retracted by a failed append and by a pass that could not journal everything: the failure counter is per process, so a marker surviving a lost line and a daemon restart would serve a total quietly missing a snapshot. A session is still read from its transcript when its records are v1, when the journal's history starts at or after the window, or when the journal reports a failed write.

Proven on a real 63 000-session store at 1, 7, 30 and 90 days: the rollup is byte-identical to the transcript-only one (`total`, `byProfile`, `byModel`, `byHarness`, `byType`, `sessionsConsidered`, and zero per-session differences), with transcript opens falling from 555 → 6, 6 677 → 260, 31 187 → 392 and 55 432 → 497, and the first call from 68 s → 15 s and 238 s → 17 s at the two widest windows. Sessions are also emitted in a stable order now, so a float sum cannot differ from one poll to the next depending on which source served which session. Stores whose journal has not been backfilled read exactly as before.
