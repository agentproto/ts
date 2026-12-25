---
"@agentproto/clerk": minor
"@agentproto/runtime": minor
---

Add a board arm to the clerk hook. `run.board` makes the pass extract the tasks, promises and blockers an agent stated in its last turns and write them as rows on the session's board, through a ledger the host injects (`BoardClerkLedger`; the package imports nothing from the runtime, and the daemon hands it the task ledger). The arm is off unless a level names it, so an existing installation does not change. A replayed pass writes nothing twice (board diff plus a stable idempotency key per row), and a ledger that throws or refuses is reported in the pass result without breaking the pass.
