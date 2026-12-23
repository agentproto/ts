---
"@agentproto/app": minor
"@agentproto/runtime": minor
---

An app can declare, in an optional `approvals:` block of APP.md, the category of its own approval requests (by kind or by target) and which of them are a control; the daemon checks the block at install and the approvals engine reads it. An approval raised by an app tool or an imported tool now carries a readable card (title, type, why, labelled arguments, effect, requester, control) written into the preview convention, shaped by the tool's `agentproto.approvalCard` metadata, so every card and page shows the same text and no raw JSON. One masked-preview function replaces the two copies.
