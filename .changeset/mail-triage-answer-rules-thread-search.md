---
"@agentproto/apps": minor
---

The Mail Triage screen gains four pages: "To answer" (the mails from real people the latest pass left in the mailbox, with the reason and age), "Rules" (a read-only view of exactly what `mailtriage.rules.get` returns), a conversation reader that links to the mailbox only when the connector gives a web address, and a mailbox search. A waiting entry recorded by `mailtriage.run.record` may now carry `received_at` (the date the mail arrived) and `thread_id` (its conversation); a row without `thread_id` has no link to a thread.
