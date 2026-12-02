---
"@agentproto/app": minor
"@agentproto/runtime": minor
"@agentproto/cli": minor
"create-agentproto-app": minor
---

Add the "example followed, real config ignored" rule for an app's `data.config`, using the canonical AIP-53 `{ example, file }` pair (both required, both app-relative paths with no absolute path and no `..`). `example` is the committed example tracked in the app's code dir; `file` is the REAL config resolved in the data dir only. Installing an app whose declared example is missing from code now fails with a clear message. On first initialization the daemon seeds the real file in the data dir from the example without overwriting an existing file, and `app_list` reports `configPending: true` (with `configFile`) until the real file diverges from the shipped example, so an app that is not configured yet shows up without ever being refused. `agentproto app validate` now fails when the declared example is missing, and when the real config file (`config.file`) sits in the app's code dir without being git-ignored (it belongs in the data dir); the trame template ships `config.example.json`, declares `config: { example: config.example.json, file: config.json }`, and ignores `config.json` plus the data dir (keeping `data/DATA.md` tracked).
