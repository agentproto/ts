---
"@agentproto/runtime": minor
"@agentproto/cli": minor
---

`agentproto usage import` backfills the local usage journal from the durable `usage_snapshot` records already written in every session transcript. Each snapshot keeps its own `ts` and `transcriptSeq`, lands in the journal day file of the import instant, and receives the stable `eventId` (`journalId:sessionId:transcriptSeq`) the live writer would have minted, so the import is replayable: a second run skips every record already present and appends nothing twice. Descriptor sidecars supply the attribution the live writer copies (parent, depth, account, harness, workspace), no transcript or existing journal line is rewritten, and the command works without a running daemon and reports counts as text or `--json`. The runtime exports `importUsageJournal` and `appendUsageJournal` accepts an optional `writtenAt` day for backfills.
