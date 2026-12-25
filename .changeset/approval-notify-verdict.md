---
"@agentproto/runtime": minor
"@agentproto/apps": minor
---

Approval rules accept a `notify` verdict (AIP-7): the call goes through without a question and a notice is written for the person before it proceeds. When the notice cannot be written, the call is asked instead. `notify` ranks between `allow` and `ask`, is barred wherever `allow` is, opens no request and never counts as an approval. The approvals UI reads and drafts it. A harness that asks the daemon gets it as a question; a harness that decides alone, other than claude-code and opencode, does not apply it, as for `ask` and `deny`. Nothing changes without a `notify` rule.

Notices are written but nothing shows them yet: reading them in the inbox is not part of this change.
