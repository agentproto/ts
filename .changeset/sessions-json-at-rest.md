---
"@agentproto/runtime": patch
---

Security: `sessions.json` files are now created owner-only (0600), and existing
ones (with their tmp and quarantined copies) are narrowed to 0600 without
touching their content. MCP mount `env` / `headers` values and `args`, mount
URLs carrying credentials or a query, and `ptyResumeEnv` values are now sealed
(AES-256-GCM) with a 0600 key at `<home>/keys/sessions-seal.key`, and opened
again at boot so restart and resume keep working. Existing plaintext rows are
sealed at the next write of their bucket. The frozen pre-partition
`~/.agentproto/sessions.json` is not rewritten; only its permissions change. A
daemon older than this release cannot open sealed values.
