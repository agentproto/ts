---
"@agentproto/runtime": patch
---

Do not rewrite a workspace registry file whose rows did not change, and reuse the serialized cold rows of a rewritten one; file bytes and format are unchanged.
