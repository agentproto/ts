---
"@agentproto/runtime": patch
---

Security: `sessions.json` files are now created owner-only (0600), and existing
ones (with their tmp and quarantined copies) are narrowed to 0600 without
touching their content; a bucket tmp file is opened `wx`, so a stale one left by
a crashed process can never be promoted with its old mode. MCP mount `env` /
`headers` values and `args`, mount URLs carrying credentials or a query, and
`ptyResumeEnv` values are now sealed (AES-256-GCM) with a 0600 key at
`<home>/keys/sessions-seal.key`, under a fresh random IV per value, and opened
again at boot so restart and resume keep working. That key file is narrowed to
0600 when it is found wider, a symlinked key is refused, and a rotated or
deleted key takes effect on the next read instead of staying masked by the
process cache. Existing plaintext rows are sealed at the next write of their
bucket. The frozen pre-partition `~/.agentproto/sessions.json` is not rewritten;
only its permissions change. A daemon older than this release cannot open sealed
values.
