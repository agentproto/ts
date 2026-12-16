---
"@agentproto/cli": patch
"@agentproto/runtime": patch
---

`agentproto setup` shows each app's own card in the install picker: the listing's tagline (or the description's first sentence), what it costs from `license`, and what it needs from the machine from `requires` (browser, filesystem, named secrets). `app_catalog` rows carry the listing's `tagline` so the picker and the storefront read the same one-liner.
