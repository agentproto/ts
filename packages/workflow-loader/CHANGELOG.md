# @agentproto/workflow-loader

## 0.2.18

### Patch Changes

- Updated dependencies [4342c79]
- Updated dependencies [cdfb7cb]
  - @agentproto/workflow@0.10.0

## 0.2.17

### Patch Changes

- 16ee026: Read and write front matter through the shared YAML-only reader: `@agentproto/doctype/front-matter` (re-exported as `@agentproto/manifest/front-matter`). A header in another language is refused with an error. Generated packages from `scaffold-aip` use it too.
- Updated dependencies [16ee026]
  - @agentproto/workflow@0.9.1

## 0.2.16

### Patch Changes

- Updated dependencies [d5d564c]
  - @agentproto/workflow@0.9.0

## 0.2.15

### Patch Changes

- @agentproto/workflow@0.8.5

## 0.2.14

### Patch Changes

- 9ee5ef9: A WORKFLOW.md is orchestration only. `entry`, `runtime` and `requires` on the manifest are now deprecated aliases: still accepted, with a warning. `code`, `run`, `runner`, `secrets` and `network` on the manifest are rejected with a message naming the DRIVER field to use. Migration for authors: move runner, secrets and egress settings from the manifest to the DRIVER of each tool step (`driver.runner`, `driver.auth.ref`, `driver.network.egress`), and declare the step graph in the manifest instead of `entry`. `app validate` also rejects a manifest that mixes the legacy form with manifest-level `secrets`, `network`, `run` or `code`. `reconcileEntry` now names a step present on only one side.
- Updated dependencies [a11aa6f]
- Updated dependencies [954ec48]
- Updated dependencies [9ee5ef9]
  - @agentproto/workflow@0.8.4

## 0.2.13

### Patch Changes

- f60fb39: Remove stale `eslint-disable` comments. No linter is configured in this repo; behaviour is unchanged.
- Updated dependencies [386d931]
  - @agentproto/workflow@0.8.3

## 0.2.12

### Patch Changes

- 0223ee2: First release through npm trusted publishing (OIDC): published by the Release workflow without a stored npm token, with provenance. No code change.
- Updated dependencies [0223ee2]
  - @agentproto/workflow@0.8.2

## 0.2.11

### Patch Changes

- d4fc593: Weekly dependency refresh (minor-patch).
- Updated dependencies [d4fc593]
  - @agentproto/workflow@0.8.1

## 0.2.10

### Patch Changes

- Updated dependencies [d3dd524]
- Updated dependencies [5ab8114]
- Updated dependencies [5ab8114]
  - @agentproto/workflow@0.8.0

## 0.2.9

### Patch Changes

- 74f982c: Weekly dependency refresh (minor/patch within declared ranges) across the workspace. `@agentproto/runtime` moves to defuddle 0.19, which lifts a title-like `<h1>` into `title` instead of leading `text`, affecting `fetch_page`/`browser_extract_text` output.
- 74f982c: Weekly dependency refresh: minor/patch bumps within declared ranges across the workspace. `@agentproto/runtime` moves to defuddle 0.19 (GHSA-jg4p-g6xj-4qmf); `fetch_page`/`browser_extract_text` now return a title-like `<h1>` in `title` rather than repeating it at the top of `text`.
- Updated dependencies [74f982c]
- Updated dependencies [74f982c]
  - @agentproto/workflow@0.7.2

## 0.2.8

### Patch Changes

- dee54cb: Install the entry-graph hot-reload resolve hook through `module.registerHooks()` (synchronous, in-thread) when the runtime has it (Node >= 22.15), so module resolution never touches the off-thread async loader channel that `module.register()` requires — the channel failed dynamic imports have been observed to leak MessagePorts on under Node 22. Keep the `module.register()` data-URL hook as a compatible fallback for older supported Nodes (engines floor 20.9), sharing one pure URL-rewrite helper between both paths so entry-graph versioning behavior is unchanged; the fallback limitation (channel + leak exposure remains on pre-22.15 runtimes) is documented. Add real-process regressions: hook behavior under both registration paths, versioned-import propagation through the fallback when `registerHooks` is absent, and stable async-handle counts across 500 repeated missing dynamic imports with the hook installed.

## 0.2.7

### Patch Changes

- 4e32602: Fix the daemon serving stale workflow modules after an edit. The cache-busting version of a workflow entry was the newest mtime under the entry's own directory, so editing a relative import that lives in another directory (e.g. `../shared/two-step.mjs`, as the steward's classify/analyze/act workflows do) never changed the version and the old module kept running until a daemon restart. The version is now a content hash of the entry's whole relative-import graph (any depth, any directory) plus the entry directory's scripts: any edit to the graph reloads it on the next run, an unchanged graph is served from Node's module cache. Covered by child-process tests that run the real loader.

## 0.2.6

### Patch Changes

- 86f43d7: Session steward: a PR is not proof a session is finished. A would-be `done` close is now downgraded to a flag (`needs-input`) when the last assistant message asks the user a question, announces a next action or leaves work pending — this includes the `parentEnded` path that closed children holding an open question to a dead parent. The terminal-session relabel gains `needs-follow-up` (open PR still awaiting review/merge) and PR numbers are repo-qualified (`owner/repo#N`). The loop rule no longer counts recursive `rg`/`grep` over a directory as a repeated file read, and the zero-candidate report breaks exclusions down per reason.

  Runtime: `session_wrapup_plan` evidence carries `worktree.pr` state (`open`/`merged`/`closed`) and a `worktreePrOpen` signal; a fresh `starting` session that is not stuck is kept instead of sent to the judge.

  Workflow loader: the workflow entry's relative imports are versioned with the entry (`agentproto_v`), so editing a helper next to `entry.mjs` is picked up on the next run instead of being served from Node's module cache.

## 0.2.5

### Patch Changes

- @agentproto/workflow@0.7.1

## 0.2.4

### Patch Changes

- Updated dependencies [6c68009]
- Updated dependencies [9a5d311]
- Updated dependencies [502f4c9]
  - @agentproto/workflow@0.7.0

## 0.2.3

### Patch Changes

- c27f0b8: Weekly minor/patch dependency bumps across workspaces (zod, @mastra/*, react, yaml, claude-agent-sdk, etc.).
- Updated dependencies [c27f0b8]
  - @agentproto/workflow@0.6.1

## 0.2.2

### Patch Changes

- Updated dependencies [c809f12]
  - @agentproto/workflow@0.6.0

## 0.2.1

### Patch Changes

- 2f37e7b: Bump third-party dependency versions (weekly deps update)
- Updated dependencies [66f73d9]
- Updated dependencies [2f37e7b]
  - @agentproto/workflow@0.5.0

## 0.2.0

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

### Patch Changes

- c4ebbd3: Run-time refs in `harness.knowledge[]` (AIP-15): a selector's `workspace` or tag/kind strings may now carry AIP-16 `$…` references. The loader leaves such strings verbatim (no relative resolution, no existence check) and flags the selector `deferred` internally (authoring `deferred` is rejected); the runtime resolves every string field against the run bindings before materialization — only the leading ref token (up to the next `/`) is replaced, so `$input.bookDir/knowledge` becomes `<resolved bookDir>/knowledge` — a relative resolved workspace joins to the run cwd, an unresolvable ref throws naming the step and field, and a workspace still missing after resolution warns `knowledge-workspace-missing` instead of throwing. `knowledgeApplied` records carry the resolved workspace.
- ece3cae: Extract shared `$steps.<id>` reference validation logic into a reusable utility in @agentproto/workflow, eliminating duplication across workflow-loader and workflow-runtime.
- e7e9261: AIP-15 `subworkflow` steps: the loader now compiles a declarative `with:` block into the step's `inputs` projection (AIP-16 ref grammar — literals, `$input.*`, `$steps.<id>.*`, resolved against the parent's bindings), so the child receives the mapped object instead of the parent's raw input verbatim; steps without `with:` are unchanged. `with` and `inputs` on the same step is a load error, and a `with:` ref to an unknown step id is rejected at load time naming the step and key. The runtime compiler's subworkflow projection is now strict: a referenced field that does not exist throws at run time naming the subworkflow step and key instead of silently passing `undefined`. Spec: `with` semantics added to `stepSubworkflow` in `specs/resources/aip-15/draft/WORKFLOW.schema.json`.
- Updated dependencies [c4bff00]
- Updated dependencies [f9e21fd]
- Updated dependencies [c4ebbd3]
- Updated dependencies [a48dc03]
- Updated dependencies [ece3cae]
  - @agentproto/workflow@0.4.0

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
  - @agentproto/workflow@0.3.1

## 0.1.4

### Patch Changes

- Updated dependencies [b1a8b7e]
  - @agentproto/workflow@0.3.0

## 0.1.3

### Patch Changes

- Updated dependencies [087f0ea]
  - @agentproto/workflow@0.2.0

## 0.1.2

### Patch Changes

- Updated dependencies [23fa73e]
  - @agentproto/workflow@0.1.1

## 0.1.1

### Patch Changes

- 3edb7a7: Cache-bust entry.mjs import by mtime for live daemon reloads

## 0.1.0

### Patch Changes

- 7b53b8c: Relicense all packages from MIT to Apache-2.0
- Updated dependencies [7b53b8c]
  - @agentproto/workflow@0.1.0
