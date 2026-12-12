---
"@agentproto/mcp-app-host": patch
---

Harden the restricted-mode transport: it is revoked as soon as the view's frame navigates, the restricted sandbox no longer grants popups, and the host refuses every view request (`tools/call`, `ui/message`, …) until the `ui/initialize` handshake is complete.
