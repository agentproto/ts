---
"@agentproto/runtime": patch
---

Test fixtures, a code comment and the `remote enable` example output no longer carry a real-looking phone number, bearer token, tunnel hostname or local volume path; they use obvious placeholders. The published-paths check now also rejects non-placeholder French mobile numbers and long `token=` values in URLs, and no longer treats the volume names `SSD` and `Code` as generic.
