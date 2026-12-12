---
"@agentproto/runtime": minor
---

Follow-ups: a test channel and a launcher that tells the truth. With `followups.testChannel.enabled`, an agent opens a TEST card (`followup_test_channel`), delivered as a message to its own session and never to Telegram or any REACH route, and answers it itself (yes, "later", "drop it") to prove the re-presentation, snooze, drop and act-on-yes mechanics without a human. A test card declares the `test` decision channel alone, which is never part of "every enabled channel" (new `explicitOnlyChannels` on the approvals engine), and can be answered only by the session that opened it: a real approval is refused. The act-on-yes delay of a test card is `followups.testChannel.actOnYesMs` (2 min by default). A launcher that refuses an identity (an MCP tool answering `isError`) now has its own reason recorded in the follow-up history, the follow-up is flagged `orphaned` and delivery is no longer retried five times for an identity that can never be woken.
