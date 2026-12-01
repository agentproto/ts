---
"@agentproto/catalog-sync": patch
---

Add an optional `sanitize` hook to `CatalogSource`, applied to the parsed response before a snapshot is written and again when a snapshot is read. The ElevenLabs source uses it to keep only `premade` voices, so account-specific cloned and library voices never land in the committed snapshot.
