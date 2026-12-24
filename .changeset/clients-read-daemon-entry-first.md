---
"@agentproto/cli": patch
"@agentproto/relay": patch
"@agentproto/adapter-mastra-agent": patch
---

The clients that need the daemon's bearer token now look first at the daemon's own entry in its home (`$AGENTPROTO_HOME/daemons/<port>.json`, else `~/.agentproto/daemons/<port>.json`) and use a workspace `runtime.json` only as a fallback. A `runtime.json` that carries no token no longer gives an endpoint without one when the entry for that port has a token.

A token is only used for the daemon it belongs to: the entry must name the port being dialled, its pid must be alive, and the address must be local (loopback, the bind the entry records, or, for a daemon that listens on every interface, an address or the name of this machine). The workspace fallback checks the address before it asks the server anything. With `AGENTPROTO_DAEMON_URL` and no token, the token of the entry for that port is used for a local address, and none for any other. The relay, the mastra agent adapter and the repository's daemon scripts follow `$AGENTPROTO_HOME` instead of assuming `~/.agentproto`. The 401 help messages point at the daemon's entry. The daemon itself is unchanged.
