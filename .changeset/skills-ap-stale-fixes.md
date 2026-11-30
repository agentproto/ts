---
"@agentproto/skill-pack-agentproto": patch
---

Fix the stale `ap-*` skills and the master card: every tool call is a
`{"tool", "args"}` block that matches the real tool surface (`harness` instead
of the deprecated `adapter`, real field names for the session, cron, policy,
queue and conversation tools), the spawn card lists `presetId`, `workspaceSlug`,
`skills`, `bundles` and `keepAlive`, code line-number references are gone, and
the hand-written skill counts are removed from the manifest and README.
