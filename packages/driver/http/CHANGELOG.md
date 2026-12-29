# @agentproto/driver-http

## 0.4.0

### Minor Changes

- 4bb80b5: A tool call served by an HTTP driver is now bounded by a deadline the driver owns,
  and a call that reaches it says so.

  `runTool` arms a timer only when a ceiling is declared, and this driver declared
  none: it handed the call's `signal` to `fetch` and set no clock of its own. A
  server that accepted the connection and then never answered — or answered and
  stalled the body — held its caller (an app screen, a workflow step, an agent)
  forever. `web.search` and an `imported:` tool behind a home-grown HTTP driver both
  reach that path with no `timeout_ms`.

  - New `DEFAULT_HTTP_CALL_TIMEOUT_MS`, the documented default AIP-53's "Call
    timeout" asks a host to have. It sits at 30 minutes for the reason
    `@agentproto/driver-cli` gives: this driver cannot see the work behind a call
    nobody bounded, so a short default would cut a healthy call with no way for its
    author to have asked for more. It matches the CLI driver's default, so a tool
    reads the same ceiling whichever driver serves it.
  - One call gets one deadline: the `deadlineMs` `runTool` computed when a ceiling
    was declared, else the driver's own `timeout_override_ms` (AIP-30), else the
    constant. At the deadline the request is aborted through its signal, and the call
    rejects with an `HttpDriverError` of code `timeout` naming the tool, the delay,
    what the request was doing when it was stopped (waiting for a server that had not
    answered, or reading the body of its `HTTP <status>` answer), and the
    `timeout_ms` declaration that lifts the ceiling. The same shape the CLI driver
    reports.
  - A caller's cancel is still a cancel: the caller's signal wins the race and is
    never reported as a timeout.

### Patch Changes

- Updated dependencies [39bc96b]
- Updated dependencies [17ba0d3]
  - @agentproto/driver@0.7.0
  - @agentproto/tool@0.9.5

## 0.3.9

### Patch Changes

- Updated dependencies [fae136d]
- Updated dependencies [16ee026]
  - @agentproto/driver@0.6.2
  - @agentproto/tool@0.9.4

## 0.3.8

### Patch Changes

- Updated dependencies [c87d68b]
  - @agentproto/tool@0.9.3
  - @agentproto/driver@0.6.1

## 0.3.7

### Patch Changes

- Updated dependencies [b3dc64e]
  - @agentproto/driver@0.6.0

## 0.3.6

### Patch Changes

- Updated dependencies [0831b96]
- Updated dependencies [2175136]
  - @agentproto/driver@0.5.0
  - @agentproto/tool@0.9.2

## 0.3.5

### Patch Changes

- Updated dependencies [878e09b]
  - @agentproto/driver@0.4.9

## 0.3.4

### Patch Changes

- Updated dependencies [f60fb39]
  - @agentproto/driver@0.4.8
  - @agentproto/tool@0.9.1

## 0.3.3

### Patch Changes

- 0223ee2: First release through npm trusted publishing (OIDC): published by the Release workflow without a stored npm token, with provenance. No code change.
- Updated dependencies [6bdfb6f]
- Updated dependencies [0223ee2]
  - @agentproto/tool@0.9.0
  - @agentproto/driver@0.4.7

## 0.3.2

### Patch Changes

- d4fc593: Weekly dependency refresh (minor-patch).
- Updated dependencies [d4fc593]
  - @agentproto/driver@0.4.6
  - @agentproto/tool@0.8.2

## 0.3.1

### Patch Changes

- @agentproto/driver@0.4.5
- @agentproto/tool@0.8.1

## 0.3.0

### Minor Changes

- 8168760: Harden `@agentproto/driver-http` with endpoint path interpolation (with traversal/origin guards), snake_case fallback normalization for `metadata.http`, prototype-pollution guards in `extractResponse`, secret redaction in HTTP error excerpts, and a `safeHttpCollector` driver wrapper enforcing GET-only, lexical + DNS anti-SSRF checks, `redirect: "error"`, streaming response size cap, timeout, JSON content-type checks, and single-source auth header composition.

### Patch Changes

- Updated dependencies [da79225]
  - @agentproto/tool@0.8.0
  - @agentproto/driver@0.4.4

## 0.2.3

### Patch Changes

- Updated dependencies [48a0e38]
  - @agentproto/tool@0.7.0
  - @agentproto/driver@0.4.3

## 0.2.2

### Patch Changes

- Updated dependencies [a0ecdcb]
  - @agentproto/driver@0.4.2

## 0.2.1

### Patch Changes

- @agentproto/driver@0.4.1
- @agentproto/tool@0.6.1

## 0.2.0

### Minor Changes

- c6e0daa: Export each package's AIP-70 registry spec id as `SPEC_NAME`, and make `check-names` flag registered packages that export none.
- c6e0daa: Export each package's AIP-70 registry spec id as `SPEC_NAME`, and make `check-names` flag registered packages that export no `SPEC_NAME`/`SPEC_ID` constant (mirrors `.changeset/e33-spec-name-constants.md`).

### Patch Changes

- Updated dependencies [d3dd524]
- Updated dependencies [5ab8114]
- Updated dependencies [5ab8114]
  - @agentproto/driver@0.4.0
  - @agentproto/tool@0.6.0

## 0.1.13

### Patch Changes

- 74f982c: Weekly dependency refresh (minor/patch within declared ranges) across the workspace. `@agentproto/runtime` moves to defuddle 0.19, which lifts a title-like `<h1>` into `title` instead of leading `text`, affecting `fetch_page`/`browser_extract_text` output.
- 74f982c: Weekly dependency refresh: minor/patch bumps within declared ranges across the workspace. `@agentproto/runtime` moves to defuddle 0.19 (GHSA-jg4p-g6xj-4qmf); `fetch_page`/`browser_extract_text` now return a title-like `<h1>` in `title` rather than repeating it at the top of `text`.
- Updated dependencies [74f982c]
- Updated dependencies [74f982c]
  - @agentproto/driver@0.3.3
  - @agentproto/tool@0.5.2

## 0.1.12

### Patch Changes

- Updated dependencies [ab367ec]
  - @agentproto/tool@0.5.1
  - @agentproto/driver@0.3.2

## 0.1.11

### Patch Changes

- Updated dependencies [5b021a8]
  - @agentproto/tool@0.5.0
  - @agentproto/driver@0.3.1

## 0.1.10

### Patch Changes

- Updated dependencies [a68d1d6]
- Updated dependencies [4243c75]
  - @agentproto/driver@0.3.0
  - @agentproto/tool@0.4.0

## 0.1.9

### Patch Changes

- @agentproto/driver@0.2.5
- @agentproto/tool@0.3.2

## 0.1.8

### Patch Changes

- cd00daa: Apps may now bundle their own AIP-14 `TOOL.md` contracts and AIP-30 `DRIVER.md` implementations (`kind: cli`/`http`) under `.agentproto/tools/<id>/TOOL.md` and `.agentproto/drivers/<id>/DRIVER.md`. `loadAppHandle` (app-kit) discovers and loads them; the runtime's `compileWorkflow` seam merges an app's own tools/drivers over the daemon passthrough registry for every `WORKFLOW.md` `tool` step it owns, with an app tool id winning over a daemon tool of the same id. `driver` gains `driverDefinitionFromManifest`, factored out of `driverFromManifest` so kind-specific sugars can build from a DRIVER.md manifest directly. `driver-http`'s non-2xx errors now include a body excerpt, not just the status code.
- Updated dependencies [cd00daa]
  - @agentproto/driver@0.2.4

## 0.1.7

### Patch Changes

- c27f0b8: Weekly minor/patch dependency bumps across workspaces (zod, @mastra/*, react, yaml, claude-agent-sdk, etc.).
- Updated dependencies [c27f0b8]
  - @agentproto/driver@0.2.3
  - @agentproto/tool@0.3.1

## 0.1.6

### Patch Changes

- 2f37e7b: Bump third-party dependency versions (weekly deps update)
- Updated dependencies [2f37e7b]
- Updated dependencies [20ef731]
  - @agentproto/driver@0.2.2
  - @agentproto/tool@0.3.0

## 0.1.5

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
  - @agentproto/driver@0.2.1
  - @agentproto/tool@0.2.2

## 0.1.4

### Patch Changes

- Updated dependencies [831d4f5]
  - @agentproto/driver@0.2.0

## 0.1.3

### Patch Changes

- 7b53b8c: Relicense all packages from MIT to Apache-2.0
- Updated dependencies [7b53b8c]
  - @agentproto/driver@0.1.3
  - @agentproto/tool@0.2.1

## 0.1.2

### Patch Changes

- Updated dependencies [78ac79e]
- Updated dependencies [dc870cf]
- Updated dependencies [2186e9e]
  - @agentproto/tool@0.2.0
  - @agentproto/driver@0.1.2

## 0.1.1

### Patch Changes

- Updated dependencies [1fc1750]
- Updated dependencies [1fc1750]
  - @agentproto/driver@0.1.1
  - @agentproto/tool@0.1.1

## 0.1.0

### Patch Changes

- Updated dependencies [44192c9]
  - @agentproto/driver@0.1.0
  - @agentproto/tool@0.1.0
