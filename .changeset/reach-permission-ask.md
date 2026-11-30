---
"@agentproto/runtime": minor
"@agentproto/reach-telegram": minor
---

A parked tool permission is now a REACH `ask` (`ref` = the permission id, options = the driver's, preview built by the host: tool, session, input). With a `reach.routes.owner` route on, the router sends it down the same route and the same Telegram adapter as an approval, and a tap is applied to the permission judge through `applyReachAnswer`; a surface the host did not declare for permissions (`ReachAnswerJudges.permissions.channels`, now required) decides nothing. Fail closed is unchanged: no ask, no answer, or an unknown option leaves the permission parked until its own timeout, and no AIP-7 signature is involved. `createPermissionTelegramBridge` gains `announce(permissionId, content?)`, `announceOnRequested` and an `answer` hook; without a route the bridge announces on its own as before.
