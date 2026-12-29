# @agentproto/knowledge-cascade

## 0.2.21

### Patch Changes

- @agentproto/corpus@1.0.12

## 0.2.20

### Patch Changes

- Updated dependencies [16ee026]
  - @agentproto/corpus@1.0.11

## 0.2.19

### Patch Changes

- @agentproto/corpus@1.0.10

## 0.2.18

### Patch Changes

- @agentproto/corpus@1.0.9

## 0.2.17

### Patch Changes

- @agentproto/corpus@1.0.8

## 0.2.16

### Patch Changes

- Updated dependencies [f60fb39]
  - @agentproto/corpus@1.0.7

## 0.2.15

### Patch Changes

- 0223ee2: First release through npm trusted publishing (OIDC): published by the Release workflow without a stored npm token, with provenance. No code change.
- Updated dependencies [0223ee2]
  - @agentproto/corpus@1.0.6

## 0.2.14

### Patch Changes

- d4fc593: Weekly dependency refresh (minor-patch).
- Updated dependencies [6693b03]
- Updated dependencies [d4fc593]
  - @agentproto/corpus@1.0.5

## 0.2.13

### Patch Changes

- @agentproto/corpus@1.0.4

## 0.2.12

### Patch Changes

- @agentproto/corpus@1.0.3

## 0.2.11

### Patch Changes

- 5b792bc: Remove private product and repository names from comments, docs, examples and tests.

  `@agentproto/auth` no longer ships a vendor provider: the `acmeAuthProvider`-style builtin export is removed and `BUILTIN_AUTH_PROVIDERS` is empty, so the registry starts empty. A host declares its own provider with `parseAuthProviderManifest` (or `defineAuthProvider`) and `registerAuthProvider`, which already existed. Breaking for code that imported the old export or looked the old id up without registering it.

  `@agentproto/role-catalog`: the legacy role map export is now `LEGACY_OPERATOR_ROLE_MAP`.

  `@agentproto/apps` (session-steward): new `extraClosableOrigins` input appended to the closable origin list in force. The generic default roots are `orchestrator` and `orchestrator:*`; a host that stamps its own root label adds it with `extraClosableOrigins`.

  The private Replicate fine-tune entry is dropped from the model catalog.

- Updated dependencies [5b792bc]
  - @agentproto/corpus@1.0.2

## 0.2.10

### Patch Changes

- @agentproto/corpus@1.0.1

## 0.2.9

### Patch Changes

- Updated dependencies [b67f58e]
- Updated dependencies [e301b84]
- Updated dependencies [e301b84]
  - @agentproto/corpus@1.0.0

## 0.2.8

### Patch Changes

- Updated dependencies [8aa0aeb]
  - @agentproto/corpus@0.9.0

## 0.2.7

### Patch Changes

- @agentproto/corpus@0.8.4

## 0.2.6

### Patch Changes

- 74f982c: Weekly dependency refresh (minor/patch within declared ranges) across the workspace. `@agentproto/runtime` moves to defuddle 0.19, which lifts a title-like `<h1>` into `title` instead of leading `text`, affecting `fetch_page`/`browser_extract_text` output.
- 74f982c: Weekly dependency refresh: minor/patch bumps within declared ranges across the workspace. `@agentproto/runtime` moves to defuddle 0.19 (GHSA-jg4p-g6xj-4qmf); `fetch_page`/`browser_extract_text` now return a title-like `<h1>` in `title` rather than repeating it at the top of `text`.
- Updated dependencies [74f982c]
- Updated dependencies [74f982c]
  - @agentproto/corpus@0.8.3

## 0.2.5

### Patch Changes

- Updated dependencies [aa5e4bd]
- Updated dependencies [e8fc640]
  - @agentproto/corpus@0.8.2

## 0.2.4

### Patch Changes

- @agentproto/corpus@0.8.1

## 0.2.3

### Patch Changes

- Updated dependencies [c27f0b8]
- Updated dependencies [f94b632]
  - @agentproto/corpus@0.8.0

## 0.2.2

### Patch Changes

- @agentproto/corpus@0.7.3

## 0.2.1

### Patch Changes

- 2f37e7b: Bump third-party dependency versions (weekly deps update)
- Updated dependencies [2f37e7b]
  - @agentproto/corpus@0.7.2

## 0.2.0

### Minor Changes

- 4210682: New library for composing file layers with override/extend/whiteout semantics. Provides `DiskFs` (node:fs-backed FsPort), `packFs` (read-only pack wrapper), and `mountCascade` (layer composition) for standalone apps and services to mount a global knowledge pack shadowed by per-scope overrides.

### Patch Changes

- Updated dependencies [f9e21fd]
  - @agentproto/corpus@0.7.1
