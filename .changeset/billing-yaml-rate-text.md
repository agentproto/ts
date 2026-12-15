---
"@agentproto/billing": patch
---

`anchor.creditsPerUnit` and every `fx.<currency>` literal are read from the YAML scalar source text, never as JavaScript floats, so a rate with more than ~17 significant digits stays exact end to end (AIP-74 E4). The parser keeps the raw scalar text and carries it through `deriveManifest` / `ratesDigest`; the zod schema and `BILLING.schema.json` now describe these as decimal text.
