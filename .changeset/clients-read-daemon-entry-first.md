---
"@agentproto/cli": patch
"@agentproto/relay": minor
"@agentproto/adapter-mastra-agent": minor
---

The clients that need the daemon's bearer token now look first at the daemon's own entry in its home (`$AGENTPROTO_HOME/daemons/<port>.json`, else `~/.agentproto/daemons/<port>.json`) and use a workspace `runtime.json` only as a fallback. A `runtime.json` that carries no token no longer gives an endpoint without one when the entry for that port has a token.

A token is only used for the daemon it belongs to: the entry must name the port being dialled, its pid must be alive, and the address must be one the daemon can be reached at: loopback for a daemon bound to loopback, the bind itself for a daemon bound to one address, and, for a daemon that listens on every interface, loopback, the wildcard address it was discovered at, an address of this machine or its name. The workspace fallback checks the address before it asks the server anything. With `AGENTPROTO_DAEMON_URL` and no token, the token of the entry for that port is used for a local address, and none for any other. The relay, the VS Code extension, the mastra agent adapter, the CLI (for the home `runtime.json` too) and the repository's daemon scripts follow `$AGENTPROTO_HOME` instead of assuming `~/.agentproto`. With `AGENTPROTO_DAEMON_URL` set to a remote address, no workspace file is read for a token. The action and the conformance runner only take a token from an entry written by the daemon process they started. The 401 help messages point at the daemon's entry. The daemon itself is unchanged.
