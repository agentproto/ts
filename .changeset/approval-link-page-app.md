---
"@agentproto/runtime": patch
---

An approval link token is only valid for the approval page app. The app is the one `approvals.uiBaseUrl` names, read at each use, or the built-in conversation app when it names none; a former id of that app counts as the same app. `app_link_mint` refuses an `approvalId` claim for any other app.
