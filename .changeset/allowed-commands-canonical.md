---
"@agentproto/runtime": patch
---

Seed sandbox box workspaces with the versioned command allowlist canonical: the workspace setup copies `allowed-commands.repo.json` into `<home>/<workspaceSlug>/.agentproto/allowed-commands.json` when the clone carries it, and the command tool family doc documents the canonical, its derivation via `scripts/agentproto/allowed-commands.mjs`, and the box seeding.
