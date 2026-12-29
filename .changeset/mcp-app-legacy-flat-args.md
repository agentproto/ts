---
"@agentproto/cli": patch
---

`agentproto mcp-app <appId>` on an app without `exposes.tools` (the legacy `ui.tools` branch) now forwards flat top-level tool arguments instead of silently collapsing them to `{}`; the historical `{ args: {...} }` wrapper still works. The tool input schema accepts both forms.
