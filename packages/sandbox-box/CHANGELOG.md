# @agentproto/sandbox-box

## 0.3.0

### Minor Changes

- 70536fd: `SandboxProvider.probe()` now reports a provider-neutral `SandboxStatus`
  (`running`, `paused`, `stopped`, `failed`, `gone`) next to the verbatim
  `state`, plus optional `endsAt` / `onTimeout` (filled by e2b). The box
  provider gains a `probe()`, so the runtime can now tell whether a box sandbox
  still exists. The conformance suite checks the new status.

### Patch Changes

- 1c55e02: Add `requireAuth` and `beforeConfigure` options to the shared `bootstrapDaemon` helper, and use the helper for `@agentproto/sandbox-box`'s CLI install, 0600 env file, systemd unit, setup commands, start and health probe. Box keeps its unauthenticated daemon and `box host` ordering, and env secrets now travel through Box's file API instead of exec command strings.
- 2739393: Add `@agentproto/sandbox-daytona`, a real Daytona sandbox provider (persistent sandbox, daemon behind a preview URL, pause/resume, exec, file transfer, exposed ports), wired into the sandbox catalog, the registry (`DAYTONA_API_KEY`, capabilities) and the CLI's bundled providers. Box is now called boat (boat.dev): labels and docs say so, `BOAT_API_KEY` is accepted as an alias of `BOX_API_KEY`, and the `box` slug, package and legacy API URL are unchanged.
- ca76392: Add a shared sandbox provider conformance suite (`@agentproto/sandbox/conformance`) that checks the `SandboxProvider`/`BootedSandbox` contract (boot, exec, file round-trip, stop idempotency, quota error mapping, teardown, and capability-gated pause/connect/expose). Wire it into the instabox, box, and daytona provider test suites with their existing fakes, and document an env-gated integration template.
- 9ef9da3: Require an auth token when starting the daemon on a non-loopback bind address, and raise the minimum `ws` dependency to `^8.23.4`. Box and Daytona sandboxes created by an earlier version have no daemon token, so reconnecting to them is now refused: recreate them (nothing is deleted automatically).
- Updated dependencies [df431a7]
- Updated dependencies [1c55e02]
- Updated dependencies [fb66f34]
- Updated dependencies [bbfd90c]
- Updated dependencies [5151bc0]
- Updated dependencies [10c391f]
- Updated dependencies [c8c0304]
- Updated dependencies [70536fd]
- Updated dependencies [ca76392]
- Updated dependencies [989b37b]
- Updated dependencies [9ef9da3]
  - @agentproto/sandbox@1.2.0

## 0.2.62

### Patch Changes

- Updated dependencies [ce7f029]
- Updated dependencies [948d57b]
- Updated dependencies [00f6047]
  - @agentproto/sandbox@1.1.0

## 0.2.61

### Patch Changes

- Updated dependencies [5c6e629]
- Updated dependencies [fae136d]
- Updated dependencies [16ee026]
  - @agentproto/sandbox@1.0.20

## 0.2.60

### Patch Changes

- Updated dependencies [ff5d4ba]
  - @agentproto/sandbox@1.0.19

## 0.2.59

### Patch Changes

- @agentproto/sandbox@1.0.18

## 0.2.58

### Patch Changes

- @agentproto/sandbox@1.0.17

## 0.2.57

### Patch Changes

- @agentproto/sandbox@1.0.16

## 0.2.56

### Patch Changes

- @agentproto/sandbox@1.0.15

## 0.2.55

### Patch Changes

- @agentproto/sandbox@1.0.14

## 0.2.54

### Patch Changes

- Updated dependencies [386d931]
  - @agentproto/sandbox@1.0.13

## 0.2.53

### Patch Changes

- @agentproto/sandbox@1.0.12

## 0.2.52

### Patch Changes

- @agentproto/sandbox@1.0.11

## 0.2.51

### Patch Changes

- @agentproto/sandbox@1.0.10

## 0.2.50

### Patch Changes

- @agentproto/sandbox@1.0.9

## 0.2.49

### Patch Changes

- 0223ee2: First release through npm trusted publishing (OIDC): published by the Release workflow without a stored npm token, with provenance. No code change.
- Updated dependencies [0223ee2]
  - @agentproto/sandbox@1.0.8

## 0.2.48

### Patch Changes

- d4fc593: Weekly dependency refresh (minor-patch).
- Updated dependencies [d4fc593]
  - @agentproto/sandbox@1.0.7

## 0.2.47

### Patch Changes

- @agentproto/sandbox@1.0.6

## 0.2.46

### Patch Changes

- @agentproto/sandbox@1.0.5

## 0.2.45

### Patch Changes

- @agentproto/sandbox@1.0.4

## 0.2.44

### Patch Changes

- @agentproto/sandbox@1.0.3

## 0.2.43

### Patch Changes

- @agentproto/sandbox@1.0.2

## 0.2.42

### Patch Changes

- Updated dependencies [5b792bc]
  - @agentproto/sandbox@1.0.1

## 0.2.41

### Patch Changes

- Updated dependencies [c6d6c8f]
  - @agentproto/sandbox@1.0.0

## 0.2.40

### Patch Changes

- Updated dependencies [d7b0174]
- Updated dependencies [0fcf3f4]
  - @agentproto/sandbox@0.16.1

## 0.2.39

### Patch Changes

- Updated dependencies [c0dc0c8]
- Updated dependencies [9fcc8aa]
  - @agentproto/sandbox@0.16.0

## 0.2.38

### Patch Changes

- Updated dependencies [e395b66]
  - @agentproto/sandbox@0.15.0

## 0.2.37

### Patch Changes

- 84ac51b: Move the typed session presets from `@agentproto/harness` to `@agentproto/session-presets`. This is step 1 of 2 for AIP-45: the presets moved to `@agentproto/session-presets`, and the name `@agentproto/harness` now carries the AIP-45 runner (see the aip-45 changeset). `@agentproto/worktree` now imports the new package. The sandbox providers only update a doc comment that names the package, so they take a patch bump to satisfy the changeset coverage gate.
- Updated dependencies [61e6068]
- Updated dependencies [1d7b55a]
- Updated dependencies [d3dd524]
- Updated dependencies [5ab8114]
- Updated dependencies [804db17]
- Updated dependencies [5ab8114]
- Updated dependencies [61e6068]
  - @agentproto/sandbox@0.14.0

## 0.2.36

### Patch Changes

- a63eafb: fix(sandbox): never lose work to a box that outlives its welcome — bounded pre-deadline checkpoints, host-side rescue push on a wedged low-disk session, release dead-session boxes, capacity-free teardown

  - A session's end-of-turn checkpoint raced the provider's reaper: the box
    hit its E2B lifetime mid-turn ("sandbox not found") and the periodic
    checkpoint had pushed nothing. The deadline-near checkpoint is now
    BOUNDED to the remaining lifetime minus a safety margin (it never runs
    past the deadline), and a renewal while a turn is in flight is retried
    instead of falling through to the checkpoint branch after one failure.
  - Low disk + a wedged session (ENOSPC never settles after interrupt):
    when a forced low-disk checkpoint does not secure the box's work, the
    proxy runs a HOST-side rescue push — `git add -A` + `commit
--no-verify` + force-push to a `rescue/<session>` branch, executed via
    `sandbox exec`, and emits the rescue outcome as an agent warning.
  - A session that DIED (crashed / killed / errored) used to leave its box
    paused and RAM-held (the computer provider kept answering "capacity
    exhausted (available 511)"). The watchdog-driven death now ends with
    `close({ deathRelease: true })`: checkpoint → notify → REALLY release
    the box (kill/stop, never a memory-holding pause).
  - Teardown and `sandbox rm --box` never need capacity: `SandboxProvider`
    gains an optional `remove(sandboxId)` that destroys the box on the
    control plane WITHOUT connecting to it (which used to RESUME a
    suspended computer just to delete it, needing free RAM first).
    `sandbox gc` / reaping prefers `remove`; a periodic automatic
    `sandbox gc` runs on the daemon (1 h cadence,
    `AGENTPROTO_SANDBOX_GC_INTERVAL_MS` overrides / disables) reaping
    boxes whose origin session is dead.

- Updated dependencies [43e1fbc]
- Updated dependencies [e4d1185]
- Updated dependencies [ab53381]
- Updated dependencies [43e1fbc]
- Updated dependencies [ab53381]
- Updated dependencies [e4d1185]
- Updated dependencies [fb025f0]
- Updated dependencies [a63eafb]
  - @agentproto/sandbox@0.13.0

## 0.2.35

### Patch Changes

- @agentproto/sandbox@0.12.2

## 0.2.34

### Patch Changes

- Updated dependencies [9ebf51d]
  - @agentproto/sandbox@0.12.1

## 0.2.33

### Patch Changes

- 74f982c: Weekly dependency refresh (minor/patch within declared ranges) across the workspace. `@agentproto/runtime` moves to defuddle 0.19, which lifts a title-like `<h1>` into `title` instead of leading `text`, affecting `fetch_page`/`browser_extract_text` output.
- 74f982c: Weekly dependency refresh: minor/patch bumps within declared ranges across the workspace. `@agentproto/runtime` moves to defuddle 0.19 (GHSA-jg4p-g6xj-4qmf); `fetch_page`/`browser_extract_text` now return a title-like `<h1>` in `title` rather than repeating it at the top of `text`.
- Updated dependencies [629e42c]
- Updated dependencies [629e42c]
- Updated dependencies [74f982c]
- Updated dependencies [629e42c]
- Updated dependencies [74f982c]
  - @agentproto/sandbox@0.12.0

## 0.2.32

### Patch Changes

- @agentproto/sandbox@0.11.2

## 0.2.31

### Patch Changes

- Updated dependencies [dc01c8b]
  - @agentproto/sandbox@0.11.1

## 0.2.30

### Patch Changes

- Updated dependencies [36dac26]
- Updated dependencies [795c382]
- Updated dependencies [e74439f]
  - @agentproto/sandbox@0.11.0

## 0.2.29

### Patch Changes

- Updated dependencies [877bc60]
- Updated dependencies [d7e24ba]
  - @agentproto/sandbox@0.10.0

## 0.2.28

### Patch Changes

- Updated dependencies [fdb7e74]
  - @agentproto/sandbox@0.9.0

## 0.2.27

### Patch Changes

- @agentproto/sandbox@0.8.5

## 0.2.26

### Patch Changes

- @agentproto/sandbox@0.8.4

## 0.2.25

### Patch Changes

- @agentproto/sandbox@0.8.3

## 0.2.24

### Patch Changes

- @agentproto/sandbox@0.8.2

## 0.2.23

### Patch Changes

- @agentproto/sandbox@0.8.1

## 0.2.22

### Patch Changes

- Updated dependencies [f6b1555]
- Updated dependencies [f6b1555]
  - @agentproto/sandbox@0.8.0

## 0.2.21

### Patch Changes

- @agentproto/sandbox@0.7.4

## 0.2.20

### Patch Changes

- @agentproto/sandbox@0.7.3

## 0.2.19

### Patch Changes

- @agentproto/sandbox@0.7.2

## 0.2.18

### Patch Changes

- @agentproto/sandbox@0.7.1

## 0.2.17

### Patch Changes

- Updated dependencies [b7b85d6]
  - @agentproto/sandbox@0.7.0

## 0.2.16

### Patch Changes

- @agentproto/sandbox@0.6.2

## 0.2.15

### Patch Changes

- @agentproto/sandbox@0.6.1

## 0.2.14

### Patch Changes

- Updated dependencies [e412bd8]
  - @agentproto/sandbox@0.6.0

## 0.2.13

### Patch Changes

- @agentproto/sandbox@0.5.3

## 0.2.12

### Patch Changes

- Updated dependencies [c27f0b8]
  - @agentproto/sandbox@0.5.2

## 0.2.11

### Patch Changes

- 750839b: Test-only: replace presence-only env gates for live e2e suites (moonshot, hermes bin, Box, e2b/OpenRouter) with runtime preflight credential/capability probes that skip loudly on definitively dead credentials and run honestly on ambiguity.
  - @agentproto/sandbox@0.5.1

## 0.2.10

### Patch Changes

- Updated dependencies [5c0acd2]
- Updated dependencies [d3f0e0d]
  - @agentproto/sandbox@0.5.0

## 0.2.9

### Patch Changes

- Updated dependencies [d034471]
- Updated dependencies [648e789]
- Updated dependencies [87a2814]
- Updated dependencies [834bfb8]
- Updated dependencies [feffc34]
  - @agentproto/sandbox@0.4.0

## 0.2.8

### Patch Changes

- 2f37e7b: Bump third-party dependency versions (weekly deps update)
- Updated dependencies [2f37e7b]
  - @agentproto/sandbox@0.3.1

## 0.2.7

### Patch Changes

- Updated dependencies [db90fb3]
- Updated dependencies [c71753a]
  - @agentproto/sandbox@0.3.0

## 0.2.6

### Patch Changes

- @agentproto/sandbox@0.2.6

## 0.2.5

### Patch Changes

- Updated dependencies [f0c51a7]
  - @agentproto/sandbox@0.2.5

## 0.2.4

### Patch Changes

- @agentproto/sandbox@0.2.4

## 0.2.3

### Patch Changes

- @agentproto/sandbox@0.2.3

## 0.2.2

### Patch Changes

- @agentproto/sandbox@0.2.2

## 0.2.1

### Patch Changes

- @agentproto/sandbox@0.2.1

## 0.2.0

### Minor Changes

- 9de8157: Add Box sandbox provider for ascii.dev Box cloud computers. The provider boots a Box, installs an always-on systemd unit for the agentproto daemon, and exposes the daemon's MCP endpoint via a stable hostname. Includes comprehensive test coverage for boot, connect, pause, and stop lifecycles.
- e81ad25: Add `agentproto sandbox attach` — Phase 1 of AIP-36 sandbox reconnect. New CLI verb and runtime primitives (`attachSandbox`, `buildMcpConfigSnippet`, `registerSandboxAttachTool`) for connecting to already-existing sandboxes without tearing them down. Returns durable, token-gated connection descriptors for any MCP client to use directly. Extends `SandboxProvider` with optional `connect()` method for resume-after-pause workflows, and adds token capture from Box's `--private` and e2b's traffic restriction.
- 15abbee: Add `--keep-alive` flag to `agentproto sandbox attach` for always-on rendezvous model. Keeps sandboxes indefinitely awake using provider-specific mechanisms (e.g., Box's `ttlSeconds: null` no-auto-stop) instead of letting the provider's idle/TTL auto-stop reclaim them.

### Patch Changes

- 013e7b3: Carry provider auth headers through attach; fix Box boot auth
- 7f42bc2: Retry transient failures in ascii.dev Box API calls with jittered exponential backoff. Network timeouts, FetchErrors, and 5xx/429 HTTP responses are retried up to 5 times; terminal errors (404, other 4xx) fail fast. All wrapped operations (get, remove, stop, resume) are idempotent on ascii.dev, so retrying is safe and prevents billable boxes from being left running on timeout.
- cce3546: ## Progressive Sessions Webview Loading

  Introduces a new `GET /sessions/summaries` endpoint on the runtime that returns lightweight `SessionSummary` projections with pagination support. The VS Code Sessions webview now uses this endpoint to load the first page (50 summaries) instantly, then offers a "Load more" affordance for older sessions, improving first-paint performance when the daemon holds hundreds of sessions.

  ### Runtime (@agentproto/runtime)
  - Added `SessionSummary` interface — a lightweight projection of `SessionDescriptor` excluding large resume/transcript/policy context
  - Added `listSummaries()` method to `SessionsRegistry` with `limit`/`offset` pagination
  - Added `GET /sessions/summaries` HTTP endpoint

  ### VS Code Extension (agentproto-vscode)
  - Refactored Sessions webview to consume `SessionSummary` instead of full `SessionDescriptor`
  - Implemented progressive loading: bounded first page + "Load more" button
  - Pending optimistic rows merged from store on each render for instant spawn feedback
  - Intelligent refresh: re-fetches the currently loaded slice on SessionStore changes
  - Removed workspace dropdown filter (simplification for paginated model)

  ### Sandbox Box (@agentproto/sandbox-box)
  - Fixed flaky test: strip ANSI color codes from stdout when `FORCE_COLOR=1` is set

- Updated dependencies [013e7b3]
- Updated dependencies [e81ad25]
- Updated dependencies [15abbee]
  - @agentproto/sandbox@0.2.0
