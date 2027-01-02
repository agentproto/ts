# create-agentproto-app

## 0.6.1

### Patch Changes

- e2701b4: `agentproto install codex` no longer prints a misleading version-check warning when the OpenAI Codex CLI is missing and about to be installed. `agentproto app install` now prints a short summary with the installed app version, data directory and open address; pass `--json` for the full install record. The React app template now renders agent start errors as readable alerts instead of raw JSON.
- 9595725: Give the default starter a responsive, light and dark question page with example prompts and a dedicated agent reply card.

## 0.6.0

### Minor Changes

- 2b413b4: A generated app now runs on the coding agent installed and signed in on the machine, not on Claude: every template's agent says `model: auto`. The `react-ts` template ships an "Ask the agent" button that starts the agent with `app_run` and shows its reply, reads the reply with `agent_output` (listed in `ui.tools`), and stops polling once `app_status` says the run is over. Its `pnpm-workspace.yaml` lets esbuild run its install script, so `pnpm install` ends without an error on recent pnpm. The next steps show `pnpm install` only when pnpm is installed and `npm install --prefix ui` otherwise, and say a daemon and a signed-in agent are needed.

### Patch Changes

- 084dd94: An app page now gets the daemon tool's real answer: `callTool` opens the second MCP envelope the daemon's app tool route puts around it, so the dashboard finds the session it started. The generated react-ts dashboard shows the agent's answer alone (not the raw log or the priming prompt), its next-steps text says to run `agentproto daemon install` (registers and starts the daemon; safe to repeat) then `agentproto doctor`, and `agentproto app install` prints the app's address.

## 0.5.1

### Patch Changes

- c87d68b: Fix the first-run experience for new users. The `@agentproto/sdk` README example now declares the tool with `defineTool` and gives it a body through a driver (`implementTool` + `defineDriver` + `runTool`), instead of passing `execute` to `defineTool`, which throws. `create-agentproto-app` lists the `trame` template in `--help`, prints next steps that match what `trame` generates (no `pnpm install`: it has no `package.json`), and says where the `agentproto` command comes from (`npm i -g @agentproto/cli`).

  The `@agentproto/tool` README shows the same fix: a contract-only `defineTool`, a body bound with `implementTool` + `defineDriver` and called through `runTool`, and a corrected description of what `runTool` does (the handle has no `execute` method).

## 0.5.0

### Minor Changes

- ef061cb: The `react-ts` template now depends on `@agentproto/sdk` and imports the app bridge client from `@agentproto/sdk/client` and the React hooks from `@agentproto/sdk/client/react`, instead of `@agentproto/app-client`. The scaffolded `ui/package.json` pins the SDK version this scaffolder was built against. `create-agentproto-app` itself no longer depends on `@agentproto/app-client`.

## 0.4.2

### Patch Changes

- Updated dependencies [0994a9b]
  - @agentproto/app-client@0.7.1

## 0.4.1

### Patch Changes

- Updated dependencies [af50e41]
- Updated dependencies [e24c060]
  - @agentproto/app-client@0.7.0

## 0.4.0

### Minor Changes

- e1e85fc: AIP-53 lot A7: the `data` block and its DATA.md dictionary.

  `@agentproto/app` reads and validates the new `data` keys (`dictionary`, `config { example, file }`, `seed`, `enforce`), parses the DATA.md `entries` header (top-level `path` + `durability: durable | cache | secret`) and exposes the matching helpers. `@agentproto/runtime` refuses a NEW install whose declared `data` block has no readable dictionary (an already-installed app keeps its installation with an alert), reads the dictionary at write time (`enforce: warn` logs and reports a warning, `strict` refuses an undeclared top-level entry), never returns a `secret` entry from `app_data_read`, and copies `data.seed` into the data dir at first initialization without overwriting on replay. `@agentproto/cli` applies the same dictionary rule in `app validate`. The `create-agentproto-app` trame template ships its dictionary at `.agentproto/DATA.md` with the new `entries` header.

- 6c16ee8: Add the "example followed, real config ignored" rule for an app's `data.config`, using the canonical AIP-53 `{ example, file }` pair (both required, both app-relative paths with no absolute path and no `..`). `example` is the committed example tracked in the app's code dir; `file` is the REAL config resolved in the data dir only. Installing an app whose declared example is missing from code now fails with a clear message. On first initialization the daemon seeds the real file in the data dir from the example without overwriting an existing file, and `app_list` reports `configPending: true` (with `configFile`) until the real file diverges from the shipped example, so an app that is not configured yet shows up without ever being refused. `agentproto app validate` now fails when the declared example is missing, and when the real config file (`config.file`) sits in the app's code dir without being git-ignored (it belongs in the data dir); the trame template ships `config.example.json`, declares `config: { example: config.example.json, file: config.json }`, and ignores `config.json` plus the data dir (keeping `data/DATA.md` tracked).

### Patch Changes

- 0223ee2: First release through npm trusted publishing (OIDC): published by the Release workflow without a stored npm token, with provenance. No code change.
- Updated dependencies [0223ee2]
  - @agentproto/app-client@0.6.2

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
