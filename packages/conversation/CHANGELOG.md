# @agentproto/conversation

## 0.1.0

### Minor Changes

- d79f008: New package `@agentproto/conversation`: ordered speech between agents on one journal. `rounds` (simultaneous rounds) moves here from `@agentproto/jury`, and `turns` is new: participants speak one after the other on a shared thread (alternate, a fixed list, or a floor with an injected rule), with stop rules (end marker, turn ceiling, spend ceiling, turn and total timeouts), per-participant cost, dropped participants with their class, a stop reason, and resume from the journal. The participant and the journal are injected ports; the package does no I/O. `@agentproto/jury` now depends on it and re-exports `runRounds`, the journal types, `createMemoryJournal`, `EXPOSURES` and `DROP_CLASSES` under the same names, so nothing changes for its users.
- c8e8ad6: Step by step, the caller can now ask a participant to rewrite its proposed reply: `conversation_turn { action: "revise", proposalId, instruction }` asks the same participant, in the same session, to redo it following the instruction. The original is journalled `retracted` (`revised`) and a new proposal is left to accept; if the rewrite fails the original stays pending. Revisions per turn are bounded (`maxRevisions` on `conversation_open`, default 3; `revision-limit` / `revision-failed` error codes).

### Patch Changes

- 7b40d59: The daemon hosts conversations between agents. The juror host is generalised into a seat host (`createSeatHost`): a juror is now one case of a seat, and every seat starts read-only, with no daemon tool, no skill, the workspace rules not injected, and a temporary directory that holds only its own package; a Claude seat routed through OpenRouter is refused. New tools `conversation_open`, `conversation_turn` and `conversation_close` (step by step: the caller can replace or withdraw a reply before it enters the thread, and take over a participant) and `conversation_run`, `conversation_status` and `conversation_cancel` (in one go), on the same file journal as the jury, with resume after a daemon restart. `@agentproto/conversation` gains a neutral example and a contract clarification (the `moderator` floor rule, the `floor` argument of `conversation_run`), and a participant id is now 1 to 64 characters of letters, digits, `_`, `.` and `-` (no separator, no dot-only name), because a host derives a directory from it.
