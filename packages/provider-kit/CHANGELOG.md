# @agentproto/provider-kit

## 0.9.1

### Patch Changes

- b65741a: New tunnel provider `cloudflare-token`: runs a Cloudflare tunnel created outside the daemon with its connector token, read from an owner-only `0600` file configured through `setup_tunnel_provider` (owner proof only). The token is passed to `cloudflared` via `TUNNEL_TOKEN` only and is never stored in the credentials file, echoed by a tool or logged. The tunnel refuses to start while the daemon's own fixed bearer token (`--auth-token` / `daemon.authToken`) is not active. Multi-field setup tools now declare their fields as optional in the shared schema and enforce requiredness per provider once the slug is known.

## 0.9.0

### Minor Changes

- 053219d: The daemon runs the `setup[]` steps (AIP-53) of an installed app. `app_setup_status` reads where setup stands and `app_setup_run` runs one step, some or all of them, with the answers passed in (`answers`, `yes`, `decline`, `force`, `only`, `dryRun`); `agentproto app setup <appId>` takes the same input. The steps `prompt` (no secret), `choice`, `external`, `check` and `auth-profile` are handled; any other kind (a secret `prompt`, `pairing`, `oauth`, `cmd`, `x-*`) fails with `setup_unsupported_step` while the other steps still run. The ledger is kept per app, workspace and user, with the status, fingerprint, slot name and non-secret answers of each step; a `check` is evaluated on every pass and never recorded as done, a lost ledger converges through the live probes, and the older harness ledger format is still read. `app_list` shows `setup: {state, pending}` beside each app that declares steps.

## 0.8.0

### Minor Changes

- 9b14e0b: `@agentproto/provider-kit` exports a typed `loadModule(spec, guard)` and a single `openSqlite()` for `node:sqlite`, replacing the per-adapter copies. The shared `WebSocketLike` now accepts the `ws` library and browser sockets directly, so callers no longer cast.

  Type note: the `WebSocketLike` exported by `@agentproto/acp/tunnel` no longer declares `removeEventListener` (the adapter never called it), so a value typed as that interface can no longer call it.

### Patch Changes

- 3852d25: Comments and READMEs now point at the new `docs/` sub-folder locations. No behaviour change.

## 0.7.2

### Patch Changes

- 0223ee2: First release through npm trusted publishing (OIDC): published by the Release workflow without a stored npm token, with provenance. No code change.

## 0.7.1

### Patch Changes

- d4fc593: Weekly dependency refresh (minor-patch).

## 0.7.0

### Minor Changes

- 765660d: Move the sandbox and tunnel families onto `makeProviderFamily()`, with no behavior change: same tool names, descriptions, results and hints. provider-kit gains an explicit `legacySetup` option that reproduces their setup semantics (a field without `required` is optional, re-setup replaces the stored creds, store and ledger errors propagate), `load` now also receives slugs outside the catalog (a composite slug such as `auto`), and `registerTools` accepts a missing `list`.
- 1741e68: Add `makeProviderFamily()`, the glue sandbox and tunnels each copied: static catalog, `supported | available | ready` listing, slug to provider resolution (built-ins or a dynamic import of the provider package), cross-provider setup schema and `setup`, and the MCP `list_*` / `setup_*` tools. Also add `makeEnvCredsStore` (read-only, environment variables), `makeMemoryCredsStore` and `makeMemorySetupLedger`, so a family runs with no daemon and no `~/.agentproto`. Purely additive; existing exports are unchanged.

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

## 0.6.0

### Minor Changes

- 3f90a9d: Adapter discovery accepts the canonical `harness-` prefix next to `adapter-` (AIP-70): `@agentproto/harness-<slug>` and `@<scope>/agentproto-harness-<slug>` packages are discovered alongside the `adapter-` spellings, the bare `@agentproto/harness` package never matches, and the `harness-` name wins on a same-slug collision.

## 0.5.0

### Minor Changes

- 76003b9: Declare native hook capabilities under `capabilities.hooks`, report them from harness capability discovery, and echo a session harness's declared hooks from `session_capabilities`.

## 0.4.7

### Patch Changes

- 74f982c: Weekly dependency refresh (minor/patch within declared ranges) across the workspace. `@agentproto/runtime` moves to defuddle 0.19, which lifts a title-like `<h1>` into `title` instead of leading `text`, affecting `fetch_page`/`browser_extract_text` output.
- 74f982c: Weekly dependency refresh: minor/patch bumps within declared ranges across the workspace. `@agentproto/runtime` moves to defuddle 0.19 (GHSA-jg4p-g6xj-4qmf); `fetch_page`/`browser_extract_text` now return a title-like `<h1>` in `title` rather than repeating it at the top of `text`.

## 0.4.6

### Patch Changes

- 88f2836: Weekly minor/patch dependency bumps across workspaces (@modelcontextprotocol/sdk 1.30.0 → 1.30.1, @anthropic-ai/claude-agent-sdk 0.3.282 → 0.3.283, turbo 2.10.12 → 2.11.5, @tauri-apps/* 2.12, @tanstack/react-query 5.104, e2b 2.51, @earendil-works/pi-tui 0.87, tsx 4.23.15, @types/vscode 1.138).

## 0.4.5

### Patch Changes

- f30c959: Tolerate `description: null` from the live Replicate API in the image:replicate generator, coercing it to an empty string instead of failing validation. Also test-only updates in provider-kit mocks and a type-cast adjustment in the mastra adapter.

## 0.4.4

### Patch Changes

- c27f0b8: Weekly minor/patch dependency bumps across workspaces (zod, @mastra/*, react, yaml, claude-agent-sdk, etc.).

## 0.4.3

### Patch Changes

- 2f37e7b: Bump third-party dependency versions (weekly deps update)

## 0.4.2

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

## 0.4.1

### Patch Changes

- c1399f3: Weekly dependency update: bump @modelcontextprotocol/sdk, @mastra/core and ecosystem packages, turbo, tsx, and React types to latest patch/minor versions within semver constraints.

## 0.4.0

### Minor Changes

- f3b54ad: Implement harness capability discovery — a new layer that answers "what can this adapter actually DO on this host right now" by discovering credentials, providers, model-discovery mechanisms, endpoint compatibility, and application contracts at runtime. Each adapter optionally exports a `<camelSlug>Capabilities` strategy that parses its native config/creds stores (e.g., `~/.gemini/settings.json`, `~/.hermes/auth.json`) to report live state. Falls back gracefully to a pure manifest projection when no strategy is available or it throws. Never surfaces raw credential values — only presence, fingerprints, and last-4 chars. Exposed via the new `harness_capabilities` MCP tool and `@agentproto/cli`'s `listHarnessCapabilities` function.

## 0.3.0

### Minor Changes

- 2f8ba2d: Stop misdirecting zero-credential agent-cli users to buy a subscription

## 0.2.1

### Patch Changes

- 7b53b8c: Relicense all packages from MIT to Apache-2.0

## 0.2.0

### Minor Changes

- b77a552: Rename adapter-kit → provider-kit; add adapter-kit@0.2.0 compatibility shim

### Patch Changes

- 6a0d8fe: Fix stale adapter-kit references in docs, README, and CHANGELOG header

## 0.1.0

### Minor Changes

- 250f474: Migrate tunnel providers onto a slug-keyed adapter-kit registry; ngrok now creatable end-to-end; third-party providers pluggable
- 0d3b8f9: Add @agentproto/adapter-kit and migrate tunnel/browser/CLI adapter families onto it
- 7fec1bc: Add multi-field makeSetupTool variant; migrate cloudflare-named to SetupField[]
- 4b2c9ec: Add opt-in checkDuringListing flag and AdapterEntry.checkFailed field
