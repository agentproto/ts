---
"@agentproto/mcp-app-host": patch
---

Harden the restricted-mode transport: it is revoked once a navigation of the view's frame is seen, the restricted sandbox no longer grants popups, and the host refuses every view request (`tools/call`, `ui/message`, …) until the handshake is complete.
