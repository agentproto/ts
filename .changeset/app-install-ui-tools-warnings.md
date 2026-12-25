---
"@agentproto/runtime": patch
---

`app_install` and `app_resync` now warn about a `ui.tools` entry that resolves to no tool: not a daemon tool, not one of the app's own tools, and not a tool of a connected import. The warning comes back in the result's `warnings` and is written to the daemon log; the install itself never fails on it. When an import has a tool of that name, the warning suggests the prefixed id (for example `did you mean imported:assets/asset_list?`), so an entry missing its `imported:<alias>/` prefix is caught at install instead of failing on every call from the app's page.

An entry that cannot be checked yet (an import not connected at install time, or an offline install with no daemon to ask) reads "could not verify" instead of unknown.
