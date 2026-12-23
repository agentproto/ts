---
"@agentproto/runtime": patch
"@agentproto/cli": patch
---

The PR provenance footer no longer writes the machine's hostname. The host label is `local` by default and can be set with the `AGENTPROTO_PR_FOOTER_HOST` environment variable.
