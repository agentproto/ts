---
"@agentproto/app": patch
"@agentproto/runtime": patch
"@agentproto/cli": patch
"@agentproto/apps": patch
---

Tighten app install by showing a clear trust notice and source details before an app is installed. The CLI, the app install approval card, and the store panel all show the same notice and the install source (publisher marked as declared, not verified, plus the package, file, or git address) before the install goes ahead. Updates that add new UI tools or access to other apps also report what is new.
