---
"@agentproto/runtime": patch
---

Judge and inbound-contact sessions, which are given no session token by design, are not in the class of sessions that could not be given one: a call that names one of them without a token is refused where the operator closed the act or set `enforce`. Default settings are unchanged.
