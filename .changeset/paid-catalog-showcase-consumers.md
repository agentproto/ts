---
"@agentproto/apps": patch
"@agentproto/cli": patch
---

The App Store panel and the CLI no longer offer to install a catalog showcase (a listing with no package, `installable: false`). The panel draws links to buy it and to the publisher's catalog instead of an Install button, and only for https addresses without credentials. `agentproto app catalog` lists showcases apart, and `agentproto app install` answers one with its addresses.
