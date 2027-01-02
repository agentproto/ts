---
"@agentproto/runtime": patch
---

Ignore an unknown `parentSessionId` hint when the spawn comes from an attested caller session, keep the attested caller as the parent, and return a warning naming the ignored field. A known session id, a `cc:` reference, a remote parent, and operator or CLI calls with no attested caller keep their current behaviour.
