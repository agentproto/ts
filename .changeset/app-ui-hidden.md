---
"@agentproto/app": minor
"@agentproto/runtime": minor
---

An app can set `ui.hidden: true` in its APP.md to stay out of the panel launcher without being uninstalled. A hidden app keeps its tools, routines and data and remains in the installed-apps list; absent, nothing changes. The field is validated by `defineApp`, written by `emit`, read by `loadAppHandle`, kept at install and resync, and skipped by the installed-panel list. A short reference page also documents how a screen reads an `access: read` tool another app exposes.
