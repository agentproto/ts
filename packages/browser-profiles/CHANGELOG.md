# @agentproto/browser-profiles

## 0.2.18

### Patch Changes

- @agentproto/driver-browser@0.4.13

## 0.2.17

### Patch Changes

- Updated dependencies [39bc96b]
  - @agentproto/tool@0.9.5
  - @agentproto/driver-browser@0.4.12

## 0.2.16

### Patch Changes

- Updated dependencies [fae136d]
- Updated dependencies [16ee026]
  - @agentproto/tool@0.9.4
  - @agentproto/driver-browser@0.4.11

## 0.2.15

### Patch Changes

- Updated dependencies [c87d68b]
  - @agentproto/tool@0.9.3
  - @agentproto/driver-browser@0.4.10

## 0.2.14

### Patch Changes

- @agentproto/driver-browser@0.4.9
- @agentproto/tool@0.9.2

## 0.2.13

### Patch Changes

- @agentproto/driver-browser@0.4.8
- @agentproto/tool@0.9.1

## 0.2.12

### Patch Changes

- 0223ee2: First release through npm trusted publishing (OIDC): published by the Release workflow without a stored npm token, with provenance. No code change.
- Updated dependencies [6bdfb6f]
- Updated dependencies [0223ee2]
  - @agentproto/tool@0.9.0
  - @agentproto/driver-browser@0.4.7

## 0.2.11

### Patch Changes

- d4fc593: Weekly dependency refresh (minor-patch).
- Updated dependencies [d4fc593]
  - @agentproto/driver-browser@0.4.6
  - @agentproto/tool@0.8.2

## 0.2.10

### Patch Changes

- @agentproto/tool@0.8.1
- @agentproto/driver-browser@0.4.5

## 0.2.9

### Patch Changes

- Updated dependencies [da79225]
  - @agentproto/tool@0.8.0
  - @agentproto/driver-browser@0.4.4

## 0.2.8

### Patch Changes

- Updated dependencies [48a0e38]
  - @agentproto/tool@0.7.0
  - @agentproto/driver-browser@0.4.3

## 0.2.7

### Patch Changes

- 5b792bc: Remove private product and repository names from comments, docs, examples and tests.

  `@agentproto/auth` no longer ships a vendor provider: the `acmeAuthProvider`-style builtin export is removed and `BUILTIN_AUTH_PROVIDERS` is empty, so the registry starts empty. A host declares its own provider with `parseAuthProviderManifest` (or `defineAuthProvider`) and `registerAuthProvider`, which already existed. Breaking for code that imported the old export or looked the old id up without registering it.

  `@agentproto/role-catalog`: the legacy role map export is now `LEGACY_OPERATOR_ROLE_MAP`.

  `@agentproto/apps` (session-steward): new `extraClosableOrigins` input appended to the closable origin list in force. The generic default roots are `orchestrator` and `orchestrator:*`; a host that stamps its own root label adds it with `extraClosableOrigins`.

  The private Replicate fine-tune entry is dropped from the model catalog.
  - @agentproto/driver-browser@0.4.2
  - @agentproto/tool@0.6.1

## 0.2.6

### Patch Changes

- @agentproto/driver-browser@0.4.1
- @agentproto/tool@0.6.1

## 0.2.5

### Patch Changes

- Updated dependencies [c6e0daa]
- Updated dependencies [d3dd524]
- Updated dependencies [5ab8114]
- Updated dependencies [5ab8114]
- Updated dependencies [c6e0daa]
  - @agentproto/driver-browser@0.4.0
  - @agentproto/tool@0.6.0

## 0.2.4

### Patch Changes

- 74f982c: Weekly dependency refresh (minor/patch within declared ranges) across the workspace. `@agentproto/runtime` moves to defuddle 0.19, which lifts a title-like `<h1>` into `title` instead of leading `text`, affecting `fetch_page`/`browser_extract_text` output.
- 74f982c: Weekly dependency refresh: minor/patch bumps within declared ranges across the workspace. `@agentproto/runtime` moves to defuddle 0.19 (GHSA-jg4p-g6xj-4qmf); `fetch_page`/`browser_extract_text` now return a title-like `<h1>` in `title` rather than repeating it at the top of `text`.
- Updated dependencies [74f982c]
- Updated dependencies [74f982c]
  - @agentproto/driver-browser@0.3.1
  - @agentproto/tool@0.5.2

## 0.2.3

### Patch Changes

- Updated dependencies [350e966]
- Updated dependencies [350e966]
  - @agentproto/driver-browser@0.3.0

## 0.2.2

### Patch Changes

- Updated dependencies [ab367ec]
  - @agentproto/tool@0.5.1
  - @agentproto/driver-browser@0.2.2

## 0.2.1

### Patch Changes

- Updated dependencies [5b021a8]
  - @agentproto/tool@0.5.0
  - @agentproto/driver-browser@0.2.1

## 0.2.0

### Minor Changes

- a68d1d6: Publish the browser stack packages that consumer apps depend on. Camofox, Chrome and Chromium browser providers, the browser session/profile model, the BrowserDriver, and the embedded pairing-host library are now published to npm under their existing public versions; adapter-browser, browser-process, driver, secrets and workflow-runtime carry forward their current versions so dependent bumps resolve.

### Patch Changes

- Updated dependencies [a68d1d6]
- Updated dependencies [4243c75]
  - @agentproto/driver-browser@0.2.0
  - @agentproto/tool@0.4.0

## 0.1.0

### Minor Changes

- 439110f: Add consent, grants and a ledger to `@agentproto/browser-profiles`. Cookie import now needs explicit registrable domains (wildcards, bare TLDs, leading dots and empty lists throw typed errors), per-domain consent through an injected `prompt`, and a sink acknowledgement for remote sinks. Grants are scoped per paired device. Every grant, revoke, sink acknowledgement and agent denial is appended to a hash-chained `consent.jsonl` (file 0600, directory 0700) that never holds a cookie value. Revoke deletes the derived cookies and session state. `runDoctor` classifies a blocked Cookies db as missing Full Disk Access and names the binary, and only touches the Keychain on request. An agent surface can refresh and revoke but not grant, add a domain or change profile.

  `@agentproto/driver-browser`: `--full-profile` unlocks only with an active recorded full-profile grant (`FullProfileGrantProof`), and still never targets the default user-data-dir. `@agentproto/adapter-browser-chrome` and `@agentproto/adapter-browser-chromium` pass the proof through, and the chromium provider accepts a grant-backed `cookieSource`. `@agentproto/plugin-local-browser`: the profile clone now runs only after an explicit full-profile grant (`setup --full-profile`, plus `--yes` when non-interactive) and `revoke` deletes the clone.

- a09c448: Add `@agentproto/browser-profiles`: the public half of the browser session and profile model. Saveable session descriptors with zod schemas (descriptors written by earlier code load unchanged), Chrome `Local State` parsing and profile discovery, in-memory cookie reads from a synthetic or local Chrome user-data-dir, camofox tab reuse per `userId`, and three typed injection seams: `AuthSignalRegistry` (per-site "signed in" detectors, none built in), an optional `accountSwitcher` hook (default none), and a `SessionSource` registry (register, list, resolve by kind; an unknown kind throws `SessionSourceUnknownError`). Launching Chrome against a default profile stays refused by the kit (`browser:profile-refused`). `@agentproto/plugin-local-browser` now imports its `Local State` parsing from this package instead of keeping a second copy.

### Patch Changes

- Updated dependencies [439110f]
- Updated dependencies [f2678e0]
- Updated dependencies [0aa2d28]
- Updated dependencies [1f789a2]
  - @agentproto/driver-browser@0.1.0
  - @agentproto/tool@0.3.2
