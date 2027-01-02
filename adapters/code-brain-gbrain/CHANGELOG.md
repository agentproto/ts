# @agentproto/adapter-code-brain-gbrain

## 0.2.29

### Patch Changes

- Updated dependencies [b65741a]
  - @agentproto/provider-kit@0.9.1

## 0.2.28

### Patch Changes

- Updated dependencies [39bc96b]
- Updated dependencies [17ba0d3]
  - @agentproto/driver@0.7.0
  - @agentproto/tool@0.9.5
  - @agentproto/code-brain@0.3.24

## 0.2.27

### Patch Changes

- Updated dependencies [fae136d]
- Updated dependencies [16ee026]
  - @agentproto/driver@0.6.2
  - @agentproto/tool@0.9.4
  - @agentproto/code-brain@0.3.23

## 0.2.26

### Patch Changes

- Updated dependencies [053219d]
- Updated dependencies [c87d68b]
  - @agentproto/provider-kit@0.9.0
  - @agentproto/tool@0.9.3
  - @agentproto/code-brain@0.3.22
  - @agentproto/driver@0.6.1

## 0.2.25

### Patch Changes

- Updated dependencies [b3dc64e]
  - @agentproto/driver@0.6.0
  - @agentproto/code-brain@0.3.21

## 0.2.24

### Patch Changes

- Updated dependencies [0831b96]
- Updated dependencies [2175136]
  - @agentproto/driver@0.5.0
  - @agentproto/code-brain@0.3.20
  - @agentproto/tool@0.9.2

## 0.2.23

### Patch Changes

- Updated dependencies [878e09b]
  - @agentproto/driver@0.4.9
  - @agentproto/code-brain@0.3.19

## 0.2.22

### Patch Changes

- Updated dependencies [3852d25]
- Updated dependencies [f60fb39]
- Updated dependencies [9b14e0b]
  - @agentproto/provider-kit@0.8.0
  - @agentproto/driver@0.4.8
  - @agentproto/tool@0.9.1
  - @agentproto/code-brain@0.3.18

## 0.2.21

### Patch Changes

- 0223ee2: First release through npm trusted publishing (OIDC): published by the Release workflow without a stored npm token, with provenance. No code change.
- Updated dependencies [6bdfb6f]
- Updated dependencies [0223ee2]
  - @agentproto/tool@0.9.0
  - @agentproto/code-brain@0.3.17
  - @agentproto/driver@0.4.7
  - @agentproto/provider-kit@0.7.2

## 0.2.20

### Patch Changes

- d4fc593: Weekly dependency refresh (minor-patch).
- Updated dependencies [d4fc593]
  - @agentproto/code-brain@0.3.16
  - @agentproto/driver@0.4.6
  - @agentproto/provider-kit@0.7.1
  - @agentproto/tool@0.8.2

## 0.2.19

### Patch Changes

- @agentproto/driver@0.4.5
- @agentproto/tool@0.8.1
- @agentproto/code-brain@0.3.15

## 0.2.18

### Patch Changes

- Updated dependencies [da79225]
  - @agentproto/tool@0.8.0
  - @agentproto/code-brain@0.3.14
  - @agentproto/driver@0.4.4

## 0.2.17

### Patch Changes

- Updated dependencies [48a0e38]
  - @agentproto/tool@0.7.0
  - @agentproto/code-brain@0.3.13
  - @agentproto/driver@0.4.3

## 0.2.16

### Patch Changes

- 5b792bc: Remove private product and repository names from comments, docs, examples and tests.

  `@agentproto/auth` no longer ships a vendor provider: the `acmeAuthProvider`-style builtin export is removed and `BUILTIN_AUTH_PROVIDERS` is empty, so the registry starts empty. A host declares its own provider with `parseAuthProviderManifest` (or `defineAuthProvider`) and `registerAuthProvider`, which already existed. Breaking for code that imported the old export or looked the old id up without registering it.

  `@agentproto/role-catalog`: the legacy role map export is now `LEGACY_OPERATOR_ROLE_MAP`.

  `@agentproto/apps` (session-steward): new `extraClosableOrigins` input appended to the closable origin list in force. The generic default roots are `orchestrator` and `orchestrator:*`; a host that stamps its own root label adds it with `extraClosableOrigins`.

  The private Replicate fine-tune entry is dropped from the model catalog.

- 89258dd: Weekly dependency refresh (minor-patch).

  Held back: `@mastra/code-sdk` stays at 1.14.0 via a root `pnpm.overrides` entry.

  From 1.16.0, `@mastra/code-sdk` declares `@mastra/core` as a peer (`>=1.80.0`)
  instead of an exact dependency, so pnpm binds it to this workspace's deliberately
  pinned `@mastra/core@1.66.0` — a version whose "exports" map does not define the
  `./knowledge` subpath that code-sdk's dist imports, which makes importing
  `@agentproto/adapter-mastracode-inprocess` (and every CLI test that imports it)
  fail with `Package subpath './knowledge' is not defined by "exports"`. 1.14.0 is
  the resolution this lockfile already proved green, so the hold pins it exactly
  rather than float onto an untested 1.15.x. Lift the hold once the
  mastracode-inprocess adapter moves to a `@mastra/core` that exports
  `./knowledge` (>= 1.78.0).

- Updated dependencies [765660d]
- Updated dependencies [1741e68]
- Updated dependencies [89258dd]
  - @agentproto/provider-kit@0.7.0
  - @agentproto/code-brain@0.3.12
  - @agentproto/driver@0.4.2
  - @agentproto/tool@0.6.1

## 0.2.15

### Patch Changes

- Updated dependencies [a0ecdcb]
  - @agentproto/driver@0.4.2
  - @agentproto/code-brain@0.3.12

## 0.2.14

### Patch Changes

- Updated dependencies [3f90a9d]
  - @agentproto/provider-kit@0.6.0
  - @agentproto/driver@0.4.1
  - @agentproto/tool@0.6.1
  - @agentproto/code-brain@0.3.11

## 0.2.13

### Patch Changes

- Updated dependencies [d3dd524]
- Updated dependencies [76003b9]
- Updated dependencies [5ab8114]
- Updated dependencies [5ab8114]
  - @agentproto/driver@0.4.0
  - @agentproto/tool@0.6.0
  - @agentproto/provider-kit@0.5.0
  - @agentproto/code-brain@0.3.10

## 0.2.12

### Patch Changes

- 74f982c: Weekly dependency refresh (minor/patch within declared ranges) across the workspace. `@agentproto/runtime` moves to defuddle 0.19, which lifts a title-like `<h1>` into `title` instead of leading `text`, affecting `fetch_page`/`browser_extract_text` output.
- 74f982c: Weekly dependency refresh: minor/patch bumps within declared ranges across the workspace. `@agentproto/runtime` moves to defuddle 0.19 (GHSA-jg4p-g6xj-4qmf); `fetch_page`/`browser_extract_text` now return a title-like `<h1>` in `title` rather than repeating it at the top of `text`.
- Updated dependencies [74f982c]
- Updated dependencies [74f982c]
  - @agentproto/code-brain@0.3.9
  - @agentproto/driver@0.3.3
  - @agentproto/provider-kit@0.4.7
  - @agentproto/tool@0.5.2

## 0.2.11

### Patch Changes

- Updated dependencies [ab367ec]
  - @agentproto/tool@0.5.1
  - @agentproto/code-brain@0.3.8
  - @agentproto/driver@0.3.2

## 0.2.10

### Patch Changes

- Updated dependencies [5b021a8]
  - @agentproto/tool@0.5.0
  - @agentproto/code-brain@0.3.7
  - @agentproto/driver@0.3.1

## 0.2.9

### Patch Changes

- Updated dependencies [a68d1d6]
- Updated dependencies [4243c75]
  - @agentproto/driver@0.3.0
  - @agentproto/tool@0.4.0
  - @agentproto/code-brain@0.3.6

## 0.2.8

### Patch Changes

- 88f2836: Weekly minor/patch dependency bumps across workspaces (@modelcontextprotocol/sdk 1.30.0 → 1.30.1, @anthropic-ai/claude-agent-sdk 0.3.282 → 0.3.283, turbo 2.10.12 → 2.11.5, @tauri-apps/* 2.12, @tanstack/react-query 5.104, e2b 2.51, @earendil-works/pi-tui 0.87, tsx 4.23.15, @types/vscode 1.138).
- Updated dependencies [88f2836]
  - @agentproto/provider-kit@0.4.6
  - @agentproto/driver@0.2.5
  - @agentproto/tool@0.3.2
  - @agentproto/code-brain@0.3.5

## 0.2.7

### Patch Changes

- Updated dependencies [cd00daa]
  - @agentproto/driver@0.2.4
  - @agentproto/code-brain@0.3.4

## 0.2.6

### Patch Changes

- Updated dependencies [f30c959]
  - @agentproto/provider-kit@0.4.5

## 0.2.5

### Patch Changes

- c27f0b8: Weekly minor/patch dependency bumps across workspaces (zod, @mastra/*, react, yaml, claude-agent-sdk, etc.).
- Updated dependencies [c27f0b8]
  - @agentproto/code-brain@0.3.3
  - @agentproto/driver@0.2.3
  - @agentproto/provider-kit@0.4.4
  - @agentproto/tool@0.3.1

## 0.2.4

### Patch Changes

- 2f37e7b: Bump third-party dependency versions (weekly deps update)
- Updated dependencies [2f37e7b]
- Updated dependencies [20ef731]
  - @agentproto/code-brain@0.3.2
  - @agentproto/driver@0.2.2
  - @agentproto/provider-kit@0.4.3
  - @agentproto/tool@0.3.0

## 0.2.3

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

- Updated dependencies [f0c51a7]
  - @agentproto/code-brain@0.3.1
  - @agentproto/driver@0.2.1
  - @agentproto/provider-kit@0.4.2
  - @agentproto/tool@0.2.2

## 0.2.2

### Patch Changes

- Updated dependencies [7e00adb]
  - @agentproto/code-brain@0.3.0

## 0.2.1

### Patch Changes

- c1399f3: Weekly dependency update: bump @modelcontextprotocol/sdk, @mastra/core and ecosystem packages, turbo, tsx, and React types to latest patch/minor versions within semver constraints.
- Updated dependencies [c1399f3]
  - @agentproto/provider-kit@0.4.1

## 0.2.0

### Minor Changes

- 622f1af: New adapter package implementing ICodeBrainProvider against live gbrain code-intelligence backend with local (docker exec) and remote (HTTP/bearer) transports, plus tracked gbrain runtime launcher and ask_codebase MCP server.

### Patch Changes

- Updated dependencies [831d4f5]
- Updated dependencies [5b10858]
- Updated dependencies [f3b54ad]
  - @agentproto/driver@0.2.0
  - @agentproto/code-brain@0.2.0
  - @agentproto/provider-kit@0.4.0
