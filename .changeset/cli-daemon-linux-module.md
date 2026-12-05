---
"@agentproto/cli": patch
---

Internal refactor: move the Linux (systemd --user / pidfile fallback) branch of `agentproto daemon` into `commands/daemon/linux.ts`. No behavior change.
