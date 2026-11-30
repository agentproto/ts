---
"@agentproto/billing": minor
---

Asset refs follow AIP-74 rule 22 as amended by agentproto#216: one normalisation (the `aip://49/` prefix in lower case only, ASCII-only upper case, a full match of `^[A-Z0-9][A-Z0-9_]{1,79}$`), any other ref is rejected by the parser. New `canonicalAssetRef` and an ASCII-only `normalizeCurrency`; `hasFiatForm` tests the normalised ASCII ref (`uſd` is not fiat, `3M` is not). `manifestProblems` rejects a limit key or a declared asset that is not a ref, refuses two keys of one asset in two spellings, and the zod `assetRef` / `partitionId` follow the schema. The rule 21 message now reads "an asset of standard X has the fiat form".
