---
"@agentproto/runtime": patch
---

Skip sandbox ledger rows whose provider slug cannot be resolved during an automatic sandbox gc pass instead of counting them as reap failures. An unresolvable provider is logged as nothing and the row is left untouched; a provider that throws while resolving remains a counted failure.
