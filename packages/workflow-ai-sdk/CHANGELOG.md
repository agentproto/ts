# @agentproto/workflow-ai-sdk

## 0.1.41

### Patch Changes

- Updated dependencies [32ef6af]
- Updated dependencies [c96b589]
- Updated dependencies [8a36b4a]
  - @agentproto/workflow-runtime@0.27.0

## 0.1.40

### Patch Changes

- @agentproto/workflow-runtime@0.26.1

## 0.1.39

### Patch Changes

- Updated dependencies [1ba82aa]
  - @agentproto/workflow-runtime@0.26.0

## 0.1.38

### Patch Changes

- Updated dependencies [dba8709]
- Updated dependencies [d5d564c]
- Updated dependencies [57c159d]
  - @agentproto/workflow-runtime@0.25.0

## 0.1.37

### Patch Changes

- Updated dependencies [19245c8]
- Updated dependencies [957b861]
- Updated dependencies [933276c]
- Updated dependencies [0de520a]
  - @agentproto/workflow-runtime@0.24.0

## 0.1.36

### Patch Changes

- @agentproto/workflow-runtime@0.23.2

## 0.1.35

### Patch Changes

- caebad8: Add a cross-adapter integration test that drives one shared reference workflow (tool, agent, approval, suspend, gate, pipeline) through each projection with deterministic fakes, and document the exact cases each adapter refuses with its named `WorkflowProjectionError`. Add a user guide explaining when to use the default `workflow-runtime` engine, the Mastra projection, or the AI SDK projection. No production path changes; the default engine stays `workflow-runtime`.
  - @agentproto/workflow-runtime@0.23.1

## 0.1.34

### Patch Changes

- Updated dependencies [4d6b4c5]
- Updated dependencies [f60fb39]
- Updated dependencies [d16db37]
  - @agentproto/workflow-runtime@0.23.0

## 0.1.33

### Patch Changes

- e24c060: Weekly dependency refresh (minor-patch).

## 0.1.32

### Patch Changes

- 0223ee2: First release through npm trusted publishing (OIDC): published by the Release workflow without a stored npm token, with provenance. No code change.
- Updated dependencies [7982001]
- Updated dependencies [0223ee2]
- Updated dependencies [b527dc7]
  - @agentproto/workflow-runtime@0.22.0

## 0.1.31

### Patch Changes

- d4fc593: Weekly dependency refresh (minor-patch).
- Updated dependencies [d4fc593]
  - @agentproto/workflow-runtime@0.21.6

## 0.1.30

### Patch Changes

- @agentproto/workflow-runtime@0.21.5

## 0.1.29

### Patch Changes

- @agentproto/workflow-runtime@0.21.4

## 0.1.28

### Patch Changes

- 8e61d2f: Weekly dependency refresh (minor-patch).
  - @agentproto/workflow-runtime@0.21.3

## 0.1.27

### Patch Changes

- 89258dd: Weekly dependency refresh (minor-patch).

  Held back: `@mastra/code-sdk` stays at 1.14.0 via a root `pnpm.overrides` entry.

  From 1.16.0, `@mastra/code-sdk` declares `@mastra/core` as a peer (`>=1.80.0`)
  instead of an exact dependency, so pnpm binds it to this workspace's deliberately
  pinned `@mastra/core@1.66.0` — a version whose "exports" map does not define the
  `./knowledge` subpath that code-sdk's dist imports, which makes importing
  `@agentproto/adapter-mastracode-inprocess` (and every CLI test that imports it)
  fail with `Package subpath './knowledge' is not defined by "exports"`. 1.14.0 is
  the resolution this lockfile already proved green, so the hold pins it exactly
  rather than float onto an untested 1.15.x. Lift the hold once the
  mastracode-inprocess adapter moves to a `@mastra/core` that exports
  `./knowledge` (>= 1.78.0).
  - @agentproto/workflow-runtime@0.21.2

## 0.1.26

### Patch Changes

- Updated dependencies [57396eb]
  - @agentproto/workflow-runtime@0.21.1

## 0.1.25

### Patch Changes

- Updated dependencies [0380c2b]
  - @agentproto/workflow-runtime@0.21.0

## 0.1.24

### Patch Changes

- @agentproto/workflow-runtime@0.20.3

## 0.1.23

### Patch Changes

- @agentproto/workflow-runtime@0.20.2

## 0.1.22

### Patch Changes

- @agentproto/workflow-runtime@0.20.1

## 0.1.21

### Patch Changes

- Updated dependencies [8b228b0]
- Updated dependencies [8b228b0]
  - @agentproto/workflow-runtime@0.20.0

## 0.1.20

### Patch Changes

- 74f982c: Weekly dependency refresh (minor/patch within declared ranges) across the workspace. `@agentproto/runtime` moves to defuddle 0.19, which lifts a title-like `<h1>` into `title` instead of leading `text`, affecting `fetch_page`/`browser_extract_text` output.
- 74f982c: Weekly dependency refresh: minor/patch bumps within declared ranges across the workspace. `@agentproto/runtime` moves to defuddle 0.19 (GHSA-jg4p-g6xj-4qmf); `fetch_page`/`browser_extract_text` now return a title-like `<h1>` in `title` rather than repeating it at the top of `text`.
- Updated dependencies [74f982c]
- Updated dependencies [74f982c]
  - @agentproto/workflow-runtime@0.19.1

## 0.1.19

### Patch Changes

- Updated dependencies [c1e3dfd]
  - @agentproto/workflow-runtime@0.19.0

## 0.1.18

### Patch Changes

- Updated dependencies [fe3c879]
- Updated dependencies [ff572e6]
  - @agentproto/workflow-runtime@0.18.0

## 0.1.17

### Patch Changes

- Updated dependencies [dcf3f33]
  - @agentproto/workflow-runtime@0.17.2

## 0.1.16

### Patch Changes

- @agentproto/workflow-runtime@0.17.1

## 0.1.15

### Patch Changes

- Updated dependencies [4a833e9]
- Updated dependencies [3e61035]
  - @agentproto/workflow-runtime@0.17.0

## 0.1.14

### Patch Changes

- Updated dependencies [a68d1d6]
  - @agentproto/workflow-runtime@0.16.0

## 0.1.13

### Patch Changes

- Updated dependencies [036c9df]
  - @agentproto/workflow-runtime@0.15.0

## 0.1.12

### Patch Changes

- Updated dependencies [8518b3f]
  - @agentproto/workflow-runtime@0.14.0

## 0.1.11

### Patch Changes

- Updated dependencies [b0eeee7]
- Updated dependencies [8a29038]
- Updated dependencies [b9f9bb6]
  - @agentproto/workflow-runtime@0.13.1

## 0.1.10

### Patch Changes

- Updated dependencies [c3314bd]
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

## 0.1.9

### Patch Changes

- Updated dependencies [41b8b76]
- Updated dependencies [854db1f]
  - @agentproto/workflow-runtime@0.12.0

## 0.1.8

### Patch Changes

- c27f0b8: Weekly minor/patch dependency bumps across workspaces (zod, @mastra/*, react, yaml, claude-agent-sdk, etc.).
- Updated dependencies [c27f0b8]
  - @agentproto/workflow-runtime@0.11.1

## 0.1.7

### Patch Changes

- Updated dependencies [c809f12]
  - @agentproto/workflow-runtime@0.11.0

## 0.1.6

### Patch Changes

- 2f37e7b: Bump third-party dependency versions (weekly deps update)
- Updated dependencies [2f37e7b]
  - @agentproto/workflow-runtime@0.10.1

## 0.1.5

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

## 0.1.4

### Patch Changes

- Updated dependencies [11b5564]
  - @agentproto/workflow-runtime@0.9.0

## 0.1.3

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
  - @agentproto/workflow-runtime@0.8.1

## 0.1.2

### Patch Changes

- Updated dependencies [b1a8b7e]
  - @agentproto/workflow-runtime@0.8.0

## 0.1.1

### Patch Changes

- Updated dependencies [087f0ea]
- Updated dependencies [5e75a57]
- Updated dependencies [2962637]
  - @agentproto/workflow-runtime@0.7.0

## 0.1.0

### Minor Changes

- d973ce1: WORKFLOW.md → Mastra createWorkflow / Vercel AI SDK export projections

### Patch Changes

- Updated dependencies [23fa73e]
  - @agentproto/workflow-runtime@0.6.0
