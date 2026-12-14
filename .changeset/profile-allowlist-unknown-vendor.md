---
"@agentproto/runtime": patch
---

The auth-profile model allowlist admits an id the model catalog shelved under its literal `unknown` vendor. The catalog's read side writes an id it cannot vendor as `unknown/<id>`; `profileAllowsModelId` kept that shelf prefix as identity, so the profile's own bare allow-list entry never matched, the own-endpoint branch never applied and a spawn with a valid allow-listed model was refused with "does not allow model". The shelf prefix is now treated as an absence of vendor and stripped before identity resolution: the id is judged by its product form, on the profile's own endpoint only. Gateway routes stay as narrow as before.
