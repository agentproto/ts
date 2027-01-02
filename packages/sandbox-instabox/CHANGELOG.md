# @agentproto/sandbox-instabox

## 0.3.0

### Minor Changes

- 470a436: Use the shared `bootstrapDaemon` helper from `@agentproto/sandbox` for the CLI install, 0600 env file, systemd unit, start and health probe, keeping the provider behavior unchanged. This removes the duplicated root helper exports `buildCliInstallCommand`, `environmentFileContents` and `writeDaemonUnitCommand` (no workspace package imported them); the shared helper owns that behavior. Env keys that are not valid shell identifiers and multi-line env values are now rejected by the shared helper's validation.

### Patch Changes

- 70536fd: `SandboxProvider.probe()` now reports a provider-neutral `SandboxStatus`
  (`running`, `paused`, `stopped`, `failed`, `gone`) next to the verbatim
  `state`, plus optional `endsAt` / `onTimeout` (filled by e2b). The box
  provider gains a `probe()`, so the runtime can now tell whether a box sandbox
  still exists. The conformance suite checks the new status.
- ca76392: Add a shared sandbox provider conformance suite (`@agentproto/sandbox/conformance`) that checks the `SandboxProvider`/`BootedSandbox` contract (boot, exec, file round-trip, stop idempotency, quota error mapping, teardown, and capability-gated pause/connect/expose). Wire it into the instabox, box, and daytona provider test suites with their existing fakes, and document an env-gated integration template.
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

## 0.2.29

### Patch Changes

- Updated dependencies [ce7f029]
- Updated dependencies [948d57b]
- Updated dependencies [00f6047]
  - @agentproto/sandbox@1.1.0

## 0.2.28

### Patch Changes

- Updated dependencies [5c6e629]
- Updated dependencies [fae136d]
- Updated dependencies [16ee026]
  - @agentproto/sandbox@1.0.20

## 0.2.27

### Patch Changes

- Updated dependencies [ff5d4ba]
  - @agentproto/sandbox@1.0.19

## 0.2.26

### Patch Changes

- @agentproto/sandbox@1.0.18

## 0.2.25

### Patch Changes

- @agentproto/sandbox@1.0.17

## 0.2.24

### Patch Changes

- @agentproto/sandbox@1.0.16

## 0.2.23

### Patch Changes

- @agentproto/sandbox@1.0.15

## 0.2.22

### Patch Changes

- @agentproto/sandbox@1.0.14

## 0.2.21

### Patch Changes

- Updated dependencies [386d931]
  - @agentproto/sandbox@1.0.13

## 0.2.20

### Patch Changes

- @agentproto/sandbox@1.0.12

## 0.2.19

### Patch Changes

- @agentproto/sandbox@1.0.11

## 0.2.18

### Patch Changes

- @agentproto/sandbox@1.0.10

## 0.2.17

### Patch Changes

- @agentproto/sandbox@1.0.9

## 0.2.16

### Patch Changes

- 0223ee2: First release through npm trusted publishing (OIDC): published by the Release workflow without a stored npm token, with provenance. No code change.
- Updated dependencies [0223ee2]
  - @agentproto/sandbox@1.0.8

## 0.2.15

### Patch Changes

- d4fc593: Weekly dependency refresh (minor-patch).
- Updated dependencies [d4fc593]
  - @agentproto/sandbox@1.0.7

## 0.2.14

### Patch Changes

- @agentproto/sandbox@1.0.6

## 0.2.13

### Patch Changes

- @agentproto/sandbox@1.0.5

## 0.2.12

### Patch Changes

- @agentproto/sandbox@1.0.4

## 0.2.11

### Patch Changes

- @agentproto/sandbox@1.0.3

## 0.2.10

### Patch Changes

- @agentproto/sandbox@1.0.2

## 0.2.9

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

- Updated dependencies [5b792bc]
  - @agentproto/sandbox@1.0.1

## 0.2.8

### Patch Changes

- Updated dependencies [c6d6c8f]
  - @agentproto/sandbox@1.0.0

## 0.2.7

### Patch Changes

- Updated dependencies [d7b0174]
- Updated dependencies [0fcf3f4]
  - @agentproto/sandbox@0.16.1

## 0.2.6

### Patch Changes

- Updated dependencies [c0dc0c8]
- Updated dependencies [9fcc8aa]
  - @agentproto/sandbox@0.16.0

## 0.2.5

### Patch Changes

- Updated dependencies [e395b66]
  - @agentproto/sandbox@0.15.0

## 0.2.4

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

## 0.2.3

### Patch Changes

- Updated dependencies [43e1fbc]
- Updated dependencies [e4d1185]
- Updated dependencies [ab53381]
- Updated dependencies [43e1fbc]
- Updated dependencies [ab53381]
- Updated dependencies [e4d1185]
- Updated dependencies [fb025f0]
- Updated dependencies [a63eafb]
  - @agentproto/sandbox@0.13.0

## 0.2.2

### Patch Changes

- @agentproto/sandbox@0.12.2

## 0.2.1

### Patch Changes

- Updated dependencies [9ebf51d]
  - @agentproto/sandbox@0.12.1

## 0.2.0

### Minor Changes

- 629e42c: Add the InstaBox sandbox provider (`@agentproto/sandbox-instabox`, AIP-36).

  - New `SandboxQuotaError` in `@agentproto/sandbox` and a `truncated` flag on `SandboxExecResult`.
  - `instaboxSandboxProvider` boots an InstaBox VM (always `vault:false`, `onTimeout:"kill"`), installs the agentproto daemon as a systemd unit with a 0600 EnvironmentFile, publishes the daemon port through the public edge, never suspends boxes, deletes the machine on boot failure, and maps account-quota failures to `SandboxQuotaError`.
  - Registered in the runtime provider catalog and the CLI (credential env key `INSTABOX_API_KEY`).

### Patch Changes

- 629e42c: Fix reattach and event streaming against a gated sandbox daemon, and a silent readFile failure.

  - `SandboxAgentSessionHost` exposes `authHeaders`; the runtime sandbox proxy
    sends them on its raw HTTP reads (`GET /sessions/:id`, the backlog read and
    the SSE event stream). Without them a bearer-gated daemon (InstaBox) answered
    401, so a session could never be re-attached after a host restart and the
    event stream always fell back to polling.
  - InstaBox `readFile` guards its `dd | base64` pipeline with `test -r`, so a
    missing or unreadable file rejects instead of resolving to empty bytes.

- 629e42c: Harden the InstaBox daemon unit by running `agentproto serve` as the unprivileged `user` account (matching `@agentproto/sandbox-box`), remove a dead exit-code check in `readExistingAuthToken`, and add a harness regression test asserting `ConnectHarnessOptions.headers` reach the MCP transport.
- Updated dependencies [629e42c]
- Updated dependencies [629e42c]
- Updated dependencies [74f982c]
- Updated dependencies [629e42c]
- Updated dependencies [74f982c]
  - @agentproto/sandbox@0.12.0
