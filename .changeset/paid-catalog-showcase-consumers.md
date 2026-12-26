---
"@agentproto/apps": patch
"@agentproto/cli": patch
---

The App Store panel and the CLI no longer offer to install a catalog showcase (a listing with no package, `installable: false`). The panel draws links to buy it and to the publisher's catalog instead of an Install button, and only for https addresses without credentials. `agentproto app catalog` lists showcases apart, and `agentproto app install` answers one with its addresses. `agentproto app catalog --json` now includes the `{ sources }` block of the daemon (each source's `keys` and `latestCoveredUrl`) when a source announces any, and the store's "available" count no longer counts showcases. `agentproto catalog verify` checks the release date of a paid showcase as it does for a paid entry, and a showcase file received to publish is written as the schema read it with unknown members refused, while a showcase of the base is still carried as written.
