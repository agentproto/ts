---
"@agentproto/auth": minor
"@agentproto/runtime": minor
"@agentproto/cli": minor
---

Importing an API key from the Hermes config no longer copies it. The profile links to the key, which is read from `~/.hermes/config.yaml` each time it is used. A profile imported earlier keeps working and keeps its copy until you run `agentproto auth profile import hermes-config <endpoint> --id <id> --replace-copy`, which links it and removes the copy; `agentproto doctor` lists those profiles. The bootstrap script's `--uninstall --purge-data` now also deletes the data when an earlier `--uninstall` had kept it. For a Hermes key, `planCredentialImport` now returns `link` instead of `copy`.
