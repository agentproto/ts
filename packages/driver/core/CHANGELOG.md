# @agentproto/driver

## 0.7.0

### Minor Changes

- 39bc96b: A tool call served by a CLI driver is now bounded by a deadline the driver owns,
  and a call that reaches it says so.

  A bundled tool runs through its DRIVER.md's CLI driver, which had no deadline of
  its own: `runTool` aborted the signal at the tool contract's `timeout_ms` (30 s
  by default) and the driver answered with the stopped child's exit code, so the
  caller read `exit code 1` — not the tool, not the delay, not the child's last
  words. A provider that never watched its signal could hold its caller forever,
  since `runTool` awaited the dispatch without racing the abort.

  - `@agentproto/driver-cli`: new `DEFAULT_CLI_CALL_TIMEOUT_MS`, the documented
    default AIP-53's "Call timeout" asks a host to have. It sits at 30 minutes
    rather than at the spec's minute floor because the driver cannot see the work
    behind a call nobody bounded: bundled tools, tools `create_tool` generates and
    third-party tools all arrive with no `timeout_ms`, a bundled id may not declare
    one in its APP.md (AIP-53 reserves that field for `imported:` ids), and
    `timeout_override_ms` may only narrow (AIP-30). A shorter default would cut an
    install, a build, a download or an index whose author had no way to ask for
    more; a tool that knows its own duration narrows or widens it with `timeout_ms`,
    and that declaration wins. One call gets one deadline — the one `runTool`
    computes and hands over as `deadlineMs`, or the driver's own
    `timeoutOverrideMs`, or the constant. At the deadline the whole process group is
    stopped (SIGTERM, then SIGKILL for a survivor) and the call rejects with a
    `CliDriverError` of code `timeout` naming the tool, the delay, the child's last
    few lines of output, and the declaration that lifts the ceiling.
  - `@agentproto/driver`: `runTool` enforces the ceiling itself instead of
    trusting the provider to honour its abort — a provider that ignores the signal
    still answers its caller with `tool '<id>' timed out after <ms> ms`. **A ceiling
    applies only when one is declared** (contract, implementation, driver, or the
    host's per-call `timeoutMs`); an undeclared one is not a bound, so a provider
    whose work legitimately runs long — a search, a download, a provision, a card
    waiting on a person — is not cut by a default nobody asked for. New optional
    `timeoutMs` on `runTool` and `deadlineMs` on `ExecuteArgs`.
    `timeout_override_ms` now narrows the contract ceiling instead of replacing it,
    as AIP-30 states.
  - `@agentproto/tool`: `defineTool` no longer invents a 30 s ceiling;
    `ToolHandle.timeoutMs` is `undefined` unless the author declared one. The
    field's meaning is unchanged for contracts that do declare it.
  - `@agentproto/runtime`: an app's bundled tool call that may detach into a
    background job keeps the raised ceiling a detachable call gets everywhere else,
    instead of being cut at its contract's `timeout_ms` once nobody waits on it.
  - `@agentproto/worktree`: `worktree.provision`, `worktree.run-gate`,
    `worktree.run-script` and `worktree.start-service` now declare a 30-minute
    ceiling instead of inheriting the tool contract's 30-second default, which a
    provisioning that waits five minutes in the scheduler queue and then installs
    could never meet once `runTool` enforced its own ceiling.
  - `@agentproto/apps`: `mailtriage.rules.get` and `mailtriage.run.list` — the two
    reads a screen waits on — declare a 30-second ceiling instead of taking the
    driver's long default, so a stuck read answers quickly while the default stays
    permissive for work nobody described.

### Patch Changes

- 17ba0d3: Resolver failures now name the driver and why it was rejected. A pinned driver that cannot be used says whether it was not among the candidates or the phase and reason that filtered it; a call with no route names the tool and each rejected driver with its phase and reason, using policy or region wording when those filters caused the failure. Error codes and the `rejected` list are unchanged.
- Updated dependencies [39bc96b]
- Updated dependencies [f2674b9]
- Updated dependencies [578aba9]
  - @agentproto/tool@0.9.5
  - @agentproto/manifest@0.6.0

## 0.6.2

### Patch Changes

- fae136d: Remove the unused `gray-matter` dependency from packages that no longer import it. No behavior change.
- 16ee026: Read and write front matter through the shared YAML-only reader: `@agentproto/doctype/front-matter` (re-exported as `@agentproto/manifest/front-matter`). A header in another language is refused with an error. Generated packages from `scaffold-aip` use it too.
- Updated dependencies [fae136d]
- Updated dependencies [16ee026]
- Updated dependencies [470041a]
  - @agentproto/tool@0.9.4
  - @agentproto/doctype@0.4.0
  - @agentproto/manifest@0.5.0

## 0.6.1

### Patch Changes

- Updated dependencies [c87d68b]
  - @agentproto/tool@0.9.3

## 0.6.0

### Minor Changes

- b3dc64e: The variables the host sets for one call of an app tool (the call token, the calling session, the approval receipt, and the calling app with its proof) are reserved: a tool, a workflow tool step or an app service gets them only from the host, for that call. A value held by the daemon's own environment, by the secret store, by a secret declared under `requires.secrets` or `auth.state.env`, or by `sandbox.env.set` never reaches them; a reserved name declared as a required secret of a tool is an error that names it and shows no value. `@agentproto/driver` exports the list as `RESERVED_HOST_ENV`. When no app called, `AGENTPROTO_CALLER_APP_ID` and `AGENTPROTO_CALLER_APP_PROVED` are now absent for the provider's tools, and no longer empty.

## 0.5.0

### Minor Changes

- 2175136: Support AIP-53 published data types and host-managed storage bindings. Validate bundled schemas and migration paths offline, and resolve storage for services and explicitly granted tool handlers.

### Patch Changes

- 0831b96: Preserve full auth config when loading driver manifests and enforce delegated-answer checks for workflow suspend/escalate resolutions.
- Updated dependencies [7e75691]
  - @agentproto/doctype@0.3.0
  - @agentproto/manifest@0.4.1
  - @agentproto/tool@0.9.2

## 0.4.9

### Patch Changes

- 878e09b: Resolve the secrets an installed app's bundled tools need from a stored source (the credential store, keychain by default) before the daemon environment, for `app_tool_call`, exposed tools and workflow `tool` steps. A name is read from the store only when the app lists it under `requires.secrets` and the driver asks for it through `auth.state.env`; a caller-supplied secret wins per name. A declared name with no value fails the call with an error naming the app and the slug, and an unavailable store reads as empty. Each resolution appends an audit line (app, slug, source, truncated value hash) to `logs/app-secrets-audit.jsonl`. Reading `process.env` stays on by default for compatibility, declared or not, is audited as `source: env` and warns once per app and name; `AGENTPROTO_APP_SECRETS_ENV_FALLBACK=0` turns every environment read off, including the driver wrapper's own. An installed app can name any daemon environment variable, which is why those reads are audited and can be switched off. A driver loaded from a DRIVER.md now carries its `auth` block on the handle.

## 0.4.8

### Patch Changes

- f60fb39: Remove stale `eslint-disable` comments. No linter is configured in this repo; behaviour is unchanged.
- Updated dependencies [386d931]
- Updated dependencies [f60fb39]
  - @agentproto/manifest@0.4.0
  - @agentproto/tool@0.9.1

## 0.4.7

### Patch Changes

- 0223ee2: First release through npm trusted publishing (OIDC): published by the Release workflow without a stored npm token, with provenance. No code change.
- Updated dependencies [6bdfb6f]
- Updated dependencies [0223ee2]
  - @agentproto/tool@0.9.0
  - @agentproto/doctype@0.2.2
  - @agentproto/manifest@0.3.3

## 0.4.6

### Patch Changes

- d4fc593: Weekly dependency refresh (minor-patch).
- Updated dependencies [d4fc593]
  - @agentproto/doctype@0.2.1
  - @agentproto/manifest@0.3.2
  - @agentproto/tool@0.8.2

## 0.4.5

### Patch Changes

- Updated dependencies [4b307d0]
  - @agentproto/manifest@0.3.1
  - @agentproto/tool@0.8.1

## 0.4.4

### Patch Changes

- Updated dependencies [da79225]
  - @agentproto/tool@0.8.0

## 0.4.3

### Patch Changes

- Updated dependencies [48a0e38]
  - @agentproto/tool@0.7.0

## 0.4.2

### Patch Changes

- a0ecdcb: `app_tool_call` (and `POST /apps/:appId/tool-call`) now hands an installed app's registered `dataDir` to its bundled CLI drivers as `AGENTPROTO_APP_DATA_DIR`, so a tool no longer falls back to `<app root>/data` when the app is installed from a worktree or another directory. The entry reaches the subprocess only if the driver lists the name in `sandbox.env.pass`, and it wins over the daemon's own variable. `runTool` gains an optional non-secret `hostEnv` (never a `${secrets.*}` source); no allowlist, approval tool or other environment changes.

## 0.4.1

### Patch Changes

- Updated dependencies [e47f3cd]
  - @agentproto/manifest@0.3.0
  - @agentproto/tool@0.6.1

## 0.4.0

### Minor Changes

- d3dd524: Align `SPEC_NAME` with the canonical AIP-70 names registry, add the `defineAuth` alias for `defineAuthProvider`, and point the runtime approval request at the accepted AIP-7.

### Patch Changes

- 5ab8114: Switch the workspace dependents of the deprecated `@agentproto/define-doctype` shim to the canonical `@agentproto/doctype` package. Update dependency keys, import specifiers, tsup externals, and generated scaffolds; keep the shim and changelogs untouched.
- 5ab8114: Switch the workspace dependents of the deprecated `@agentproto/define-doctype` shim to the canonical `@agentproto/doctype` package: dependency keys, import specifiers, tsup externals, the lockfile, and the generated AIP scaffold. The shim itself and per-package changelogs are retained unchanged.
- Updated dependencies [8d8c10c]
- Updated dependencies [c6e0daa]
- Updated dependencies [d3dd524]
- Updated dependencies [5ab8114]
- Updated dependencies [f18edbc]
- Updated dependencies [5ab8114]
- Updated dependencies [c6e0daa]
- Updated dependencies [f18edbc]
  - @agentproto/doctype@0.2.0
  - @agentproto/tool@0.6.0
  - @agentproto/manifest@0.2.5

## 0.3.3

### Patch Changes

- 74f982c: Weekly dependency refresh (minor/patch within declared ranges) across the workspace. `@agentproto/runtime` moves to defuddle 0.19, which lifts a title-like `<h1>` into `title` instead of leading `text`, affecting `fetch_page`/`browser_extract_text` output.
- 74f982c: Weekly dependency refresh: minor/patch bumps within declared ranges across the workspace. `@agentproto/runtime` moves to defuddle 0.19 (GHSA-jg4p-g6xj-4qmf); `fetch_page`/`browser_extract_text` now return a title-like `<h1>` in `title` rather than repeating it at the top of `text`.
- Updated dependencies [74f982c]
- Updated dependencies [74f982c]
  - @agentproto/define-doctype@0.1.4
  - @agentproto/manifest@0.2.4
  - @agentproto/tool@0.5.2

## 0.3.2

### Patch Changes

- Updated dependencies [ab367ec]
  - @agentproto/tool@0.5.1

## 0.3.1

### Patch Changes

- Updated dependencies [5b021a8]
  - @agentproto/tool@0.5.0

## 0.3.0

### Minor Changes

- a68d1d6: Publish the browser stack packages that consumer apps depend on. Camofox, Chrome and Chromium browser providers, the browser session/profile model, the BrowserDriver, and the embedded pairing-host library are now published to npm under their existing public versions; adapter-browser, browser-process, driver, secrets and workflow-runtime carry forward their current versions so dependent bumps resolve.

### Patch Changes

- Updated dependencies [4243c75]
  - @agentproto/tool@0.4.0

## 0.2.5

### Patch Changes

- Updated dependencies [461df5e]
  - @agentproto/define-doctype@0.1.3
  - @agentproto/manifest@0.2.3
  - @agentproto/tool@0.3.2

## 0.2.4

### Patch Changes

- cd00daa: Apps may now bundle their own AIP-14 `TOOL.md` contracts and AIP-30 `DRIVER.md` implementations (`kind: cli`/`http`) under `.agentproto/tools/<id>/TOOL.md` and `.agentproto/drivers/<id>/DRIVER.md`. `loadAppHandle` (app-kit) discovers and loads them; the runtime's `compileWorkflow` seam merges an app's own tools/drivers over the daemon passthrough registry for every `WORKFLOW.md` `tool` step it owns, with an app tool id winning over a daemon tool of the same id. `driver` gains `driverDefinitionFromManifest`, factored out of `driverFromManifest` so kind-specific sugars can build from a DRIVER.md manifest directly. `driver-http`'s non-2xx errors now include a body excerpt, not just the status code.

## 0.2.3

### Patch Changes

- c27f0b8: Weekly minor/patch dependency bumps across workspaces (zod, @mastra/*, react, yaml, claude-agent-sdk, etc.).
- Updated dependencies [c27f0b8]
  - @agentproto/tool@0.3.1

## 0.2.2

### Patch Changes

- 2f37e7b: Bump third-party dependency versions (weekly deps update)
- Updated dependencies [2f37e7b]
- Updated dependencies [20ef731]
  - @agentproto/define-doctype@0.1.2
  - @agentproto/manifest@0.2.2
  - @agentproto/tool@0.3.0

## 0.2.1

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
  - @agentproto/tool@0.2.2

## 0.2.0

### Minor Changes

- 831d4f5: Implement route-selection axis for AIP-45 launch-menu drill-down (WP1): add declarative `routeSelection` field to adapter manifests (distinguishes "free" vs. "derived-from-model"), project it through resolve/runtime layers, enrich catalog with per-route `multiModel` flags and flat routes index for tier-pinning logic.

## 0.1.3

### Patch Changes

- 7b53b8c: Relicense all packages from MIT to Apache-2.0
- Updated dependencies [7b53b8c]
  - @agentproto/define-doctype@0.1.1
  - @agentproto/manifest@0.2.1
  - @agentproto/tool@0.2.1

## 0.1.2

### Patch Changes

- Updated dependencies [78ac79e]
- Updated dependencies [dc870cf]
- Updated dependencies [2186e9e]
  - @agentproto/tool@0.2.0

## 0.1.1

### Patch Changes

- 1fc1750: Add loadAgent, updateManifestSet, self_inspect MCP tool, and extends-chain validation
- 1fc1750: Add loadAgent, validateExtendsChain, updateManifestSet, and self_inspect MCP tool
- Updated dependencies [1fc1750]
- Updated dependencies [1fc1750]
  - @agentproto/manifest@0.2.0
  - @agentproto/tool@0.1.1

## 0.1.0

### Minor Changes

- 44192c9: Add self_inspect MCP tool, extends-chain validation, driver MCP verb, and atomic manifest writes

### Patch Changes

- Updated dependencies [44192c9]
  - @agentproto/manifest@0.1.0
  - @agentproto/tool@0.1.0
