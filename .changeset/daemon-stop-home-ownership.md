---
"@agentproto/cli": patch
---

`daemon stop|restart|uninstall` no longer act on the registered service from another HOME (including an `AGENTPROTO_HOME` override): they stop only that HOME's own daemon, by pid, and `--force-service` can no longer cross HOMEs (it still overrides a port mismatch within the service's HOME). Each stop is traced in `daemon.log` with the requester (pid and parent command) and the HOME it targeted.
