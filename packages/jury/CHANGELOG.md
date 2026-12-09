# @agentproto/jury

## 0.1.0

### Minor Changes

- d79f008: New package `@agentproto/conversation`: ordered speech between agents on one journal. `rounds` (simultaneous rounds) moves here from `@agentproto/jury`, and `turns` is new: participants speak one after the other on a shared thread (alternate, a fixed list, or a floor with an injected rule), with stop rules (end marker, turn ceiling, spend ceiling, turn and total timeouts), per-participant cost, dropped participants with their class, a stop reason, and resume from the journal. The participant and the journal are injected ports; the package does no I/O. `@agentproto/jury` now depends on it and re-exports `runRounds`, the journal types, `createMemoryJournal`, `EXPOSURES` and `DROP_CLASSES` under the same names, so nothing changes for its users.
- 6b10f8a: New package: the jury primitive. Blind ballots, an anonymised reveal with a per-reader shuffled order, equal-length reasons and verified-quotation marks, a bounded simultaneous-rounds debate (`runRounds`, no notion of score), agreement with a tolerance (a tie or a mean is never an agreement), vote, chair and blind-only variants, per-round journal and resume. The juror is an injected port; the package does no I/O.

### Patch Changes

- fcc7e99: Jury host in the daemon: `jury_run`, `jury_status` and `jury_cancel` run a `@agentproto/jury` jury with each juror as a child session (executor role, read-only, no worktree) kept for the whole run, so the reveal and the debate are follow-up prompts in the same session. A named jury, the per-profile ceiling on simultaneous jurors (2 by default) and the batch spending ceiling come from `~/.agentproto/juries.json`; a Claude juror routed through OpenRouter and a private subject sent to a juror whose exposure is not allowed are refused before anything is sent. Runs keep a journal on disk, a daemon restart marks a running jury `interrupted`, and `jury_run` with `resume` continues from the last complete round. The review host's shared pieces (preset resolution, OpenRouter check, wallet cooldowns, transcript read) moved to a shared module the review keeps using. New CLI verb: `agentproto jury run|status|cancel`.
- Updated dependencies [d79f008]
- Updated dependencies [c8e8ad6]
- Updated dependencies [7b40d59]
  - @agentproto/conversation@0.1.0
