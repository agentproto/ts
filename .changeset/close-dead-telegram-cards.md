---
"@agentproto/reach-telegram": minor
"@agentproto/runtime": patch
---

Close a Telegram card as soon as its request has no effect any more. A permission card used to be closed only on its `session:permission-resolved` event: a request answered elsewhere, cancelled with its session, or gone while the daemon was down left the message with its Allow / Reject buttons for ever. The open permission cards are now written beside the daemon's state and reconciled against the pending-permissions inbox at `start()` and on a 30 s sweep, and a card whose message was deleted in the chat is dropped instead of retried. Approval cards gain the same sweep, so one whose expiry event never reached the bridge is closed too. A tap on a card that is no longer answerable answers `No longer pending: nothing was launched.` and decides nothing.
