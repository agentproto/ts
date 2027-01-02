---
"@agentproto/runtime": patch
---

A gateway that keeps nothing (`persist: false`) no longer sends anything outside itself, and no longer waits on a question nobody can answer. Its approvals, its follow-up ledger and its reach state live in throwaway directories, so a Telegram card, a reminder or a transmission it sent outlived the process while the request behind it did not: the card could be neither answered nor closed, and the page behind its link was served by a daemon that never held the request. Such a gateway now starts neither the approval nor the permission card bridge, re-presents no follow-up and routes no reach tell, and refuses an unrecorded MCP start outright (`… this gateway keeps nothing, so a start cannot be approved here; nothing was run.`) instead of leaving a card pending. The rule is stated once, in `approvals/gateway-outbound.ts`, and every sender uses it.
