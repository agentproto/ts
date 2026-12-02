---
"@agentproto/mcp-app-host": patch
---

A view that declares `bluetooth`, `hid`, `gamepad` or `fullscreen` (an empty object under that name in `_meta.ui.permissions`) now gets the feature delegated on its iframe's `allow` attribute. Before, only the four spec keys were delegated, so a view in a sandboxed `srcdoc` iframe got "Access to the feature "bluetooth" is disallowed by permissions policy" from Web Bluetooth and "fullscreen is not allowed in this document" from the Fullscreen API. Nothing is delegated to a view that does not declare it.
