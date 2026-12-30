---
"@agentproto/sandbox-e2b": patch
---

Record the proven stable workstation template bake metadata (`agentproto-workstation`, CLI 1.31.0 and the current adapter/tool pins). The image now configures a writable user npm prefix at `/usr/local` via `~/.npmrc` while keeping baked packages in the system npm tree.
