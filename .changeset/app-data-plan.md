---
"@agentproto/runtime": minor
"@agentproto/cli": minor
---

Add a configurable data plan for installed apps (AIP-53): `apps.dataRoot`, `apps.stateRoot` and `apps.dataDirs.<appId>` in the daemon config, plus the `AGENTPROTO_APP_DATA_ROOT` environment variable. An install's data dir now resolves by precedence — explicit install argument, `apps.dataDirs.<appId>`, the recorded data dir, `apps.dataRoot`, the env var, then `<daemon dir>/app-data` — and a recorded data dir keeps winning over the global root. Changing the default behaviour: a fresh install no longer places its data under the app's code dir (`<dir>/data`); it lands in `<daemon dir>/app-data/<encoded appId>` unless configured otherwise. The APP.md `data.dir` hint no longer places data, and the worktree self-heal repair re-points the code dir without ever rewriting the recorded data path. `agentproto app list` resolves pre-field records through the same plan instead of showing `<dir>/data`. The three config keys are operator-only (hand-edit + restart), like `apps.readGrants`.
