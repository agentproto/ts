---
"@agentproto/runtime": minor
---

Under an `ask` rule, one card instead of two. The app opens a request about a tool's target, a person says yes, and the call of that tool names the approval in a top-level `approvalId` argument. The daemon then holds that approval for the call and opens no second card.

The link needs a proved session, a driver that takes the call token, and a tool that declares `approvalId` as a top-level input. By declaring it, the tool commits to consume the approval with the content it runs, before acting. The request must come from the app with a verified source, with the same rule ids and responders as today.

The hold is written to disk and carried by the call token (`reservedApprovalId`). Only that call may consume the approval, on every route (`approval_reserved` otherwise), and a held approval is never handed back to another request. The hold is given back if the call stops before the tool is launched, including an input the tool's own schema refuses. In every other case nothing changes.
