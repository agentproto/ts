---
"@agentproto/runtime": minor
"@agentproto/cli": patch
"@agentproto/skill-pack-agentpush": patch
---

The per-boot token is kept in the daemon's own home only: its registry entry (`daemons/<port>.json`) and the home's own `runtime.json`. The `runtime.json` of any other workspace is written without it, and an old one that carries it is rewritten at boot. The registry entry is written first, atomically, in a `0700` directory with `0600` files (existing ones are tightened by the boot sweep). If it cannot be written the daemon still starts, logs the error, and reports `status: "degraded"` with a `daemonRegistry` field in `/health` and `daemon_health`; the workspace file never gets the token to make up for it. At shutdown a daemon removes its registry entry and `runtime.json` only if it published them, so stopping an older daemon after a newer one took over the same port leaves the newer one's files. The 401 messages now point to the registry entry instead of `runtime.json`. The boot sweep also removes unreadable entries and leftover temporary files once no writer can still be finishing them. The recipes and docs that read the token from the workspace file read the registry entry first and fall back to the workspace file of an older daemon.
