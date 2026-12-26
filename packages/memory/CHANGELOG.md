# @agentproto/memory

## 0.2.0

### Minor Changes

- 1c0c88a: Sync the generated schema with agentproto/agentproto@ea90c5701deb32fc7449a787ccc26de419fc5157.
- d900260: AIP-72 recall. A feedback item can carry `recall`: it is shown again, in a
  bounded block, at the moments it lists, and each hand-over is journalled in
  the store. New `memory_recall` tool; `memory_list` and `memory_read` take
  `stats: true`. An item with `recall` is committed, superseded or archived only
  by the operator calling directly. A native memory
  capture no longer proposes a change that would drop an item's `recall`.

### Patch Changes

- Updated dependencies [16ee026]
  - @agentproto/doctype@0.4.0

## 0.1.5

### Patch Changes

- Updated dependencies [7e75691]
  - @agentproto/doctype@0.3.0

## 0.1.4

### Patch Changes

- 0223ee2: First release through npm trusted publishing (OIDC): published by the Release workflow without a stored npm token, with provenance. No code change.
- Updated dependencies [0223ee2]
  - @agentproto/doctype@0.2.2

## 0.1.3

### Patch Changes

- d4fc593: Weekly dependency refresh (minor-patch).
- Updated dependencies [d4fc593]
  - @agentproto/doctype@0.2.1

## 0.1.2

### Patch Changes

- 23b2dcc: regenerate the AIP-72 memory schema from the synced vendored spec (description-only refresh; no schema or type change)

## 0.1.1

### Patch Changes

- 5b792bc: Remove private product and repository names from comments, docs, examples and tests.

  `@agentproto/auth` no longer ships a vendor provider: the `acmeAuthProvider`-style builtin export is removed and `BUILTIN_AUTH_PROVIDERS` is empty, so the registry starts empty. A host declares its own provider with `parseAuthProviderManifest` (or `defineAuthProvider`) and `registerAuthProvider`, which already existed. Breaking for code that imported the old export or looked the old id up without registering it.

  `@agentproto/role-catalog`: the legacy role map export is now `LEGACY_OPERATOR_ROLE_MAP`.

  `@agentproto/apps` (session-steward): new `extraClosableOrigins` input appended to the closable origin list in force. The generic default roots are `orchestrator` and `orchestrator:*`; a host that stamps its own root label adds it with `extraClosableOrigins`.

  The private Replicate fine-tune entry is dropped from the model catalog.
  - @agentproto/doctype@0.2.0

## 0.1.0

### Minor Changes

- 4ed9796: `@agentproto/memory` implements AIP-72 section 10 (node scope). The anchor vocabulary gains `node:<id>` (visibility) and `operator:<id>` (ownership). `MemoryScope` (`{nodes, tree?, operator?}`, the precomputed node projection, nearest node first and already cut at a sealed or hard wall) is accepted by `MemoryFilter`, `read`, `write`, `supersede`, `archive` and `dismiss`. `FilesMemoryStore` applies the projection on every operation, so an item outside it reads as not found and a scoped `search` filters before ranking, snippets and the limit. A scoped write gets the session's node and operator anchors by default, `owner: "node"` leaves the operator off, a node anchor must be in the projection, an operator anchor must be the session's, and promotion is a re-tag of the node anchor only. With `declaresTrees: true` a host write with no node anchor is refused. The pure helpers (`isInNodeProjection`, `applyWriteScope`, `assertRetagOnly`, `nodeTag`, `operatorTag`) are exported.

  `@agentproto/runtime`: `selectMemoryItems`, `buildMemoryDigest` and `buildNativeMemoryProjection` take an optional `scope` and `operatorGrants`. The node projection is applied before ordering and the size bound, and the digest order now ranks the operator anchor between PR and agent and node anchors between project and global.

- cda5782: New `@agentproto/memory` package for AIP-72 `memory/v1` items: `defineMemory` (writer path, canonical fields required, throws a `MemoryValidationError` naming the field), `validateMemory` (schema plus the single-document AIP-72 rules, returning `{ ok, errors, warnings }` with field paths), `parseMemory` / `renderMemory` (round-trip stable MEMORY.md with every string double-quoted), and the lifecycle helpers `memoryStatus`, `isAllowedStatusTransition` and `isInForce`.

  The bundled AIP schemas are re-synced with agentproto/agentproto main: `aip-72/draft/MEMORY.schema.json` is added, and `pending/memory` and `pending/harness` are removed.

- f1dab61: `@agentproto/memory` adds the AIP-72 section 8 store: the `MemoryStore` port (alias `IMemoryStore`), its typed errors (`MemoryConflictError`, `MemoryNotFoundError`, `MemoryTransitionError`, `MemorySlugTakenError`), and `FilesMemoryStore`, a store over the reference layout (`items/<type>/<id>.md`, `proposals/<sha256>.md`) with SHA-256 compare-and-set revisions, status-only supersede and archive, no hard delete, and a keyword search that can merge an AIP-10 knowledge provider's hits. `@agentproto/harness` accepts the AIP-72 `capabilities.memory` projection declaration (`inject`, `capture`) in a harness manifest.
- 4ed9796: AIP-72 section 10 (node scope): `MemoryScope` (`{nodes, tree?, operator?}`) is accepted by `MemoryFilter`, `read`, `write`, `supersede`, `archive` and `dismiss`; `FilesMemoryStore` applies the node projection on every operation (outside it reads as not found, scoped `search` filters before ranking/snippets/limit), scoped writes default the session's `node:` and `operator:` anchors, `owner: "node"` omits the operator anchor, and promotion is a re-tag of the node anchor only. The pure helpers (`isInNodeProjection`, `applyWriteScope`, `assertRetagOnly`, `nodeTag`, `operatorTag`) are exported.

  `@agentproto/runtime`: `selectMemoryItems`, `buildMemoryDigest` and `buildNativeMemoryProjection` accept an optional `scope` and `operatorGrants`; the node projection is applied before ordering and the size bound, and the section 9 order now ranks the operator anchor between PR and agent and node anchors between project and global.

### Patch Changes

- b67f58e: AGENT.md `tools` accepts the AIP-42 structured item `{ kind: mcp, server, allow?, deny? }` and refuses a malformed one (missing `server`, a `/` in a name, an extra key, an unknown `kind`); the item is part of the generated agent schema and exported as `McpToolRef` / `ToolRef`. The operator `tools` item is that same schema, taken from the agent package, and still accepts the deprecated scoped form `{ id, source?, scope? }`. `projectAgentToSpawn` maps each structured item to a per-server `allowTools` / `denyTools` (`servers` on the projection) instead of dropping it with a warning; a deny wins over an allow and over any other item admitting the same tool, and a bare string joins the `agentproto` server. The spec generator gains `--inline-ref <def>` and proves disjoint closed-object `oneOf` branches, so the agent package is now covered by `check:spec-drift`. The vendored specs are re-synced, which regenerates the memory frontmatter schema line; the bridge and `refKey` in the app package take the widened `ToolRef` (a server ref keys as `mcp:<server>`).

  Narrowing: a `server` in an operator or agent `tools` item must now match `^[A-Za-z0-9_.-]+$`, so a URL such as `https://mcp.local` is refused; use a host name such as `mcp-local`. The spawn still carries a single `allowTools` list for the daemon gateway, so a filter on any other server, or a `denyTools` with no allowlist, is exposed on `servers` and reported as a harness warning ("not applied") rather than enforced. The corpus validator and the corpus-cli bundle register the AIP-42 AGENT schema they now `$ref`.

- 11b18bf: AIP-72 memory follow-ups. The spawn digest now follows section 9 resolution step 3: an adapter whose `capabilities.memory.inject` is `none`, or that declares no memory capability, gets no digest; only `system-prompt` (with a usable channel) and the `native-dir` fallback carry it. codex, hermes, opencode and pi, which have a system-prompt channel, now declare `memory: { inject: "system-prompt", capture: "none" }` so they keep the digest. `session_restart` now carries the spawn role (`meta.role`), so the memory commit gate gives the same answer before and after a restart. `@agentproto/memory` documents the unfilled `tags` default in `validateMemory` and scopes the `renderMemory` status-rewrite note to files it wrote.
- 152ec6e: AIP-72 daemon memory surface. `@agentproto/runtime` serves the memory store as seven `memory_*` MCP tools with a propose/commit write policy (commit, supersede, archive and dismiss require the operator or a `supervisor` session, read from `meta.role` on both the sync and async-worktree descriptors; `memory.enabled: false` sessions write nothing), resolves a per-agent `memory.store` for both the spawn digest and the tools, adds the `memory.root` config key, and appends a bounded AIP-72 section 9 digest to the system prompt at spawn. `@agentproto/agent` types the AIP-42 `memory` block's AIP-72 fields (`enabled`, `store`, `anchors`). `@agentproto/cli` forwards the adapter's `capabilities.memory.inject` to the runtime. `@agentproto/memory` documents the daemon tools and digest in its README.
- c350f3a: AIP-72 section 9 native-dir projection and native-dir-diff capture for claude-code. `@agentproto/harness` adds `native-memory.ts` (project/normalize/diff/snapshot helpers) and a `memoryProjection` start option that pins `autoMemoryDirectory` inside the session config dir, writes one `agentproto_<slug>.md` per in-force item plus a bounded `MEMORY.md` index block, and falls back to the system-prompt digest when auto memory is off or the repo pins its own dir. `@agentproto/runtime` routes a `native-dir` adapter's selection into that option, splits `selectMemoryItems`/`renderMemoryDigest` out of the digest builder, and diffs the projected dir at turn end and exit to write new or changed native files as proposals (never commits, once per content). `@agentproto/adapter-claude-code` declares `capabilities.memory { inject: "native-dir", capture: "native-dir-diff" }`. `@agentproto/cli` forwards the projection and the adapter's capture capability. `@agentproto/memory` documents the native memory behavior.
