---
"@agentproto/mcp-app-host": minor
---

Harden the restricted-mode transport. `mountMcpApp` no longer falls back to restricted mode (opaque-origin `srcdoc`) on its own: without a sandbox origin it rejects with a clear error, and restricted mode needs `allowRestricted: true`, for views the embedder trusts. The restricted transport is revoked once a navigation of the view's frame is seen, the restricted sandbox no longer grants popups, and the host refuses every view request until the handshake is complete.
