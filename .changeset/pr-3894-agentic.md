---

---

Adds `readInbox`, `readInboxEntry`, `approvalsOfInbox` and `inboxUnavailable` to read `GET /approvals/inbox` into `InboxPage`: each entry keeps its answer route, reason, state, `decidedBy` and (for an approval) the `ApprovalItem`, a held prompt is read for `harness-permission` and `question` only, and a listed entry whose content cannot be read stays in `items` flagged `unreadableContent`, never shown as empty.
