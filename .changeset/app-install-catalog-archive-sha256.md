---
"@agentproto/runtime": patch
---

`app_install` accepts a catalog entry's `source.archiveSha256` (and any other catalog source descriptor) forwarded as is, instead of refusing it as an extra source field. Catalog source descriptors are now derived from the catalog source schema so new fields do not break store installs.
