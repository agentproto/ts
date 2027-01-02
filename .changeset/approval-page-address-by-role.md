---
"@agentproto/runtime": patch
---

Find the approval page's phone address by app role instead of a hand-written setting.

`approvalPageAddress` takes the app that plays the approval-page role and the host wiring every app link already uses, and
either returns the address a phone opens or names why there is none. An app served on its own origin (the approvals panel)
is refused instead of linked: the edge keeps it on this machine, so a card built from such an address would offer a button
to nothing.

Nothing calls it yet: the page it names does not decide yet, so no card gains a button from this change.
