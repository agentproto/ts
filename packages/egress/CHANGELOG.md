# @agentproto/egress

## 0.1.36

### Patch Changes

- @agentproto/secrets@2.7.1

## 0.1.35

### Patch Changes

- Updated dependencies [02533bd]
- Updated dependencies [86a79f0]
  - @agentproto/secrets@2.7.0

## 0.1.34

### Patch Changes

- Updated dependencies [fae136d]
- Updated dependencies [16ee026]
  - @agentproto/secrets@2.6.4

## 0.1.33

### Patch Changes

- @agentproto/secrets@2.6.3

## 0.1.32

### Patch Changes

- @agentproto/secrets@2.6.2

## 0.1.31

### Patch Changes

- @agentproto/secrets@2.6.1

## 0.1.30

### Patch Changes

- Updated dependencies [5afa66e]
  - @agentproto/secrets@2.6.0

## 0.1.29

### Patch Changes

- Updated dependencies [386d931]
  - @agentproto/secrets@2.5.1

## 0.1.28

### Patch Changes

- ba7ad47: Docs: sync `@agentproto/egress` and `@agentproto/secrets` READMEs with the released API surface — `proxyEgressRequest`'s `intendedProviders` / `locations` / `requireIntendedProviders` / `onDenied` hardening options and their error codes, the `secrets/v2` schema, the `@agentproto/secrets/broker` subpath, and `EgressSubstituteExposure.intendedProviders`.
- Updated dependencies [63a5f77]
- Updated dependencies [ba7ad47]
  - @agentproto/secrets@2.5.0

## 0.1.27

### Patch Changes

- 72d4849: `proxyEgressRequest` accepts a `locations` lookup: a placeholder found in a header the secret did not declare, or more than once in the request, is refused (`location_not_allowed` / `too_many_occurrences`) before any value is resolved. Secrets that declare no locations keep the legacy behavior.
- 4615d68: Enforce `intendedProviders` at the egress proxy: `proxyEgressRequest` accepts an `intendedProviders` lookup and refuses (fail-closed, `provider_not_allowed`, name-only audit via `onDenied`) a placeholder aimed at an upstream the secret is not bound to. Secrets declaring no providers keep the legacy permissive behavior unless `requireIntendedProviders` is set.
- Updated dependencies [4615d68]
- Updated dependencies [56b04d6]
  - @agentproto/secrets@2.4.0

## 0.1.26

### Patch Changes

- @agentproto/secrets@2.3.2

## 0.1.25

### Patch Changes

- 0223ee2: First release through npm trusted publishing (OIDC): published by the Release workflow without a stored npm token, with provenance. No code change.
- Updated dependencies [0223ee2]
  - @agentproto/secrets@2.3.1

## 0.1.24

### Patch Changes

- d4fc593: Weekly dependency refresh (minor-patch).
- Updated dependencies [84d8f26]
- Updated dependencies [d4fc593]
  - @agentproto/secrets@2.3.0

## 0.1.23

### Patch Changes

- @agentproto/secrets@2.2.4

## 0.1.22

### Patch Changes

- @agentproto/secrets@2.2.3

## 0.1.21

### Patch Changes

- 5b792bc: Remove private product and repository names from comments, docs, examples and tests.

  `@agentproto/auth` no longer ships a vendor provider: the `acmeAuthProvider`-style builtin export is removed and `BUILTIN_AUTH_PROVIDERS` is empty, so the registry starts empty. A host declares its own provider with `parseAuthProviderManifest` (or `defineAuthProvider`) and `registerAuthProvider`, which already existed. Breaking for code that imported the old export or looked the old id up without registering it.

  `@agentproto/role-catalog`: the legacy role map export is now `LEGACY_OPERATOR_ROLE_MAP`.

  `@agentproto/apps` (session-steward): new `extraClosableOrigins` input appended to the closable origin list in force. The generic default roots are `orchestrator` and `orchestrator:*`; a host that stamps its own root label adds it with `extraClosableOrigins`.

  The private Replicate fine-tune entry is dropped from the model catalog.

- Updated dependencies [5b792bc]
  - @agentproto/secrets@2.2.2

## 0.1.20

### Patch Changes

- @agentproto/secrets@2.2.1

## 0.1.19

### Patch Changes

- Updated dependencies [d3dd524]
- Updated dependencies [5ab8114]
- Updated dependencies [5ab8114]
  - @agentproto/secrets@2.2.0

## 0.1.18

### Patch Changes

- 74f982c: Weekly dependency refresh (minor/patch within declared ranges) across the workspace. `@agentproto/runtime` moves to defuddle 0.19, which lifts a title-like `<h1>` into `title` instead of leading `text`, affecting `fetch_page`/`browser_extract_text` output.
- 74f982c: Weekly dependency refresh: minor/patch bumps within declared ranges across the workspace. `@agentproto/runtime` moves to defuddle 0.19 (GHSA-jg4p-g6xj-4qmf); `fetch_page`/`browser_extract_text` now return a title-like `<h1>` in `title` rather than repeating it at the top of `text`.
- Updated dependencies [74f982c]
- Updated dependencies [74f982c]
  - @agentproto/secrets@2.1.1

## 0.1.17

### Patch Changes

- Updated dependencies [bb711b8]
- Updated dependencies [bb711b8]
  - @agentproto/secrets@2.1.0

## 0.1.16

### Patch Changes

- Updated dependencies [24f1cf5]
  - @agentproto/secrets@2.0.2

## 0.1.15

### Patch Changes

- @agentproto/secrets@2.0.1

## 0.1.14

### Patch Changes

- Updated dependencies [fdaaf7d]
- Updated dependencies [fdaaf7d]
  - @agentproto/secrets@2.0.0

## 0.1.13

### Patch Changes

- Updated dependencies [38b5538]
- Updated dependencies [5787677]
  - @agentproto/secrets@1.3.0

## 0.1.12

### Patch Changes

- @agentproto/secrets@1.2.1

## 0.1.11

### Patch Changes

- Updated dependencies [a68d1d6]
  - @agentproto/secrets@1.2.0

## 0.1.10

### Patch Changes

- @agentproto/secrets@1.1.1

## 0.1.9

### Patch Changes

- Updated dependencies [332aebf]
  - @agentproto/secrets@1.1.0

## 0.1.8

### Patch Changes

- Updated dependencies [476b1ca]
- Updated dependencies [f70d919]
- Updated dependencies [5f0f9d1]
- Updated dependencies [ef9f57e]
  - @agentproto/secrets@1.0.0

## 0.1.7

### Patch Changes

- Updated dependencies [c27f0b8]
  - @agentproto/secrets@0.2.6

## 0.1.6

### Patch Changes

- 2f37e7b: Bump third-party dependency versions (weekly deps update)
- Updated dependencies [2f37e7b]
  - @agentproto/secrets@0.2.5

## 0.1.5

### Patch Changes

- Updated dependencies [f0c51a7]
  - @agentproto/secrets@0.2.4

## 0.1.4

### Patch Changes

- Updated dependencies [76f2c78]
- Updated dependencies [e3ad769]
  - @agentproto/secrets@0.2.3

## 0.1.3

### Patch Changes

- @agentproto/secrets@0.2.2

## 0.1.2

### Patch Changes

- @agentproto/secrets@0.2.1

## 0.1.1

### Patch Changes

- 7b53b8c: Relicense all packages from MIT to Apache-2.0
- Updated dependencies [7b53b8c]
- Updated dependencies [6d4aa4b]
- Updated dependencies [60792f1]
- Updated dependencies [8a4d5d5]
- Updated dependencies [3639abd]
  - @agentproto/secrets@0.2.0

## 0.1.0

### Patch Changes

- Updated dependencies [fe13f4e]
- Updated dependencies [829a6c0]
- Updated dependencies [e94757d]
  - @agentproto/secrets@0.1.0
