---
"@agentproto/egress": patch
---

`proxyEgressRequest` accepts a `locations` lookup: a placeholder found in a header the secret did not declare, or more than once in the request, is refused (`location_not_allowed` / `too_many_occurrences`) before any value is resolved. Secrets that declare no locations keep the legacy behavior.
