---
"@agentproto/runtime": minor
---

Add an app-data backup hook: an `apps.backup` config block (command/frequency/maxAge) the daemon runs on a cadence with the app data roots in the environment, a persisted last-success record, an `appBackup.stale` projection in `daemon_health`/`GET /health`, and an `assertBackupFresh()` gate intended as the destructive app-data purge extension point (refuse when stale, ask for confirmation when unconfigured).
