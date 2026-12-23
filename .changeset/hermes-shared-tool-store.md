---
"@agentproto/adapter-hermes": patch
---

Hermes 1.x sessions no longer finish "an interrupted source update" at every start. Each private session home reached the installed tools through its own link, and Hermes fingerprints its shared install with that path, so every new session (and then the operator's own `hermes`) found the install outdated and ran the end of an update, over the network, before answering. The session now gets `HERMES_RUNTIME_DIR` pointing at the operator's real tool store.
