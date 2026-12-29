# @agentproto/pack

## 1.0.8

### Patch Changes

- Updated dependencies [f2674b9]
- Updated dependencies [578aba9]
  - @agentproto/manifest@0.6.0
  - @agentproto/role@0.3.8
  - @agentproto/persona@0.2.6
  - @agentproto/policy@0.3.7

## 1.0.7

### Patch Changes

- fae136d: Remove the unused `gray-matter` dependency from packages that no longer import it. No behavior change.
- 16ee026: Read and write front matter through the shared YAML-only reader: `@agentproto/doctype/front-matter` (re-exported as `@agentproto/manifest/front-matter`). A header in another language is refused with an error. Generated packages from `scaffold-aip` use it too.
- Updated dependencies [fae136d]
- Updated dependencies [16ee026]
- Updated dependencies [470041a]
  - @agentproto/persona@0.2.5
  - @agentproto/policy@0.3.6
  - @agentproto/doctype@0.4.0
  - @agentproto/manifest@0.5.0
  - @agentproto/role@0.3.7

## 1.0.6

### Patch Changes

- Updated dependencies [7e75691]
  - @agentproto/doctype@0.3.0
  - @agentproto/role@0.3.6
  - @agentproto/manifest@0.4.1
  - @agentproto/persona@0.2.4
  - @agentproto/policy@0.3.5

## 1.0.5

### Patch Changes

- 386d931: New `fromFrontmatter(schema, define)` helper in `@agentproto/manifest` (root export and the dependency-free `@agentproto/manifest/from-frontmatter` subpath). The doctype packages build their handle from a parsed manifest through it instead of repeating `manifest.frontmatter as unknown as <Definition>`, and `scaffold-aip` generates new packages the same way. No runtime change: the helper calls `define(manifest.frontmatter)` exactly as before.
- Updated dependencies [386d931]
- Updated dependencies [f60fb39]
  - @agentproto/manifest@0.4.0
  - @agentproto/persona@0.2.3
  - @agentproto/policy@0.3.4
  - @agentproto/role@0.3.5

## 1.0.4

### Patch Changes

- 0223ee2: First release through npm trusted publishing (OIDC): published by the Release workflow without a stored npm token, with provenance. No code change.
- Updated dependencies [0223ee2]
  - @agentproto/doctype@0.2.2
  - @agentproto/persona@0.2.2
  - @agentproto/policy@0.3.3
  - @agentproto/role@0.3.4

## 1.0.3

### Patch Changes

- d4fc593: Weekly dependency refresh (minor-patch).
- Updated dependencies [d4fc593]
  - @agentproto/doctype@0.2.1
  - @agentproto/persona@0.2.1
  - @agentproto/policy@0.3.2
  - @agentproto/role@0.3.3

## 1.0.2

### Patch Changes

- @agentproto/role@0.3.2

## 1.0.1

### Patch Changes

- Updated dependencies [5b792bc]
- Updated dependencies [5b792bc]
  - @agentproto/policy@0.3.1
  - @agentproto/role@0.3.1
  - @agentproto/doctype@0.2.0
  - @agentproto/persona@0.2.0

## 1.0.0

### Major Changes

- a73dbd4: AIP-64 catalog members. `pack/v1` gains `roles`, `personas` and `policies`, each an array of `{ path }` to a ROLE.md, PERSONA.md or POLICY.md; the identity comes from the member's own file (`name`, or `id` for a policy, which a listed policy must declare). The manifest schema is now strict at the top level and in every nested object, as the spec says, so an unknown key is a parse error, which is also what refuses an `operators`, `companies` or `offices` member (instances are never pack content). A catalog path that is absolute, has a `..` segment, ends with the wrong filename, or is declared twice (within a member or across `apps`) is refused with no I/O. `readPackCatalog(root)` reads and validates every declared member before anything is registered and names the invalid one; it opens only declared files. `InstalledCatalog` registers a validated pack: refuses an identity another installed pack or a host `reserved` catalog already provides with a typed `PackCatalogConflictError` (code `pack_member_conflict`, naming both sources), replaces a re-applied pack's own members, refuses a gated pack with its blockers, scopes a pack to the node it is attached to, and answers `ws://roles/<name>`, `role:<name>` (and the persona and policy spellings) without any fallback. Installing binds nothing. `@agentproto/pack` now depends on `@agentproto/role`, `@agentproto/persona` and `@agentproto/policy`; a pack that carried an unknown manifest key, which parsed before, is now refused.

  `@agentproto/role` exports `InstalledRoleSource` (adapts an installed catalog to the `RoleSource` seam, so it fits `resolveOperator`'s injected `OperatorSources.roles`), `roleSourceChain` (nodes' sources first, catalog sources after, AIP-47) and `RoleUnresolvableError` (code `role_unresolvable`, with `ref`, `warnings`, `chain`), which `resolveRole` now throws instead of an untyped `Error` with the same message.

  `@agentproto/role-catalog` ships as a pack: `pack/` holds a PACK.md whose `roles` are the 21 in-code entries, rendered by `scripts/render-pack.mjs` (`pnpm render:pack`) with a drift test; `roleCatalogPackRoot()` returns its path. Because `plugin` is still required in `pack/v1`, the pack declares `plugin.inline: true` with an empty `./skills/` directory rather than relaxing the rule. The in-code catalog and `builtinRoleSource()` are unchanged.

### Patch Changes

- Updated dependencies [6991cfa]
- Updated dependencies [ec3a660]
- Updated dependencies [a73dbd4]
- Updated dependencies [c73874f]
- Updated dependencies [ec3a660]
- Updated dependencies [c73874f]
  - @agentproto/role@0.3.0
  - @agentproto/policy@0.3.0

## 0.3.0

### Minor Changes

- c6e0daa: Export each package's AIP-70 registry spec id as `SPEC_NAME`, and make `check-names` flag registered packages that export none.
- c6e0daa: Export each package's AIP-70 registry spec id as `SPEC_NAME`, and make `check-names` flag registered packages that export no `SPEC_NAME`/`SPEC_ID` constant (mirrors `.changeset/e33-spec-name-constants.md`).

### Patch Changes

- 5ab8114: Switch the workspace dependents of the deprecated `@agentproto/define-doctype` shim to the canonical `@agentproto/doctype` package. Update dependency keys, import specifiers, tsup externals, and generated scaffolds; keep the shim and changelogs untouched.
- 5ab8114: Switch the workspace dependents of the deprecated `@agentproto/define-doctype` shim to the canonical `@agentproto/doctype` package: dependency keys, import specifiers, tsup externals, the lockfile, and the generated AIP scaffold. The shim itself and per-package changelogs are retained unchanged.
- Updated dependencies [8d8c10c]
- Updated dependencies [c6e0daa]
- Updated dependencies [f18edbc]
- Updated dependencies [c6e0daa]
- Updated dependencies [f18edbc]
  - @agentproto/doctype@0.2.0

## 0.2.6

### Patch Changes

- 74f982c: Weekly dependency refresh (minor/patch within declared ranges) across the workspace. `@agentproto/runtime` moves to defuddle 0.19, which lifts a title-like `<h1>` into `title` instead of leading `text`, affecting `fetch_page`/`browser_extract_text` output.
- 74f982c: Weekly dependency refresh: minor/patch bumps within declared ranges across the workspace. `@agentproto/runtime` moves to defuddle 0.19 (GHSA-jg4p-g6xj-4qmf); `fetch_page`/`browser_extract_text` now return a title-like `<h1>` in `title` rather than repeating it at the top of `text`.
- Updated dependencies [74f982c]
- Updated dependencies [74f982c]
  - @agentproto/define-doctype@0.1.4

## 0.2.5

### Patch Changes

- 88c6d45: Renumber PACK to AIP-64 and fix definePack error prefix

## 0.2.4

### Patch Changes

- Updated dependencies [461df5e]
  - @agentproto/define-doctype@0.1.3

## 0.2.3

### Patch Changes

- 835738c: Corrects the incorrect AIP-52 attribution in `@agentproto/pack`: PACK.md has no assigned AIP (AIP-52 is ADAPTER, implemented by `@agentproto/mastra`). Updates package metadata, docs, and comments accordingly; runtime error strings are unchanged.

## 0.2.2

### Patch Changes

- c27f0b8: Weekly minor/patch dependency bumps across workspaces (zod, @mastra/*, react, yaml, claude-agent-sdk, etc.).

## 0.2.1

### Patch Changes

- 2f37e7b: Bump third-party dependency versions (weekly deps update)
- Updated dependencies [2f37e7b]
  - @agentproto/define-doctype@0.1.2

## 0.2.0

### Minor Changes

- 9f584c4: Rename "plugins" to "adapters" in the CLI to free up "plugin" for Agent Plugins v1.0.0 standard. This is a breaking change: `agentproto plugins` → `agentproto adapters`, config key `plugins[]` → `adapters[]`, manifest schema `agentproto/plugin/v1` → `agentproto/adapter/v1`.

  Introduce `@agentproto/pack` (AIP-52 PACK.md reference implementation) and `@agentproto/plugin` (Agent Plugins v1.0.0 reference implementation) packages.
