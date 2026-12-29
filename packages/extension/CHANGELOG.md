# @agentproto/extension

## 0.3.8

### Patch Changes

- 578aba9: Clearer tool guidance and fewer misleading error messages: `tool_help {name:"approval_decide_delegated"}` now returns a full doc for the delegate-profile tool; `task_update` documents its allowed status moves (including why direct `pending` → `done` is refused) in the schema, family doc and long doc, and the refusal explains how to go through `in_progress`/`task_claim`; `sentinel_watch`'s `types` schema and docs name the `session` provider's three event types and how unknown types are refused; `self_inspect`'s `agent_not_found` message lists the paths searched and the available agent ids; `manifest` resolve errors explain missing inline identity fields (`DoctypeSpec.identityField`, a static field or a branch-aware function — `name` for skill/role, `name`/`id` for the two collection branches, propagated by extensions) and unavailable `ref` resolution in user terms instead of `invalid id 'undefined'` / `no resolveRef provided in context`; the MCP Skills extension only announces the `skill-file` resource template when the caller has at least one servable skill (checked cheaply, never failing the MCP request), and `skill_get`'s unknown-skill error lists the visible imported skills (or says there are none) on every unknown-name path. The `agentproto` skill states the daemon's port is configurable (default 18790), says where to discover it, and points to installing the whole skill pack when sibling skills are missing.
- Updated dependencies [f2674b9]
- Updated dependencies [578aba9]
  - @agentproto/manifest@0.6.0

## 0.3.7

### Patch Changes

- fae136d: Remove the unused `gray-matter` dependency from packages that no longer import it. No behavior change.
- 16ee026: Read and write front matter through the shared YAML-only reader: `@agentproto/doctype/front-matter` (re-exported as `@agentproto/manifest/front-matter`). A header in another language is refused with an error. Generated packages from `scaffold-aip` use it too.
- Updated dependencies [16ee026]
- Updated dependencies [470041a]
  - @agentproto/doctype@0.4.0
  - @agentproto/manifest@0.5.0

## 0.3.6

### Patch Changes

- Updated dependencies [7e75691]
  - @agentproto/doctype@0.3.0
  - @agentproto/manifest@0.4.1

## 0.3.5

### Patch Changes

- 386d931: New `fromFrontmatter(schema, define)` helper in `@agentproto/manifest` (root export and the dependency-free `@agentproto/manifest/from-frontmatter` subpath). The doctype packages build their handle from a parsed manifest through it instead of repeating `manifest.frontmatter as unknown as <Definition>`, and `scaffold-aip` generates new packages the same way. No runtime change: the helper calls `define(manifest.frontmatter)` exactly as before.
- Updated dependencies [386d931]
- Updated dependencies [f60fb39]
  - @agentproto/manifest@0.4.0

## 0.3.4

### Patch Changes

- 0223ee2: First release through npm trusted publishing (OIDC): published by the Release workflow without a stored npm token, with provenance. No code change.
- Updated dependencies [0223ee2]
  - @agentproto/doctype@0.2.2
  - @agentproto/manifest@0.3.3

## 0.3.3

### Patch Changes

- d4fc593: Weekly dependency refresh (minor-patch).
- Updated dependencies [d4fc593]
  - @agentproto/doctype@0.2.1
  - @agentproto/manifest@0.3.2

## 0.3.2

### Patch Changes

- Updated dependencies [4b307d0]
  - @agentproto/manifest@0.3.1

## 0.3.1

### Patch Changes

- Updated dependencies [e47f3cd]
  - @agentproto/manifest@0.3.0

## 0.3.0

### Minor Changes

- d3dd524: Align `SPEC_NAME` with the canonical AIP-70 names registry, add the `defineAuth` alias for `defineAuthProvider`, and point the runtime approval request at the accepted AIP-7.

### Patch Changes

- 5ab8114: Switch the workspace dependents of the deprecated `@agentproto/define-doctype` shim to the canonical `@agentproto/doctype` package. Update dependency keys, import specifiers, tsup externals, and generated scaffolds; keep the shim and changelogs untouched.
- 5ab8114: Switch the workspace dependents of the deprecated `@agentproto/define-doctype` shim to the canonical `@agentproto/doctype` package: dependency keys, import specifiers, tsup externals, the lockfile, and the generated AIP scaffold. The shim itself and per-package changelogs are retained unchanged.
- Updated dependencies [8d8c10c]
- Updated dependencies [c6e0daa]
- Updated dependencies [5ab8114]
- Updated dependencies [f18edbc]
- Updated dependencies [5ab8114]
- Updated dependencies [c6e0daa]
- Updated dependencies [f18edbc]
  - @agentproto/doctype@0.2.0
  - @agentproto/manifest@0.2.5

## 0.2.4

### Patch Changes

- 74f982c: Weekly dependency refresh (minor/patch within declared ranges) across the workspace. `@agentproto/runtime` moves to defuddle 0.19, which lifts a title-like `<h1>` into `title` instead of leading `text`, affecting `fetch_page`/`browser_extract_text` output.
- 74f982c: Weekly dependency refresh: minor/patch bumps within declared ranges across the workspace. `@agentproto/runtime` moves to defuddle 0.19 (GHSA-jg4p-g6xj-4qmf); `fetch_page`/`browser_extract_text` now return a title-like `<h1>` in `title` rather than repeating it at the top of `text`.
- Updated dependencies [74f982c]
- Updated dependencies [74f982c]
  - @agentproto/define-doctype@0.1.4
  - @agentproto/manifest@0.2.4

## 0.2.3

### Patch Changes

- Updated dependencies [461df5e]
  - @agentproto/define-doctype@0.1.3
  - @agentproto/manifest@0.2.3

## 0.2.2

### Patch Changes

- c27f0b8: Weekly minor/patch dependency bumps across workspaces (zod, @mastra/*, react, yaml, claude-agent-sdk, etc.).

## 0.2.1

### Patch Changes

- 2f37e7b: Bump third-party dependency versions (weekly deps update)
- Updated dependencies [2f37e7b]
  - @agentproto/define-doctype@0.1.2
  - @agentproto/manifest@0.2.2

## 0.2.0

### Minor Changes

- 89f6662: Composable primitives foundation: add `@agentproto/ref-catalog` (AIP-54 — typed cross-AIP `ArtifactRef` + `aip://` URIs resolved through per-family AIP-43 registries via `RefCatalog`) and `@agentproto/product` (AIP-55 pricing capability — one-time / prepaid-pool / pay-per-call price union + billingRail attached to any artifact via an AIP-54 ref). `@agentproto/extension` gains AIP-40 v2 selective composition: `remove_fields` (guarded — parent-required fields refuse removal) and per-aspect `inherit: {schema, defaults, parse, path}`; omitted config reproduces v1 wholesale behavior exactly. Specs: `specs/resources/aip-54/draft/`, `specs/resources/aip-55/draft/` (rewritten to the capability shape), `specs/resources/aip-40/draft/` updated.

### Patch Changes

- @agentproto/define-doctype@0.1.1
- @agentproto/manifest@0.2.1

## 0.1.3

### Patch Changes

- f0c51a7: Weekly dependency bump: update 9 minor/patch dependencies to latest versions.
  - @anthropic-ai/claude-agent-sdk 0.3.241 → 0.3.251
  - @ast-grep/napi 0.45.2 → 0.45.3
  - @earendil-works/pi-tui 0.84.2 → 0.84.4
  - @tanstack/react-query 5.102.2 → 5.102.8
  - @testing-library/react 16.3.2 → 16.3.3
  - e2b 2.45.0 → 2.46.1
  - tsx 4.23.12 → 4.23.13
  - turbo 2.10.11 → 2.10.12
  - zod 4.4.3 → 4.5.4

  No code changes; pnpm-lock.yaml updated to reflect new dependency versions.

## 0.1.2

### Patch Changes

- 7b53b8c: Relicense all packages from MIT to Apache-2.0
- Updated dependencies [7b53b8c]
  - @agentproto/define-doctype@0.1.1
  - @agentproto/manifest@0.2.1

## 0.1.1

### Patch Changes

- Updated dependencies [1fc1750]
- Updated dependencies [1fc1750]
  - @agentproto/manifest@0.2.0

## 0.1.0

### Patch Changes

- Updated dependencies [44192c9]
  - @agentproto/manifest@0.1.0
