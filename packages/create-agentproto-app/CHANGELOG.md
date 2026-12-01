# create-agentproto-app

## 0.3.13

### Patch Changes

- Updated dependencies [d4fc593]
  - @agentproto/app-client@0.6.1

## 0.3.12

### Patch Changes

- Updated dependencies [a98623c]
- Updated dependencies [7bbbeee]
- Updated dependencies [8e61d2f]
  - @agentproto/app-client@0.6.0

## 0.3.11

### Patch Changes

- Updated dependencies [89258dd]
  - @agentproto/app-client@0.5.1

## 0.3.10

### Patch Changes

- Updated dependencies [bb3cc99]
  - @agentproto/app-client@0.5.0

## 0.3.9

### Patch Changes

- Updated dependencies [97a0074]
- Updated dependencies [97a0074]
- Updated dependencies [0865827]
  - @agentproto/app-client@0.4.4

## 0.3.8

### Patch Changes

- Updated dependencies [a33bdeb]
  - @agentproto/app-client@0.4.3

## 0.3.7

### Patch Changes

- d7f5063: Replace the stale `pb-build-app` skill with the rewritten `agentproto-apps` authoring skill (updating the manifest, README, and every cross-reference), and fix the book/react-ts/vanilla scaffold templates' invalid `cost_class: cheap` to the accepted `trivial`.
- d7f5063: Replace the stale `pb-build-app` skill with the rewritten `agentproto-apps` authoring skill, and fix the scaffold templates' invalid `cost_class: cheap` to `trivial`.

## 0.3.6

### Patch Changes

- 74f982c: Weekly dependency refresh (minor/patch within declared ranges) across the workspace. `@agentproto/runtime` moves to defuddle 0.19, which lifts a title-like `<h1>` into `title` instead of leading `text`, affecting `fetch_page`/`browser_extract_text` output.
- Updated dependencies [74f982c]
- Updated dependencies [74f982c]
  - @agentproto/app-client@0.4.2

## 0.3.5

### Patch Changes

- Updated dependencies [88f2836]
  - @agentproto/app-client@0.4.1

## 0.3.4

### Patch Changes

- Updated dependencies [4e398a9]
  - @agentproto/app-client@0.4.0

## 0.3.3

### Patch Changes

- Updated dependencies [c27f0b8]
  - @agentproto/app-client@0.3.3

## 0.3.2

### Patch Changes

- Updated dependencies [b51f116]
- Updated dependencies [b51f116]
  - @agentproto/app-client@0.3.2

## 0.3.1

### Patch Changes

- Updated dependencies [81752fa]
- Updated dependencies [2f37e7b]
  - @agentproto/app-client@0.3.1

## 0.3.0

### Minor Changes

- 4d01e5c: Add the "book contract" — optional `category` + `library.books` fields to app definitions, allowing apps to self-identify as book bundles for catalog/library substrates. Includes validation, round-trip support, and a new `--template book` option in create-agentproto-app, bundled with an `install-agentproto-app` skill for tier-1 installs.

### Patch Changes

- 3e30df8: `agentproto app init <template> [dir]` — scaffold an app from a template
  (react-ts | vanilla | book | trame) by wrapping `create-agentproto-app`'s
  `scaffoldApp`; the new `trame` template emits the minimal AIP app trame
  (one agent, one workflow with a harness-pinned agent step + gate, a
  single-file UI stage board, an example gate, the verify umbrella, the
  data-plane key dictionary, and a node:test suite).

  `agentproto app validate [dir] [--json]` — check an app against the
  loaders: `loadAppHandle`, every declared workflow via `loadWorkflow`,
  `ui.tools` entries against the known daemon tool surface (plus `app_*`),
  `data/DATA.md` presence when `data.dir` is declared, and the APP.md
  `verify.command` run argv-split (no shell) from the app dir with its exit
  code propagated.

- aff7794: Add `@agentproto/app-client/runner-select` — a shared harness+model selector for app UIs that discovers installed harnesses via `adapter_list` + `harness_preset_list`, eliminating per-app picker implementations. Automatically injected into every app UI alongside the McpApp bridge. Supporting changes: `adapter_list` summary mode for lightweight UI projections, harness preset profile status enrichment (disabled/missing flags), early validation of default preset profiles during spawn, and discovery tool allowlisting for all app UIs.
- Updated dependencies [aff7794]
  - @agentproto/app-client@0.3.0

## 0.2.2

### Patch Changes

- Updated dependencies [f0c51a7]
  - @agentproto/app-client@0.2.2

## 0.2.1

### Patch Changes

- Updated dependencies [b95e23b]
  - @agentproto/app-client@0.2.1

## 0.2.0

### Minor Changes

- c33e432: Add `@agentproto/app-client` — a typed client for the `window.McpApp` bridge with TanStack Query React hooks supporting host/bridge/standalone mode fallback.

  Add `create-agentproto-app` — a CLI scaffolder for new agentproto agent apps with Vite + React + TanStack Router/Query UI.

  Add `app build`, `app dev`, `app pack`, `app serve` CLI verbs to build, develop, package, and serve agent apps. Refactor `app-serve.ts` exports to share bridge logic with `app dev`.

- f3fa4e6: Add --template vanilla, stamp app-client version, honour ui.port in app dev

### Patch Changes

- Updated dependencies [c33e432]
  - @agentproto/app-client@0.2.0
