---
"@agentproto/apps": minor
"@agentproto/adapter-mastra-agent": patch
"@agentproto/skill-pack-agentproto": patch
---

Remove the Code Team and Content Team apps from `@agentproto/apps`. The `codeTeam` and `contentTeam` exports, the `@agentproto/apps/code-team` and `@agentproto/apps/content-team` subpaths and their agents and workflows are gone, and `agentproto-apps-sync` no longer emits them or lists them in the catalog. The package is still 0.x, where a minor carries breaking changes.

Migration: stop importing them. If you still want either team, copy its agents and workflows from the last published version into your own app and declare it with `@agentproto/app`.

`agentproto-apps-sync` only writes; it removes nothing. A machine that already ran it keeps the `code-team` and `content-team` folders and their catalog entries until they are removed by hand (uninstall the apps and delete `<base-dir>/code-team` and `<base-dir>/content-team`). The mastra-agent adapter test drops its Code Team case, and the `ap-apps` skill examples use a placeholder app id.
