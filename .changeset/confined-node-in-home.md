---
"@agentproto/harness": patch
---

An app's agent now starts on a machine whose Node is installed in the user's home, which is where the bootstrap installer puts it. The confinement of an app's agent closes the home, so `npx` and the agent's own package could not be read and the session ended before the protocol handshake. The launched Node binary, the `lib/node_modules` of its prefix, and `bin` and `lib/node_modules` of `~/.agentproto/npm` when the launch uses them, are now readable; nothing there is writable, and the rest of `~/.agentproto` stays closed.
