# @agentproto/workflow-mastra

## 0.3.3

### Patch Changes

- Updated dependencies [32ef6af]
- Updated dependencies [c96b589]
- Updated dependencies [8a36b4a]
  - @agentproto/workflow-runtime@0.27.0

## 0.3.2

### Patch Changes

- Updated dependencies [39bc96b]
- Updated dependencies [17ba0d3]
  - @agentproto/driver@0.7.0
  - @agentproto/tool@0.9.5
  - @agentproto/workflow-runtime@0.26.1

## 0.3.1

### Patch Changes

- Updated dependencies [fae136d]
- Updated dependencies [1ba82aa]
- Updated dependencies [16ee026]
  - @agentproto/driver@0.6.2
  - @agentproto/tool@0.9.4
  - @agentproto/workflow-runtime@0.26.0

## 0.3.0

### Minor Changes

- d5d564c: A workflow `tool` step can be marked `optional: true` for a tool another app may provide. `app_install` no longer refuses a workflow whose only reference to a missing tool is from optional steps: it adds a warning naming the tool and the workflow, and still refuses when any required step cites the tool. When the step starts, the daemon checks that the tool is registered at that moment; if it is not, the step succeeds with `{ "unavailable": true, "tool": "<id>" }`, is not cached, and the workflow continues. Only absence is tolerated: a tool error, a refused session or approval, a timeout or a daemon that is not ready fails the step. `optional` must be a boolean on a `tool` step.

### Patch Changes

- Updated dependencies [dba8709]
- Updated dependencies [d5d564c]
- Updated dependencies [c87d68b]
- Updated dependencies [57c159d]
  - @agentproto/workflow-runtime@0.25.0
  - @agentproto/tool@0.9.3
  - @agentproto/driver@0.6.1

## 0.2.26

### Patch Changes

- Updated dependencies [b3dc64e]
- Updated dependencies [19245c8]
- Updated dependencies [957b861]
- Updated dependencies [933276c]
- Updated dependencies [0de520a]
  - @agentproto/driver@0.6.0
  - @agentproto/workflow-runtime@0.24.0

## 0.2.25

### Patch Changes

- Updated dependencies [0831b96]
- Updated dependencies [2175136]
  - @agentproto/driver@0.5.0
  - @agentproto/workflow-runtime@0.23.2
  - @agentproto/tool@0.9.2

## 0.2.24

### Patch Changes

- caebad8: Add a cross-adapter integration test that drives one shared reference workflow (tool, agent, approval, suspend, gate, pipeline) through each projection with deterministic fakes, and document the exact cases each adapter refuses with its named `WorkflowProjectionError`. Add a user guide explaining when to use the default `workflow-runtime` engine, the Mastra projection, or the AI SDK projection. No production path changes; the default engine stays `workflow-runtime`.
- Updated dependencies [878e09b]
  - @agentproto/driver@0.4.9
  - @agentproto/workflow-runtime@0.23.1

## 0.2.23

### Patch Changes

- f60fb39: Remove stale `eslint-disable` comments. No linter is configured in this repo; behaviour is unchanged.
- Updated dependencies [4d6b4c5]
- Updated dependencies [f60fb39]
- Updated dependencies [d16db37]
  - @agentproto/workflow-runtime@0.23.0
  - @agentproto/driver@0.4.8
  - @agentproto/tool@0.9.1

## 0.2.22

### Patch Changes

- 0223ee2: First release through npm trusted publishing (OIDC): published by the Release workflow without a stored npm token, with provenance. No code change.
- Updated dependencies [6bdfb6f]
- Updated dependencies [7982001]
- Updated dependencies [0223ee2]
- Updated dependencies [b527dc7]
  - @agentproto/tool@0.9.0
  - @agentproto/workflow-runtime@0.22.0
  - @agentproto/driver@0.4.7

## 0.2.21

### Patch Changes

- 74b5f86: Run every harness adapter on the latest upstream release. claude-agent-acp 0.114.0, Copilot CLI 1.0.118, Gemini CLI 0.71.1 (spawned with `--acp`), pi 1.7.0, OpenClaw 2026.11.13, opencode 1.19.6 and mastracode 0.50.3 are now pinned (npx target or npm install) with a matching version_check guard; codex's exact guard is resynced to 2.12.1. In-process adapters move to @mastra/core 1.86.0 (memory 1.41.3, libsql 1.32.0, mastracode 0.50.3) and the ACP SDK 1.9 line. The Mastra event mapper (harness, mastra-controller, mastra-agent) now reads the id-addressed `message_update` deltas of @mastra/core 1.86 and mastracode 0.50, which streamed no text before; mastra-agent keys each controller session on the ACP session id, and mastra-controller no longer closes an aborted run as completed.
- d4fc593: Weekly dependency refresh (minor-patch).
- Updated dependencies [d4fc593]
  - @agentproto/driver@0.4.6
  - @agentproto/tool@0.8.2
  - @agentproto/workflow-runtime@0.21.6

## 0.2.20

### Patch Changes

- @agentproto/driver@0.4.5
- @agentproto/tool@0.8.1
- @agentproto/workflow-runtime@0.21.5

## 0.2.19

### Patch Changes

- Updated dependencies [da79225]
  - @agentproto/tool@0.8.0
  - @agentproto/driver@0.4.4
  - @agentproto/workflow-runtime@0.21.4

## 0.2.18

### Patch Changes

- Updated dependencies [48a0e38]
  - @agentproto/tool@0.7.0
  - @agentproto/driver@0.4.3
  - @agentproto/workflow-runtime@0.21.3

## 0.2.17

### Patch Changes

- @agentproto/driver@0.4.2
- @agentproto/tool@0.6.1
- @agentproto/workflow-runtime@0.21.2

## 0.2.16

### Patch Changes

- Updated dependencies [a0ecdcb]
- Updated dependencies [57396eb]
  - @agentproto/driver@0.4.2
  - @agentproto/workflow-runtime@0.21.1

## 0.2.15

### Patch Changes

- Updated dependencies [0380c2b]
  - @agentproto/workflow-runtime@0.21.0

## 0.2.14

### Patch Changes

- @agentproto/workflow-runtime@0.20.3
- @agentproto/driver@0.4.1
- @agentproto/tool@0.6.1

## 0.2.13

### Patch Changes

- Updated dependencies [d3dd524]
- Updated dependencies [5ab8114]
- Updated dependencies [5ab8114]
  - @agentproto/driver@0.4.0
  - @agentproto/tool@0.6.0
  - @agentproto/workflow-runtime@0.20.2

## 0.2.12

### Patch Changes

- @agentproto/workflow-runtime@0.20.1

## 0.2.11

### Patch Changes

- Updated dependencies [8b228b0]
- Updated dependencies [8b228b0]
  - @agentproto/workflow-runtime@0.20.0

## 0.2.10

### Patch Changes

- 74f982c: Weekly dependency refresh (minor/patch within declared ranges) across the workspace. `@agentproto/runtime` moves to defuddle 0.19, which lifts a title-like `<h1>` into `title` instead of leading `text`, affecting `fetch_page`/`browser_extract_text` output.
- 74f982c: Weekly dependency refresh: minor/patch bumps within declared ranges across the workspace. `@agentproto/runtime` moves to defuddle 0.19 (GHSA-jg4p-g6xj-4qmf); `fetch_page`/`browser_extract_text` now return a title-like `<h1>` in `title` rather than repeating it at the top of `text`.
- Updated dependencies [74f982c]
- Updated dependencies [74f982c]
  - @agentproto/driver@0.3.3
  - @agentproto/tool@0.5.2
  - @agentproto/workflow-runtime@0.19.1

## 0.2.9

### Patch Changes

- Updated dependencies [c1e3dfd]
  - @agentproto/workflow-runtime@0.19.0

## 0.2.8

### Patch Changes

- Updated dependencies [fe3c879]
- Updated dependencies [ff572e6]
  - @agentproto/workflow-runtime@0.18.0

## 0.2.7

### Patch Changes

- Updated dependencies [dcf3f33]
  - @agentproto/workflow-runtime@0.17.2

## 0.2.6

### Patch Changes

- Updated dependencies [ab367ec]
  - @agentproto/tool@0.5.1
  - @agentproto/driver@0.3.2
  - @agentproto/workflow-runtime@0.17.1

## 0.2.5

### Patch Changes

- Updated dependencies [4a833e9]
- Updated dependencies [5b021a8]
- Updated dependencies [3e61035]
  - @agentproto/workflow-runtime@0.17.0
  - @agentproto/tool@0.5.0
  - @agentproto/driver@0.3.1

## 0.2.4

### Patch Changes

- Updated dependencies [a68d1d6]
- Updated dependencies [4243c75]
  - @agentproto/driver@0.3.0
  - @agentproto/workflow-runtime@0.16.0
  - @agentproto/tool@0.4.0

## 0.2.3

### Patch Changes

- Updated dependencies [036c9df]
  - @agentproto/workflow-runtime@0.15.0
  - @agentproto/driver@0.2.5
  - @agentproto/tool@0.3.2

## 0.2.2

### Patch Changes

- Updated dependencies [8518b3f]
  - @agentproto/workflow-runtime@0.14.0

## 0.2.1

### Patch Changes

- Updated dependencies [b0eeee7]
- Updated dependencies [8a29038]
- Updated dependencies [b9f9bb6]
  - @agentproto/workflow-runtime@0.13.1

## 0.2.0

### Minor Changes

- 67c5ee5: Projected workflows now carry real schemas instead of `z.any()` everywhere: the workflow's own `inputSchema` is built from the declared AIP-16 `inputs` block (rejecting invalid input before any step runs), and tool/agent steps project their real declared `outputSchema`. A top-level `suspend`/`approval` step now projects to native Mastra `suspend()`/`resume()` instead of failing loud (still refused when nested inside a branch/parallel/loop/map/group, where there's no per-step suspend boundary). `gate` is now refused explicitly with a stated reason instead of silently reaching an unhandled case in the local step-walker. Adds an AIP-58 conformance harness (`aip58-conformance.mastra.test.ts`) driving the same vendored vectors through `toMastraWorkflow` — V1 green, V2-V8 tracked as `it.todo`.

### Patch Changes

- Updated dependencies [c3314bd]
- Updated dependencies [cd00daa]
- Updated dependencies [7c059bc]
- Updated dependencies [582b79c]
- Updated dependencies [579227e]
- Updated dependencies [6c68009]
- Updated dependencies [1e871ec]
- Updated dependencies [5a466d6]
- Updated dependencies [9a5d311]
- Updated dependencies [bdb5830]
- Updated dependencies [219e8cf]
- Updated dependencies [502f4c9]
  - @agentproto/workflow-runtime@0.13.0
  - @agentproto/driver@0.2.4

## 0.1.11

### Patch Changes

- Updated dependencies [41b8b76]
- Updated dependencies [854db1f]
  - @agentproto/workflow-runtime@0.12.0

## 0.1.10

### Patch Changes

- c27f0b8: Weekly minor/patch dependency bumps across workspaces (zod, @mastra/*, react, yaml, claude-agent-sdk, etc.).
- Updated dependencies [c27f0b8]
  - @agentproto/driver@0.2.3
  - @agentproto/tool@0.3.1
  - @agentproto/workflow-runtime@0.11.1

## 0.1.9

### Patch Changes

- Updated dependencies [c809f12]
  - @agentproto/workflow-runtime@0.11.0

## 0.1.8

### Patch Changes

- 81752fa: Update upstream dependencies for improved compatibility and stability: @anthropic-ai/claude-agent-sdk (0.3.263), @mastra/core (1.64.0), @mastra/memory (1.28.2), @types/react-dom (19.2.7), and @tauri-apps/plugin-opener (2.5.5).
- 2f37e7b: Bump third-party dependency versions (weekly deps update)
- Updated dependencies [2f37e7b]
- Updated dependencies [20ef731]
  - @agentproto/driver@0.2.2
  - @agentproto/tool@0.3.0
  - @agentproto/workflow-runtime@0.10.1

## 0.1.7

### Patch Changes

- Updated dependencies [c4bff00]
- Updated dependencies [f9e21fd]
- Updated dependencies [c4ebbd3]
- Updated dependencies [a48dc03]
- Updated dependencies [1cd0220]
- Updated dependencies [ece3cae]
- Updated dependencies [e7e9261]
- Updated dependencies [a04bd29]
- Updated dependencies [fe9a374]
  - @agentproto/workflow-runtime@0.10.0
  - @agentproto/driver@0.2.1
  - @agentproto/tool@0.2.2

## 0.1.6

### Patch Changes

- Updated dependencies [11b5564]
  - @agentproto/workflow-runtime@0.9.0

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
  - @agentproto/workflow-runtime@0.8.1

## 0.1.4

### Patch Changes

- e2314b3: Weekly dependency update: minor/patch-range bumps across the workspace.
  - @mastra/core 1.57.0 → 1.59.0
  - @mastra/memory 1.26.0 → 1.26.2
  - @mastra/libsql 1.19.0 → 1.20.0
  - turbo 2.10.9 → 2.10.10
  - unpdf 1.8.0 → 1.8.1
  - e2b 2.38.2 → 2.39.0
  - @anthropic-ai/claude-agent-sdk 0.3.226/0.3.232 → 0.3.233
  - @earendil-works/pi-tui 0.84.1 → 0.84.2
  - mastracode 0.32.6 → 0.33.1

- b95e23b: Weekly dependency update: bump external dependencies to latest minor/patch versions.
  - @anthropic-ai/claude-agent-sdk 0.3.233 → 0.3.241
  - @ast-grep/napi 0.45.1 → 0.45.2
  - @mastra/core 1.59.0 → 1.61.0
  - @mastra/libsql 1.20.0 → 1.21.1
  - @mastra/memory 1.26.2 → 1.27.0
  - @tanstack/react-query 5.66.0 → 5.102.2
  - @types/react-dom 19.2.4 → 19.2.5
  - @types/vscode 1.90.0 → 1.134.0
  - e2b 2.39.0 → 2.45.0
  - mastracode 0.33.1 → 0.35.0
  - turbo 2.10.10 → 2.10.11

  No code changes; pnpm-lock.yaml updated to reflect new dependency versions.

- Updated dependencies [b1a8b7e]
  - @agentproto/workflow-runtime@0.8.0

## 0.1.3

### Patch Changes

- e68c999: Weekly minor/patch dependency bump (w33). Fixes `TUI` class → `TuiMainScreen` rename from `@earendil-works/pi-tui` 0.84.1.

## 0.1.2

### Patch Changes

- Updated dependencies [087f0ea]
- Updated dependencies [5e75a57]
- Updated dependencies [2962637]
  - @agentproto/workflow-runtime@0.7.0

## 0.1.1

### Patch Changes

- c1399f3: Weekly dependency update: bump @modelcontextprotocol/sdk, @mastra/core and ecosystem packages, turbo, tsx, and React types to latest patch/minor versions within semver constraints.

## 0.1.0

### Minor Changes

- d973ce1: WORKFLOW.md → Mastra createWorkflow / Vercel AI SDK export projections

### Patch Changes

- 04aedad: Weekly dependency bump with semver-safe minor/patch updates across 18 packages. Includes Mastra ecosystem update (1.31-1.48.x → 1.52.1), Claude SDK patch (0.3.200 → 0.3.220), build tool updates (turbo, tsx), and general dependency maintenance (yaml, ws, react, etc.). All changes verified to pass build, test, and type checks.
- Updated dependencies [831d4f5]
- Updated dependencies [23fa73e]
  - @agentproto/driver@0.2.0
  - @agentproto/workflow-runtime@0.6.0
