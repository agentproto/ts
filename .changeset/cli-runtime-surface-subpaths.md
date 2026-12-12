---
"@agentproto/cli": minor
---

New subpaths `@agentproto/cli/daemon-tool-names`, `/cloudflare-tunnel-engine`, `/app-install-offline`,
`/app-data-plan` and `/decision` (`decide`, `parseDecisionPolicy`). They re-export the matching runtime
entry points and the decision primitive, with self-contained type declarations, so a consumer of these
no longer needs a direct `@agentproto/runtime` dependency. The runtime subpaths are unchanged.
