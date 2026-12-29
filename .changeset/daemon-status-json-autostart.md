---
"@agentproto/cli": minor
---

`agentproto daemon status --json` prints one JSON document (state, version, pid, port, service, autostart, interface address). `agentproto daemon autostart on|off` changes the logon setting on macOS, Linux and Windows without starting or stopping the daemon. `daemon stop` leaves a "stopped on purpose" marker that `mcp-bridge --ensure-daemon` respects; `start`, `restart`, `install` and a booting daemon clear it. `serve` and `install` write `~/.agentproto/cli.json` with the Node and CLI paths.
