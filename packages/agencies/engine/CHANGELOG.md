# @agentproto/agencies-engine

## 0.1.29

### Patch Changes

- Updated dependencies [16ed37d]
- Updated dependencies [f2674b9]
- Updated dependencies [578aba9]
  - @agentproto/governance@1.0.6
  - @agentproto/manifest@0.6.0
  - @agentproto/governance-engine@1.0.14
  - @agentproto/agencies@1.0.6

## 0.1.28

### Patch Changes

- 16ee026: Read and write front matter through the shared YAML-only reader: `@agentproto/doctype/front-matter` (re-exported as `@agentproto/manifest/front-matter`). A header in another language is refused with an error. Generated packages from `scaffold-aip` use it too.
- Updated dependencies [fae136d]
- Updated dependencies [16ee026]
- Updated dependencies [470041a]
  - @agentproto/governance@1.0.5
  - @agentproto/agencies@1.0.5
  - @agentproto/manifest@0.5.0
  - @agentproto/governance-engine@1.0.13

## 0.1.27

### Patch Changes

- @agentproto/governance-engine@1.0.12

## 0.1.26

### Patch Changes

- @agentproto/governance-engine@1.0.11

## 0.1.25

### Patch Changes

- @agentproto/governance-engine@1.0.10
- @agentproto/governance@1.0.4
- @agentproto/agencies@1.0.4

## 0.1.24

### Patch Changes

- @agentproto/governance-engine@1.0.9

## 0.1.23

### Patch Changes

- @agentproto/governance-engine@1.0.8

## 0.1.22

### Patch Changes

- 0223ee2: First release through npm trusted publishing (OIDC): published by the Release workflow without a stored npm token, with provenance. No code change.
- Updated dependencies [0223ee2]
  - @agentproto/agencies@1.0.3
  - @agentproto/governance@1.0.3
  - @agentproto/governance-engine@1.0.7

## 0.1.21

### Patch Changes

- d4fc593: Weekly dependency refresh (minor-patch).
- Updated dependencies [d4fc593]
  - @agentproto/agencies@1.0.2
  - @agentproto/governance@1.0.2
  - @agentproto/governance-engine@1.0.6

## 0.1.20

### Patch Changes

- @agentproto/governance-engine@1.0.5

## 0.1.19

### Patch Changes

- @agentproto/governance-engine@1.0.4

## 0.1.18

### Patch Changes

- @agentproto/governance-engine@1.0.3

## 0.1.17

### Patch Changes

- 5b792bc: Remove private product and repository names from comments, docs, examples and tests.

  `@agentproto/auth` no longer ships a vendor provider: the `acmeAuthProvider`-style builtin export is removed and `BUILTIN_AUTH_PROVIDERS` is empty, so the registry starts empty. A host declares its own provider with `parseAuthProviderManifest` (or `defineAuthProvider`) and `registerAuthProvider`, which already existed. Breaking for code that imported the old export or looked the old id up without registering it.

  `@agentproto/role-catalog`: the legacy role map export is now `LEGACY_OPERATOR_ROLE_MAP`.

  `@agentproto/apps` (session-steward): new `extraClosableOrigins` input appended to the closable origin list in force. The generic default roots are `orchestrator` and `orchestrator:*`; a host that stamps its own root label adds it with `extraClosableOrigins`.

  The private Replicate fine-tune entry is dropped from the model catalog.

- Updated dependencies [5b792bc]
  - @agentproto/governance@1.0.1
  - @agentproto/agencies@1.0.1
  - @agentproto/governance-engine@1.0.2

## 0.1.16

### Patch Changes

- @agentproto/governance-engine@1.0.1

## 0.1.15

### Patch Changes

- Updated dependencies [e301b84]
- Updated dependencies [e301b84]
- Updated dependencies [e301b84]
- Updated dependencies [e301b84]
  - @agentproto/agencies@1.0.0
  - @agentproto/governance-engine@1.0.0
  - @agentproto/governance@1.0.0

## 0.1.14

### Patch Changes

- Updated dependencies [16d10ed]
- Updated dependencies [6b78431]
- Updated dependencies [9fbf379]
- Updated dependencies [5ab8114]
- Updated dependencies [5ab8114]
  - @agentproto/agencies@0.2.0
  - @agentproto/governance@0.2.0
  - @agentproto/governance-engine@0.2.0

## 0.1.13

### Patch Changes

- 74f982c: Weekly dependency refresh (minor/patch within declared ranges) across the workspace. `@agentproto/runtime` moves to defuddle 0.19, which lifts a title-like `<h1>` into `title` instead of leading `text`, affecting `fetch_page`/`browser_extract_text` output.
- 74f982c: Weekly dependency refresh: minor/patch bumps within declared ranges across the workspace. `@agentproto/runtime` moves to defuddle 0.19 (GHSA-jg4p-g6xj-4qmf); `fetch_page`/`browser_extract_text` now return a title-like `<h1>` in `title` rather than repeating it at the top of `text`.
- Updated dependencies [74f982c]
- Updated dependencies [74f982c]
  - @agentproto/agencies@0.1.6
  - @agentproto/governance@0.1.6
  - @agentproto/governance-engine@0.1.13

## 0.1.12

### Patch Changes

- @agentproto/governance-engine@0.1.12

## 0.1.11

### Patch Changes

- @agentproto/governance-engine@0.1.11

## 0.1.10

### Patch Changes

- @agentproto/governance-engine@0.1.10

## 0.1.9

### Patch Changes

- @agentproto/governance@0.1.5
- @agentproto/governance-engine@0.1.9
- @agentproto/agencies@0.1.5

## 0.1.8

### Patch Changes

- @agentproto/governance-engine@0.1.8

## 0.1.7

### Patch Changes

- Updated dependencies [c27f0b8]
  - @agentproto/agencies@0.1.4
  - @agentproto/governance@0.1.4
  - @agentproto/governance-engine@0.1.7

## 0.1.6

### Patch Changes

- 2f37e7b: Bump third-party dependency versions (weekly deps update)
- Updated dependencies [2f37e7b]
  - @agentproto/agencies@0.1.3
  - @agentproto/governance@0.1.3
  - @agentproto/governance-engine@0.1.6

## 0.1.5

### Patch Changes

- Updated dependencies [f0c51a7]
  - @agentproto/agencies@0.1.2
  - @agentproto/governance@0.1.2
  - @agentproto/governance-engine@0.1.5

## 0.1.4

### Patch Changes

- Updated dependencies [04aedad]
  - @agentproto/agencies@0.1.1
  - @agentproto/governance@0.1.1
  - @agentproto/governance-engine@0.1.4

## 0.1.3

### Patch Changes

- 7b53b8c: Relicense all packages from MIT to Apache-2.0
- Updated dependencies [7b53b8c]
  - @agentproto/agencies@0.1.0
  - @agentproto/governance@0.1.0
  - @agentproto/governance-engine@0.1.3

## 0.1.2

### Patch Changes

- @agentproto/governance-engine@0.1.2

## 0.1.1

### Patch Changes

- @agentproto/governance-engine@0.1.1

## 0.1.0

### Patch Changes

- @agentproto/governance-engine@0.1.0
