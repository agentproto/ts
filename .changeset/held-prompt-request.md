---
"@agentproto/runtime": minor
---

A held harness permission prompt that a rule `ask`s about now opens a request on the approvals engine, linked to the prompt: the call's content frozen by its digest, secrets masked in the preview, target `harness:<harness>/<tool>`.

The prompt and the request are two doors to one answer. Whichever is answered first wins and the other closes without effect (`answered_elsewhere`, or `delegated` when an orchestrator answered through `permissions_respond`). An approved request is sent to the harness as the plain "allow once" option only (never an "always" option, never an option whose meaning is unclear), and the approval is used up only once the harness really received it. The record now says what became of the answer: `applied` is `transmitted` or `not_applied`, with `appliedReason` (`session_gone`, `expired`, `already_resolved`, `no_allow_option`, `restart`), and a `not_applied` approval can never be consumed (`ApprovalsEngine.recordApplied`). The request is withdrawn when the session ends, and a daemon that restarts closes the requests it left instead of answering them later. A prompt with no rules block, a question, a `deny` or an `allow` behave as before.

One reader now tells what an offered option says (`readOption`); an option of unclear meaning is never an agreement. The unused `SessionsRegistry.requestToolPermission` seam and its `ToolPermissionRequest` / `ToolPermissionOutcome` types are removed.
