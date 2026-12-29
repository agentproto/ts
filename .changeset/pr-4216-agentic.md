---
"@agentproto/runtime": patch
---

The `app_call` caller-gateway test now polls until `answer.json` parses instead of assuming it is whole the moment it exists, so a partial write no longer makes it flaky.
