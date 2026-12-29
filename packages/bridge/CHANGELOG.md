# @agentproto/mastra

## 0.3.13

### Patch Changes

- @agentproto/agent@0.7.3
- @agentproto/corpus@1.0.12

## 0.3.12

### Patch Changes

- Updated dependencies [fae136d]
- Updated dependencies [16ee026]
  - @agentproto/agent@0.7.2
  - @agentproto/corpus@1.0.11

## 0.3.11

### Patch Changes

- @agentproto/corpus@1.0.10

## 0.3.10

### Patch Changes

- Updated dependencies [7e75691]
  - @agentproto/agent@0.7.1
  - @agentproto/corpus@1.0.9

## 0.3.9

### Patch Changes

- @agentproto/corpus@1.0.8

## 0.3.8

### Patch Changes

- Updated dependencies [30714bf]
- Updated dependencies [386d931]
- Updated dependencies [f60fb39]
  - @agentproto/agent@0.7.0
  - @agentproto/corpus@1.0.7

## 0.3.7

### Patch Changes

- 0223ee2: First release through npm trusted publishing (OIDC): published by the Release workflow without a stored npm token, with provenance. No code change.
- Updated dependencies [0223ee2]
  - @agentproto/agent@0.6.4
  - @agentproto/corpus@1.0.6

## 0.3.6

### Patch Changes

- 74b5f86: Run every harness adapter on the latest upstream release. claude-agent-acp 0.114.0, Copilot CLI 1.0.118, Gemini CLI 0.71.1 (spawned with `--acp`), pi 1.7.0, OpenClaw 2026.11.13, opencode 1.19.6 and mastracode 0.50.3 are now pinned (npx target or npm install) with a matching version_check guard; codex's exact guard is resynced to 2.12.1. In-process adapters move to @mastra/core 1.86.0 (memory 1.41.3, libsql 1.32.0, mastracode 0.50.3) and the ACP SDK 1.9 line. The Mastra event mapper (harness, mastra-controller, mastra-agent) now reads the id-addressed `message_update` deltas of @mastra/core 1.86 and mastracode 0.50, which streamed no text before; mastra-agent keys each controller session on the ACP session id, and mastra-controller no longer closes an aborted run as completed.
- d4fc593: Weekly dependency refresh (minor-patch).
- Updated dependencies [6693b03]
- Updated dependencies [d4fc593]
  - @agentproto/corpus@1.0.5
  - @agentproto/agent@0.6.3

## 0.3.5

### Patch Changes

- 4b307d0: use neutral names in comments, docs, examples and tests
- Updated dependencies [4b307d0]
  - @agentproto/agent@0.6.2
  - @agentproto/corpus@1.0.4

## 0.3.4

### Patch Changes

- @agentproto/corpus@1.0.3

## 0.3.3

### Patch Changes

- 5b792bc: Remove private product and repository names from comments, docs, examples and tests.

  `@agentproto/auth` no longer ships a vendor provider: the `acmeAuthProvider`-style builtin export is removed and `BUILTIN_AUTH_PROVIDERS` is empty, so the registry starts empty. A host declares its own provider with `parseAuthProviderManifest` (or `defineAuthProvider`) and `registerAuthProvider`, which already existed. Breaking for code that imported the old export or looked the old id up without registering it.

  `@agentproto/role-catalog`: the legacy role map export is now `LEGACY_OPERATOR_ROLE_MAP`.

  `@agentproto/apps` (session-steward): new `extraClosableOrigins` input appended to the closable origin list in force. The generic default roots are `orchestrator` and `orchestrator:*`; a host that stamps its own root label adds it with `extraClosableOrigins`.

  The private Replicate fine-tune entry is dropped from the model catalog.

- Updated dependencies [5b792bc]
- Updated dependencies [5b792bc]
  - @agentproto/agent@0.6.1
  - @agentproto/corpus@1.0.2

## 0.3.2

### Patch Changes

- @agentproto/corpus@1.0.1

## 0.3.1

### Patch Changes

- b67f58e: AGENT.md `tools` accepts the AIP-42 structured item `{ kind: mcp, server, allow?, deny? }` and refuses a malformed one (missing `server`, a `/` in a name, an extra key, an unknown `kind`); the item is part of the generated agent schema and exported as `McpToolRef` / `ToolRef`. The operator `tools` item is that same schema, taken from the agent package, and still accepts the deprecated scoped form `{ id, source?, scope? }`. `projectAgentToSpawn` maps each structured item to a per-server `allowTools` / `denyTools` (`servers` on the projection) instead of dropping it with a warning; a deny wins over an allow and over any other item admitting the same tool, and a bare string joins the `agentproto` server. The spec generator gains `--inline-ref <def>` and proves disjoint closed-object `oneOf` branches, so the agent package is now covered by `check:spec-drift`. The vendored specs are re-synced, which regenerates the memory frontmatter schema line; the bridge and `refKey` in the app package take the widened `ToolRef` (a server ref keys as `mcp:<server>`).

  Narrowing: a `server` in an operator or agent `tools` item must now match `^[A-Za-z0-9_.-]+$`, so a URL such as `https://mcp.local` is refused; use a host name such as `mcp-local`. The spawn still carries a single `allowTools` list for the daemon gateway, so a filter on any other server, or a `denyTools` with no allowlist, is exposed on `servers` and reported as a harness warning ("not applied") rather than enforced. The corpus validator and the corpus-cli bundle register the AIP-42 AGENT schema they now `$ref`.

- Updated dependencies [b67f58e]
- Updated dependencies [e301b84]
- Updated dependencies [152ec6e]
- Updated dependencies [e47f3cd]
- Updated dependencies [e301b84]
- Updated dependencies [152ec6e]
  - @agentproto/agent@0.6.0
  - @agentproto/corpus@1.0.0

## 0.3.0

### Minor Changes

- 97a0074: Rename three packages to their AIP-70 names: `@agentproto/llm-endpoint` to `@agentproto/inference-endpoint` (AIP-61), `@agentproto/app-kit` to `@agentproto/app` (AIP-53) and `@agentproto/mastra` to `@agentproto/bridge` (AIP-52). The old names stay as deprecated re-export shims with the same exports, and every workspace dependency, import, test and doc points at the new names.
- c6e0daa: Export each package's AIP-70 registry spec id as `SPEC_NAME`, and make `check-names` flag registered packages that export none.
- 97a0074: Complete the AIP-52/AIP-53/AIP-61 batch renames: add the canonical `@agentproto/bridge`, `@agentproto/app` and `@agentproto/inference-endpoint` packages (moved from `mastra`, `app-kit` and `llm-endpoint`), keep the old names as deprecated re-export shims, and repoint every workspace dependency, import, test and doc at the new names.

  This complements the changeset already in the PR (`.changeset/aip70-p3-batch7b-renames.md`); the two are merged by changesets so each package is bumped at most once.

- c6e0daa: Export each package's AIP-70 registry spec id as `SPEC_NAME`, and make `check-names` flag registered packages that export no `SPEC_NAME`/`SPEC_ID` constant (mirrors `.changeset/e33-spec-name-constants.md`).

### Patch Changes

- Updated dependencies [001368d]
- Updated dependencies [8aa0aeb]
- Updated dependencies [d3dd524]
- Updated dependencies [5ab8114]
- Updated dependencies [5ab8114]
  - @agentproto/agent@0.5.0
  - @agentproto/corpus@0.9.0

## 0.2.20

### Patch Changes

- @agentproto/corpus@0.8.4

## 0.2.19

### Patch Changes

- 74f982c: Weekly dependency refresh (minor/patch within declared ranges) across the workspace. `@agentproto/runtime` moves to defuddle 0.19, which lifts a title-like `<h1>` into `title` instead of leading `text`, affecting `fetch_page`/`browser_extract_text` output.
- 74f982c: Weekly dependency refresh: minor/patch bumps within declared ranges across the workspace. `@agentproto/runtime` moves to defuddle 0.19 (GHSA-jg4p-g6xj-4qmf); `fetch_page`/`browser_extract_text` now return a title-like `<h1>` in `title` rather than repeating it at the top of `text`.
- Updated dependencies [74f982c]
- Updated dependencies [74f982c]
  - @agentproto/agent@0.4.1
  - @agentproto/corpus@0.8.3

## 0.2.18

### Patch Changes

- Updated dependencies [3a02a3b]
  - @agentproto/agent@0.4.0

## 0.2.17

### Patch Changes

- fe3c879: An AIP-42 AGENT.md now reaches every harness, not just mastra-agent. `app_run` and workflow agent refs share one projection (`projectAgentToSpawn`): body, persona, boundaries and traits become the first prompt's prefix, declared tools scope a daemon gateway mount (`allowTools`) for any adapter, declared skills reach the spawn's `skills`, and each gap the harness can't honour raises a `session:harness-warning`. `composeInstructions` moves to `@agentproto/agent`. `app_run` spawns now get the daemon `/mcp` URL, workflow host spawns deliver session skills, and the AGENT.md path goes only to adapters whose manifest declares `metadata.agentManifestOption` (mastra-agent), so antigravity's `agent` option (an `agy` agent name) is no longer handed a path.
- Updated dependencies [fe3c879]
  - @agentproto/agent@0.3.0

## 0.2.16

### Patch Changes

- 461df5e: Package-metadata refresh accompanying the vendored-specs resync (PR #1554): homepage URLs and keyword tags renumbered to the ratified AIP numbers (app-kit/apps → AIP-53, mastra → AIP-52, define-doctype → AIP-56, wallet → AIP-49), a stale agentik.net homepage corrected (redaction), new keyword tags (pair-client → AIP-59, runtime → AIP-46/AIP-58), and test/doc-comment updates replacing the retired sandbox AIP-61 placeholder with a 9999 fixture number (product, ref), plus bundled SKILL.md renumbering (skill-pack-agentproto) and a routine doc comment aligned with the now-upstream `targetAgent` variant. No runtime behavior changes.
- Updated dependencies [aa5e4bd]
- Updated dependencies [e8fc640]
  - @agentproto/corpus@0.8.2
  - @agentproto/agent@0.2.5

## 0.2.15

### Patch Changes

- @agentproto/corpus@0.8.1

## 0.2.14

### Patch Changes

- c27f0b8: Weekly minor/patch dependency bumps across workspaces (zod, @mastra/*, react, yaml, claude-agent-sdk, etc.).
- Updated dependencies [c27f0b8]
- Updated dependencies [f94b632]
  - @agentproto/agent@0.2.4
  - @agentproto/corpus@0.8.0

## 0.2.13

### Patch Changes

- @agentproto/corpus@0.7.3

## 0.2.12

### Patch Changes

- 81752fa: Update upstream dependencies for improved compatibility and stability: @anthropic-ai/claude-agent-sdk (0.3.263), @mastra/core (1.64.0), @mastra/memory (1.28.2), @types/react-dom (19.2.7), and @tauri-apps/plugin-opener (2.5.5).
- 2f37e7b: Bump third-party dependency versions (weekly deps update)
- Updated dependencies [2f37e7b]
  - @agentproto/agent@0.2.3
  - @agentproto/corpus@0.7.2

## 0.2.11

### Patch Changes

- Updated dependencies [f9e21fd]
  - @agentproto/corpus@0.7.1
  - @agentproto/agent@0.2.2

## 0.2.10

### Patch Changes

- Updated dependencies [4fb28be]
  - @agentproto/corpus@0.7.0

## 0.2.9

### Patch Changes

- Updated dependencies [2ac7025]
- Updated dependencies [dee9bd8]
- Updated dependencies [5864268]
- Updated dependencies [f0c51a7]
- Updated dependencies [b7d9221]
  - @agentproto/corpus@0.6.0
  - @agentproto/agent@0.2.2

## 0.2.8

### Patch Changes

- e2314b3: Weekly dependency update: minor/patch-range bumps across the workspace.
  - @mastra/core 1.57.0 → 1.59.0
  - @mastra/memory 1.26.0 → 1.26.2
  - @mastra/libsql 1.19.0 → 1.20.0
  - turbo 2.10.9 → 2.10.10
  - unpdf 1.8.0 → 1.8.1
  - e2b 2.38.2 → 2.39.0
  - @anthropic-ai/claude-agent-sdk 0.3.226/0.3.232 → 0.3.233
  - @earendil-works/pi-tui 0.84.1 → 0.84.2
  - mastracode 0.32.6 → 0.33.1

- b95e23b: Weekly dependency update: bump external dependencies to latest minor/patch versions.
  - @anthropic-ai/claude-agent-sdk 0.3.233 → 0.3.241
  - @ast-grep/napi 0.45.1 → 0.45.2
  - @mastra/core 1.59.0 → 1.61.0
  - @mastra/libsql 1.20.0 → 1.21.1
  - @mastra/memory 1.26.2 → 1.27.0
  - @tanstack/react-query 5.66.0 → 5.102.2
  - @types/react-dom 19.2.4 → 19.2.5
  - @types/vscode 1.90.0 → 1.134.0
  - e2b 2.39.0 → 2.45.0
  - mastracode 0.33.1 → 0.35.0
  - turbo 2.10.10 → 2.10.11

  No code changes; pnpm-lock.yaml updated to reflect new dependency versions.
  - @agentproto/corpus@0.5.2

## 0.2.7

### Patch Changes

- bd5faae: Fix Anthropic API crashes on trailing reasoning blocks by wiring ProviderHistoryCompat input processor to strip reasoning-type content from assistant messages before sending to the model provider.

## 0.2.6

### Patch Changes

- e68c999: Weekly minor/patch dependency bump (w33). Fixes `TUI` class → `TuiMainScreen` rename from `@earendil-works/pi-tui` 0.84.1.

## 0.2.5

### Patch Changes

- @agentproto/corpus@0.5.1

## 0.2.4

### Patch Changes

- c1399f3: Weekly dependency update: bump @modelcontextprotocol/sdk, @mastra/core and ecosystem packages, turbo, tsx, and React types to latest patch/minor versions within semver constraints.
- Updated dependencies [bdba3a5]
  - @agentproto/corpus@0.5.0

## 0.2.3

### Patch Changes

- 04aedad: Weekly dependency bump with semver-safe minor/patch updates across 18 packages. Includes Mastra ecosystem update (1.31-1.48.x → 1.52.1), Claude SDK patch (0.3.200 → 0.3.220), build tool updates (turbo, tsx), and general dependency maintenance (yaml, ws, react, etc.). All changes verified to pass build, test, and type checks.
- Updated dependencies [c4f2908]
- Updated dependencies [8a4fed0]
- Updated dependencies [04aedad]
  - @agentproto/corpus@0.4.0

## 0.2.2

### Patch Changes

- 7b53b8c: Relicense all packages from MIT to Apache-2.0
- Updated dependencies [7b53b8c]
- Updated dependencies [d89f0ad]
- Updated dependencies [a59c2d8]
- Updated dependencies [e4d9087]
- Updated dependencies [67aabc9]
  - @agentproto/agent@0.2.1
  - @agentproto/corpus@0.3.0

## 0.2.1

### Patch Changes

- Updated dependencies [9ab5473]
  - @agentproto/corpus@0.2.1

## 0.2.0

### Minor Changes

- a16968b: Add CorpusHost, assembleDimensions, overlay processor factory, and query knowledge tool

### Patch Changes

- Updated dependencies [a5b12cf]
- Updated dependencies [7d1b98c]
- Updated dependencies [a16968b]
  - @agentproto/corpus@0.2.0

## 0.1.1

### Patch Changes

- Updated dependencies [1fc1750]
- Updated dependencies [1fc1750]
  - @agentproto/agent@0.2.0

## 0.1.0

### Patch Changes

- Updated dependencies [44192c9]
  - @agentproto/agent@0.1.0
