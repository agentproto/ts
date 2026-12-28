---
"@agentproto/runtime": minor
---

Add created and app-bundled tools to the read-only capability catalogue (`blocks.tools`): each tool is read on its own (a malformed manifest or missing driver becomes an entry error), its paired driver is reduced to kind, executable support, implemented tool ids and secret names only, and reads never write (no bin/argv/baseUrl/metadata leak).
