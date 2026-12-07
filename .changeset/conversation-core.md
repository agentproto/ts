---
"@agentproto/conversation": minor
"@agentproto/jury": minor
---

New package `@agentproto/conversation`: ordered speech between agents on one journal. `rounds` (simultaneous rounds) moves here from `@agentproto/jury`, and `turns` is new: participants speak one after the other on a shared thread (alternate, a fixed list, or a floor with an injected rule), with stop rules (end marker, turn ceiling, spend ceiling, turn and total timeouts), per-participant cost, dropped participants with their class, a stop reason, and resume from the journal. The participant and the journal are injected ports; the package does no I/O. `@agentproto/jury` now depends on it and re-exports `runRounds`, the journal types, `createMemoryJournal`, `EXPOSURES` and `DROP_CLASSES` under the same names, so nothing changes for its users.
