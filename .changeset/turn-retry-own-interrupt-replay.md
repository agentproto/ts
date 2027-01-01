---
"@agentproto/runtime": patch
---

Turn retry no longer cancels itself, replays the instruction it was asked to run, and stops silently.

- An interruption the retry performed itself (the cut before a continuation, a rotate or a migration) is labelled on the turn-end (`interruptedBy: "turn-retry"`), so it no longer reads as an operator's Stop: the retry proceeds instead of skipping with "turn was interrupted". An interruption from anyone else still stops it. The controller also stops mistaking its own cut for "the stalled turn recovered".
- A turn that produced nothing (`no-output-stall`) now re-sends the instruction the caller wrote — kept on the row as `lastPrompt` — instead of a generic "continue" that no work was ever started for, and so does a box migration (a fresh box is a new conversation, never a continuation of one). The replay reuses the prompt's own identity (`dedupeKey`), so a second stall in the same episode continues instead of delivering the same instruction twice. Prompts the retry sends itself never replace `lastPrompt`.
- When the retries are over and the instruction was never answered, the session that sent it is told: a typed `notice` into its inbox naming the failure class, the instruction and the fact that nothing will re-run it, instead of the delivery's earlier `delivered` and then silence. Delivery is best-effort and never throws — a sender with no parent session, a parent no longer live, or a refused inbox leaves the transcript notice as the record.
