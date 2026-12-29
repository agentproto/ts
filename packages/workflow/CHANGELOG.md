# @agentproto/workflow

## 0.10.0

### Minor Changes

- 4342c79: Add `@agentproto/workflow/registry`: `scanWorkflowScopes` lists the WORKFLOW.md definitions found under workspace, app and created scope folders (read-only, a broken file or a symlink leaving its root never throws), and `resolveWorkflow` resolves a bare id by precedence workspace > app > created or a qualified ref (`ws:<slug>/<id>`, `app:<appId>/<id>`, `created:<id>`), reporting shadowed duplicates and refusing an ambiguous bare id.
- cdfb7cb: Add `workflow_definition_list` and `workflow_definition_get`, read-only MCP tools that list and read WORKFLOW.md definitions (not runs) from registered workspaces, installed apps and the daemon home, with qualified refs, shadowed duplicates and a per-entry error instead of a failed call. The workflow registry resolver now also accepts the WORKFLOW.md files an owner declares one by one. Folder-derived entries whose id cannot form a valid reference are listed as errors with `addressable: false` and no `ref`.

### Patch Changes

- Updated dependencies [f2674b9]
- Updated dependencies [578aba9]
  - @agentproto/manifest@0.6.0

## 0.9.1

### Patch Changes

- 16ee026: Read and write front matter through the shared YAML-only reader: `@agentproto/doctype/front-matter` (re-exported as `@agentproto/manifest/front-matter`). A header in another language is refused with an error. Generated packages from `scaffold-aip` use it too.
- Updated dependencies [16ee026]
- Updated dependencies [470041a]
  - @agentproto/doctype@0.4.0
  - @agentproto/manifest@0.5.0

## 0.9.0

### Minor Changes

- d5d564c: A workflow `tool` step can be marked `optional: true` for a tool another app may provide. `app_install` no longer refuses a workflow whose only reference to a missing tool is from optional steps: it adds a warning naming the tool and the workflow, and still refuses when any required step cites the tool. When the step starts, the daemon checks that the tool is registered at that moment; if it is not, the step succeeds with `{ "unavailable": true, "tool": "<id>" }`, is not cached, and the workflow continues. Only absence is tolerated: a tool error, a refused session or approval, a timeout or a daemon that is not ready fails the step. `optional` must be a boolean on a `tool` step.

## 0.8.5

### Patch Changes

- Updated dependencies [7e75691]
  - @agentproto/doctype@0.3.0
  - @agentproto/manifest@0.4.1

## 0.8.4

### Patch Changes

- a11aa6f: Internal reorganisation: the orchestration and automation modules of the runtime source move into `orchestration/` and `automation/` folders, the deep imports that pointed at them are updated, and the package docs that cite those paths follow. No behaviour or public export change.
- 954ec48: Group the runtime's tool framework into `tools/` and its authorization model into `permissions/`. Pure move: no behaviour change, no shim at the old paths; the internal import paths in the CLI, the Claude Code adapter and two reference docs follow the new locations.
- 9ee5ef9: A WORKFLOW.md is orchestration only. `entry`, `runtime` and `requires` on the manifest are now deprecated aliases: still accepted, with a warning. `code`, `run`, `runner`, `secrets` and `network` on the manifest are rejected with a message naming the DRIVER field to use. Migration for authors: move runner, secrets and egress settings from the manifest to the DRIVER of each tool step (`driver.runner`, `driver.auth.ref`, `driver.network.egress`), and declare the step graph in the manifest instead of `entry`. `app validate` also rejects a manifest that mixes the legacy form with manifest-level `secrets`, `network`, `run` or `code`. `reconcileEntry` now names a step present on only one side.

## 0.8.3

### Patch Changes

- 386d931: New `fromFrontmatter(schema, define)` helper in `@agentproto/manifest` (root export and the dependency-free `@agentproto/manifest/from-frontmatter` subpath). The doctype packages build their handle from a parsed manifest through it instead of repeating `manifest.frontmatter as unknown as <Definition>`, and `scaffold-aip` generates new packages the same way. No runtime change: the helper calls `define(manifest.frontmatter)` exactly as before.
- Updated dependencies [386d931]
- Updated dependencies [f60fb39]
  - @agentproto/manifest@0.4.0

## 0.8.2

### Patch Changes

- 0223ee2: First release through npm trusted publishing (OIDC): published by the Release workflow without a stored npm token, with provenance. No code change.
- Updated dependencies [0223ee2]
  - @agentproto/doctype@0.2.2

## 0.8.1

### Patch Changes

- d4fc593: Weekly dependency refresh (minor-patch).
- Updated dependencies [d4fc593]
  - @agentproto/doctype@0.2.1

## 0.8.0

### Minor Changes

- d3dd524: Align `SPEC_NAME` with the canonical AIP-70 names registry, add the `defineAuth` alias for `defineAuthProvider`, and point the runtime approval request at the accepted AIP-7.

### Patch Changes

- 5ab8114: Switch the workspace dependents of the deprecated `@agentproto/define-doctype` shim to the canonical `@agentproto/doctype` package. Update dependency keys, import specifiers, tsup externals, and generated scaffolds; keep the shim and changelogs untouched.
- 5ab8114: Switch the workspace dependents of the deprecated `@agentproto/define-doctype` shim to the canonical `@agentproto/doctype` package: dependency keys, import specifiers, tsup externals, the lockfile, and the generated AIP scaffold. The shim itself and per-package changelogs are retained unchanged.
- Updated dependencies [8d8c10c]
- Updated dependencies [c6e0daa]
- Updated dependencies [f18edbc]
- Updated dependencies [c6e0daa]
- Updated dependencies [f18edbc]
  - @agentproto/doctype@0.2.0

## 0.7.2

### Patch Changes

- 74f982c: Weekly dependency refresh (minor/patch within declared ranges) across the workspace. `@agentproto/runtime` moves to defuddle 0.19, which lifts a title-like `<h1>` into `title` instead of leading `text`, affecting `fetch_page`/`browser_extract_text` output.
- 74f982c: Weekly dependency refresh: minor/patch bumps within declared ranges across the workspace. `@agentproto/runtime` moves to defuddle 0.19 (GHSA-jg4p-g6xj-4qmf); `fetch_page`/`browser_extract_text` now return a title-like `<h1>` in `title` rather than repeating it at the top of `text`.
- Updated dependencies [74f982c]
- Updated dependencies [74f982c]
  - @agentproto/define-doctype@0.1.4

## 0.7.1

### Patch Changes

- Updated dependencies [461df5e]
  - @agentproto/define-doctype@0.1.3

## 0.7.0

### Minor Changes

- 6c68009: Cache tool steps, key map items by index, surface cache hits as steps
- 9a5d311: Fix branch arms to be exclusive with an explicit join (F22); untaken arms surface as step.skipped
- 502f4c9: Add AIP-58 §4 per-run workspace + artifacts (kind:"artifact", outputsFiles.required, run.publish/readArtifact)

## 0.6.1

### Patch Changes

- c27f0b8: Weekly minor/patch dependency bumps across workspaces (zod, @mastra/*, react, yaml, claude-agent-sdk, etc.).

## 0.6.0

### Minor Changes

- c809f12: Add optional model field to kind:agent workflow steps (same semantics as agent_start.model)

## 0.5.0

### Minor Changes

- 66f73d9: **AIP-53 rule 7**: Enforce absolute filesystem paths for `artifact.path` and `skill.path` in `defineApp`. Relative paths have no defined base at emit time and are now rejected with descriptive error messages.

  **AIP-15 × AIP-41**: Add optional `routines` field to WorkflowDefinition for declaring ROUTINE.md-driven schedules (preferred form) alongside legacy `triggers: [{ kind: schedule }]` support. Introduces new `RoutineRef` type supporting `ref`, `file`, and `inline` variants.

### Patch Changes

- 2f37e7b: Bump third-party dependency versions (weekly deps update)
- Updated dependencies [2f37e7b]
  - @agentproto/define-doctype@0.1.2

## 0.4.0

### Minor Changes

- f9e21fd: AIP-15 P2: `harness.knowledge[]` on `kind: "agent"` steps. A selector pins an AIP-10 corpus workspace (relative paths resolve against the WORKFLOW.md dir at load time; a missing workspace fails the load), `anyOf`/`allOf` tag filters, refined `kinds`, a `maxEntries` cap (default 50, slug-ascending deterministic order) and v1 `mode: "files"`. Before an agent step's spawn, the runtime resolves each selector with the corpus `resolveKnowledge`, writes the matched raw entries to `<stepCwd>/.knowledge/<workspaceBasename>/<slug>.md` plus a deterministic `INDEX.md`, prepends a prompt note pointing at the index, and records `knowledgeApplied: { workspace, matched, written }[]` on the step's run record. An empty match is not an error — it is recorded and emitted as a `session:harness-warning` (`knowledge-empty`). `resolveKnowledge`'s signature is unchanged; the new `filterEntriesByAllOf` helper beside it provides the AND-semantics post-filter.
- a48dc03: Implement AIP-15 P2 (harness pinning) and P3 (declarative gate steps).

  **P2 Changes:**
  - Add `AgentHarness` interface for spawn-time control (model, effort, role, tools, skills, cwd, promptFile)
  - Thread harness fields through agent session spawn paths (host and sandbox)
  - Emit `session:harness-warning` events when unsupported harness fields (tools, role) are encountered
  - Load `harness.promptFile` at workflow-load time and record sha256 for audit

  **P3 Changes:**
  - Add `GateStep` interface for shell-command checks (command, args, cwd, report, retry, on_fail)
  - Implement gate step execution with exit-code semantics, report parsing (JSON from stdout or file), and retry logic
  - Add exponential/fixed backoff retry strategy with reprompt-and-retry linking to prior agent steps
  - Emit `workflow:gate-report` events on every command attempt (not just final outcome)

  All changes maintain backward compatibility (optional fields, new types only, no removals).

- ece3cae: Extract shared `$steps.<id>` reference validation logic into a reusable utility in @agentproto/workflow, eliminating duplication across workflow-loader and workflow-runtime.

### Patch Changes

- c4bff00: Gate steps: resolve run-time refs in `cwd` and inside `args` strings. A gate's `cwd` and each `args[]` element now accept a LEADING `$input|$item|$steps.<id>|$index` ref token (AIP-16 prefix grammar) plus trailing literal text — e.g. `cwd: $input.bookDir`, `args: ["$input.bookDir/knowledge"]` — instead of only a bare whole-string ref for args (`$$` still escapes a literal `$`; an unresolvable ref throws naming the step and field). The resolved `cwd` is made absolute: an absolute value stays as-is, a relative one (incl. `.`) resolves against the workflow run's own cwd instead of the daemon process cwd. The string-ref resolver is factored into one shared implementation (`ref-string.ts`) shared with `harness.knowledge[]` selector strings.
- c4ebbd3: Run-time refs in `harness.knowledge[]` (AIP-15): a selector's `workspace` or tag/kind strings may now carry AIP-16 `$…` references. The loader leaves such strings verbatim (no relative resolution, no existence check) and flags the selector `deferred` internally (authoring `deferred` is rejected); the runtime resolves every string field against the run bindings before materialization — only the leading ref token (up to the next `/`) is replaced, so `$input.bookDir/knowledge` becomes `<resolved bookDir>/knowledge` — a relative resolved workspace joins to the run cwd, an unresolvable ref throws naming the step and field, and a workspace still missing after resolution warns `knowledge-workspace-missing` instead of throwing. `knowledgeApplied` records carry the resolved workspace.
  - @agentproto/define-doctype@0.1.1

## 0.3.1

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

## 0.3.0

### Minor Changes

- b1a8b7e: Add declarative `onError: "collect"` support to workflow map steps. The runtime previously supported per-item error collection via `MapStep.onError`, but the declarative manifest layer did not expose this field. This change:
  - Adds `onError?: "throw" | "collect"` to the `StepMap` interface in `@agentproto/workflow`
  - Updates the compiler to read and propagate `onError` from declarative steps to compiled runtime steps
  - Includes comprehensive test coverage for the collection behavior with mixed success/failure outcomes

## 0.2.0

### Minor Changes

- 087f0ea: Declarative agent steps for AIP-15 workflows (WP-B4): author `kind:"agent"` steps with `agent.ref` (app-scoped agent ids) that resolve at compile time to concrete adapters + spawn options. Includes app installation/lifecycle tools (`app_install`, `app_run`, `app_list`, `app_status`, `app_stop`) for managing installed-app state and running agents as live sessions. Tool-id validation now shifts from STEP-DISPATCH time to INSTALL time, listing all missing ids upfront instead of failing one-at-a-time.

## 0.1.1

### Patch Changes

- 23fa73e: Wire daemon tool-step registry into compileWorkflow; dogfood worktree-gc→notify

## 0.1.0

### Patch Changes

- 7b53b8c: Relicense all packages from MIT to Apache-2.0
- Updated dependencies [7b53b8c]
  - @agentproto/define-doctype@0.1.1
