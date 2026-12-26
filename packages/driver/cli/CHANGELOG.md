# @agentproto/driver-cli

## 0.4.1

### Patch Changes

- Updated dependencies [fae136d]
- Updated dependencies [16ee026]
  - @agentproto/driver@0.6.2
  - @agentproto/tool@0.9.4

## 0.4.0

### Minor Changes

- 53d74b9: A cli driver tool can take its input on stdin: `metadata.cli.input: stdin` on an `implements[]` entry writes the whole tool input to the child's stdin as one JSON document, then closes it, so an input larger than one command-line argument (about 128 KiB on Linux, `E2BIG`) still reaches the script. `argv` stays the default and is unchanged.

### Patch Changes

- Updated dependencies [c87d68b]
  - @agentproto/tool@0.9.3
  - @agentproto/driver@0.6.1

## 0.3.11

### Patch Changes

- b3dc64e: The variables the host sets for one call of an app tool (the call token, the calling session, the approval receipt, and the calling app with its proof) are reserved: a tool, a workflow tool step or an app service gets them only from the host, for that call. A value held by the daemon's own environment, by the secret store, by a secret declared under `requires.secrets` or `auth.state.env`, or by `sandbox.env.set` never reaches them; a reserved name declared as a required secret of a tool is an error that names it and shows no value. `@agentproto/driver` exports the list as `RESERVED_HOST_ENV`. When no app called, `AGENTPROTO_CALLER_APP_ID` and `AGENTPROTO_CALLER_APP_PROVED` are now absent for the provider's tools, and no longer empty.
- Updated dependencies [b3dc64e]
  - @agentproto/driver@0.6.0

## 0.3.10

### Patch Changes

- Updated dependencies [0831b96]
- Updated dependencies [2175136]
  - @agentproto/driver@0.5.0
  - @agentproto/tool@0.9.2

## 0.3.9

### Patch Changes

- Updated dependencies [878e09b]
  - @agentproto/driver@0.4.9

## 0.3.8

### Patch Changes

- Updated dependencies [f60fb39]
  - @agentproto/driver@0.4.8
  - @agentproto/tool@0.9.1

## 0.3.7

### Patch Changes

- 0223ee2: First release through npm trusted publishing (OIDC): published by the Release workflow without a stored npm token, with provenance. No code change.
- Updated dependencies [6bdfb6f]
- Updated dependencies [0223ee2]
  - @agentproto/tool@0.9.0
  - @agentproto/driver@0.4.7

## 0.3.6

### Patch Changes

- d4fc593: Weekly dependency refresh (minor-patch).
- Updated dependencies [d4fc593]
  - @agentproto/driver@0.4.6
  - @agentproto/tool@0.8.2

## 0.3.5

### Patch Changes

- @agentproto/driver@0.4.5
- @agentproto/tool@0.8.1

## 0.3.4

### Patch Changes

- Updated dependencies [da79225]
  - @agentproto/tool@0.8.0
  - @agentproto/driver@0.4.4

## 0.3.3

### Patch Changes

- Updated dependencies [48a0e38]
  - @agentproto/tool@0.7.0
  - @agentproto/driver@0.4.3

## 0.3.2

### Patch Changes

- a0ecdcb: `app_tool_call` (and `POST /apps/:appId/tool-call`) now hands an installed app's registered `dataDir` to its bundled CLI drivers as `AGENTPROTO_APP_DATA_DIR`, so a tool no longer falls back to `<app root>/data` when the app is installed from a worktree or another directory. The entry reaches the subprocess only if the driver lists the name in `sandbox.env.pass`, and it wins over the daemon's own variable. `runTool` gains an optional non-secret `hostEnv` (never a `${secrets.*}` source); no allowlist, approval tool or other environment changes.
- Updated dependencies [a0ecdcb]
  - @agentproto/driver@0.4.2

## 0.3.1

### Patch Changes

- @agentproto/driver@0.4.1
- @agentproto/tool@0.6.1

## 0.3.0

### Minor Changes

- c6e0daa: Export each package's AIP-70 registry spec id as `SPEC_NAME`, and make `check-names` flag registered packages that export none.
- c6e0daa: Export each package's AIP-70 registry spec id as `SPEC_NAME`, and make `check-names` flag registered packages that export no `SPEC_NAME`/`SPEC_ID` constant (mirrors `.changeset/e33-spec-name-constants.md`).

### Patch Changes

- 8d8c10c: Release and doc hygiene after the AIP-70 renames: fix remaining old package
  names and dead paths, add the missing harness and doctype READMEs, document
  the `inference-endpoint` command alongside its `llm-endpoint` alias, and
  classify the AIP-70 rename shims as archived in STATUS.md.
- Updated dependencies [d3dd524]
- Updated dependencies [5ab8114]
- Updated dependencies [5ab8114]
  - @agentproto/driver@0.4.0
  - @agentproto/tool@0.6.0

## 0.2.5

### Patch Changes

- 74f982c: Weekly dependency refresh (minor/patch within declared ranges) across the workspace. `@agentproto/runtime` moves to defuddle 0.19, which lifts a title-like `<h1>` into `title` instead of leading `text`, affecting `fetch_page`/`browser_extract_text` output.
- 74f982c: Weekly dependency refresh: minor/patch bumps within declared ranges across the workspace. `@agentproto/runtime` moves to defuddle 0.19 (GHSA-jg4p-g6xj-4qmf); `fetch_page`/`browser_extract_text` now return a title-like `<h1>` in `title` rather than repeating it at the top of `text`.
- Updated dependencies [74f982c]
- Updated dependencies [74f982c]
  - @agentproto/driver@0.3.3
  - @agentproto/tool@0.5.2

## 0.2.4

### Patch Changes

- Updated dependencies [ab367ec]
  - @agentproto/tool@0.5.1
  - @agentproto/driver@0.3.2

## 0.2.3

### Patch Changes

- Updated dependencies [5b021a8]
  - @agentproto/tool@0.5.0
  - @agentproto/driver@0.3.1

## 0.2.2

### Patch Changes

- Updated dependencies [a68d1d6]
- Updated dependencies [4243c75]
  - @agentproto/driver@0.3.0
  - @agentproto/tool@0.4.0

## 0.2.1

### Patch Changes

- 036c9df: Fix a `kind: cli` tool step (and `kind: gate` step) hanging forever when the
  subprocess leaves an orphaned grandchild holding its stdout/stderr pipe open
  (e.g. a headless-Chrome renderer helper reparented to pid 1) — completion now
  settles on the direct child's own `exit` instead of waiting on the stdio
  `close` event, with a short drain window only as a ceiling. Both subprocess
  runners spawn detached and kill the whole process group on abort/timeout, so
  an orphan doesn't survive a cancel either. `tool` and `gate` steps also gain
  their own `timeout_ms` (new exported `DEFAULT_STEP_TIMEOUT_MS`, new
  `ToolStep.timeoutMs` field), defaulting to 10 minutes when unset.
  - @agentproto/driver@0.2.5
  - @agentproto/tool@0.3.2

## 0.2.0

### Minor Changes

- d6d86b6: App-bundled kind:cli drivers spawn subprocesses with the app root as cwd, with metadata.cli.cwd override

### Patch Changes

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
