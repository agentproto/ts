---
"@agentproto/runtime": patch
---

Stop three daemon heap retainers that grew with uptime and session history. The imported-MCP proxy's long-lived clients now use a content-keyed output-schema validator (`createContentKeyedSchemaValidator`): the SDK's default Ajv validator compiled and kept every `outputSchema` again on each TTL re-list, 139 MB in one client after 8 h. `registerMcpApps` bakes the app's boot-stable embed token instead of minting one per app per `/mcp` request, which grew the token registry by about 500 000 entries in 8 h. The incremental `usage_snapshot` cache copies its small `head`/`tail`/`pending` buffers out of Node's shared 64 KiB pool, where each entry pinned a whole slab (125 MB for 49 000 entries), and exposes `usageSnapshotCacheStats()`.
