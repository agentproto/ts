# @agentproto/sandbox

## 1.2.0

### Minor Changes

- 1c55e02: Add `requireAuth` and `beforeConfigure` options to the shared `bootstrapDaemon` helper, and use the helper for `@agentproto/sandbox-box`'s CLI install, 0600 env file, systemd unit, setup commands, start and health probe. Box keeps its unauthenticated daemon and `box host` ordering, and env secrets now travel through Box's file API instead of exec command strings.
- fb66f34: Add `bootstrapDaemon`, a shared daemon-bootstrap helper for sandbox providers: install the agentproto CLI, write the auth token to a 0600 env file, install a `systemd` or detached-loop supervisor, probe `/health`, and return the MCP URL with typed errors.
- bbfd90c: Pass the daemon token through a file: before starting `agentproto serve`, the
  shared bootstrap and the `computer` provider write it to `daemon.authToken` in
  the box's `config.json` (mode 0600). `@agentproto/sandbox` exports
  `daemonAuthConfigCommand` for providers that start the daemon themselves.

  `buildServeCommand` from `@agentproto/sandbox-computer` no longer takes a `token`:
  the box makes it and the provider reads it from its file.

- 5151bc0: Add a `detached-process` supervisor strategy to the shared `bootstrapDaemon` helper (provider-managed process handle, env passed directly, no env file, `requireAuth: false`) and use the helper for `@agentproto/sandbox-daytona`'s CLI install, setup commands and health probes. Daytona keeps its SDK `process.start` daemon handle, preview-URL exposure and persistent sandbox lifecycle; provider behavior is unchanged.
- 10c391f: Define a host-only sandbox egress credential capability with a typed refusal and support GitHub credential attachment, rotation, and revocation with E2B randomized placeholders.
- 70536fd: `SandboxProvider.probe()` now reports a provider-neutral `SandboxStatus`
  (`running`, `paused`, `stopped`, `failed`, `gone`) next to the verbatim
  `state`, plus optional `endsAt` / `onTimeout` (filled by e2b). The box
  provider gains a `probe()`, so the runtime can now tell whether a box sandbox
  still exists. The conformance suite checks the new status.
- ca76392: Add a shared sandbox provider conformance suite (`@agentproto/sandbox/conformance`) that checks the `SandboxProvider`/`BootedSandbox` contract (boot, exec, file round-trip, stop idempotency, quota error mapping, teardown, and capability-gated pause/connect/expose). Wire it into the instabox, box, and daytona provider test suites with their existing fakes, and document an env-gated integration template.

### Patch Changes

- df431a7: Publishing a local app no longer reports an address that does not answer.

  - `agentproto app serve` inside an E2B sandbox prints its `https://<port>-<sandboxId>.e2b.app/` address. On the default loopback bind, E2B publishes the page but tool calls are refused there, so it also prints the command with `--host 0.0.0.0` and where the access token is. The default bind is unchanged.
  - A quick tunnel is `active` only once its public URL has answered an HTTP request. A URL not answering within 40 s comes back `starting` and turns `active` when it does, or `error` after 10 more minutes. `remote_status` says `pending` meanwhile.

- c8c0304: Add host-managed GitHub App grants for one repository per sandbox, including CLI commands, credential renewal, durable revocation, and an audit journal. Allow E2B to recover from an interrupted credential attachment.
- 989b37b: The sandbox work archive leaves the box daemon's own files, at the root of the
  box's home, out, and any `app-serve.token`. The box daemon's `config.json` is replaced atomically. A failed
  `computer` boot writes its diagnostics to the boot log, no longer into the error.
- 9ef9da3: Require an auth token when starting the daemon on a non-loopback bind address, and raise the minimum `ws` dependency to `^8.23.4`. Box and Daytona sandboxes created by an earlier version have no daemon token, so reconnecting to them is now refused: recreate them (nothing is deleted automatically).
- Updated dependencies [10b8b9d]
- Updated dependencies [32ef6af]
- Updated dependencies [c96b589]
- Updated dependencies [e34144d]
- Updated dependencies [abf2e9e]
- Updated dependencies [8a36b4a]
  - @agentproto/worktree@0.32.0
  - @agentproto/workflow-runtime@0.27.0
  - @agentproto/secrets@2.7.1

## 1.1.0

### Minor Changes

- ce7f029: E2B boxes accept `config.network.exposeLocalhostPorts` (forwarded to `Sandbox.create`), start the in-box daemon with a generated bearer auth token in the box's `~/.agentproto/config.json` (mode 0600 enforced; unreadable config refused) and token file (outside workspaces, never in argv) returned as `BootedSandbox.token`, verify the running daemon's auth gate without killing it on a read error, mismatch or non-2xx/5xx gate answer, leave the daemon running during boot-time reattach, and expose `connectForExec` (with the full connect timeout) so one-shot `sandbox exec` never restarts a daemon. They reuse a stored daemon token when restarting a daemon, return only the verified daemon token (never a different traffic token), report the sandbox's real `lifecycle.autoResume` from `probe()` (absent stays absent; stamped as `sandboxAutoResume` by `sandbox list --reconcile` and cleared when gone or no longer reported). The e2b provider capabilities advertise `autoResume` and `exposeLocalhostPorts`, and `sandbox app serve` sends the box daemon auth headers.
- 00f6047: Keep provider-paused sandboxes when their daemons become unreachable. The
  watchdog checks provider state before probing the box daemon or releasing it, so a paused box is neither woken by health probes (traffic-triggered resume) nor treated as dead.

  Add durable retention for E2B sandboxes with `sandbox.config.retain: true`.
  Retained boxes pause during session teardown and garbage collection and have
  no paused expiry. Use `agentproto sandbox protect <sandboxId>` to protect
  an existing box and check whether provider-side expiry could be removed.

### Patch Changes

- 948d57b: e2b boxes get a paused retention. A box is created with `lifecycle.onTimeout: "pause"`, so an expired box is parked with its disk and memory instead of being destroyed — and e2b keeps a paused box until it is killed, with no time-to-live of its own, so every abandoned session left one behind forever. Every `"pause"` boot now also sends `lifecycle.pausedRetentionMs`, tunable with `config.pausedRetentionMs`: 7 days by default, so a box resumed within the week still has its state; `null` keeps paused boxes indefinitely, which is e2b's own default and this provider's behaviour before the option existed. The value must be a whole number of seconds inside e2b's bounds, 1 hour to 100 years — anything else fails the boot with the accepted range instead of degrading into "no retention" — and a `config.onTimeout: "kill"` box sends none, since it never pauses. `connect()` does not re-set it: the retention is a create-time property that survives a resume, and e2b restarts its clock each time a run of the box ends, so a reconnected box must not have a setting written onto it by a call that did not create it.
- Updated dependencies [02533bd]
- Updated dependencies [86a79f0]
- Updated dependencies [39bc96b]
- Updated dependencies [73adb50]
- Updated dependencies [b3fc955]
- Updated dependencies [f2674b9]
- Updated dependencies [578aba9]
  - @agentproto/secrets@2.7.0
  - @agentproto/worktree@0.31.0
  - @agentproto/manifest@0.6.0
  - @agentproto/workflow-runtime@0.26.1

## 1.0.20

### Patch Changes

- 5c6e629: Documentation sync with the latest release: root/package READMEs and CLI docs aligned with the published CHANGELOG entries. No runtime change.
- fae136d: Remove the unused `gray-matter` dependency from packages that no longer import it. No behavior change.
- 16ee026: Read and write front matter through the shared YAML-only reader: `@agentproto/doctype/front-matter` (re-exported as `@agentproto/manifest/front-matter`). A header in another language is refused with an error. Generated packages from `scaffold-aip` use it too.
- Updated dependencies [fae136d]
- Updated dependencies [1ba82aa]
- Updated dependencies [179b4ed]
- Updated dependencies [16ee026]
- Updated dependencies [470041a]
  - @agentproto/secrets@2.6.4
  - @agentproto/workflow-runtime@0.26.0
  - @agentproto/worktree@0.30.2
  - @agentproto/doctype@0.4.0
  - @agentproto/manifest@0.5.0

## 1.0.19

### Patch Changes

- ff5d4ba: A failed `connect()` to an existing e2b box no longer destroys it. The box is kept, and the error names it and says it still exists: a box the connect woke up is paused again, a box that was already running is left running until its lifetime ends. Only a failed `boot()` destroys the box it just created.

  Providers can now implement `pause(sandboxId)`, a control-plane pause that needs no healthy daemon. The sandbox gc uses it when a dead session's box must be paused, so a box with a broken daemon is not woken again on every pass.

- Updated dependencies [dba8709]
- Updated dependencies [d5d564c]
- Updated dependencies [57c159d]
- Updated dependencies [659292b]
  - @agentproto/workflow-runtime@0.25.0
  - @agentproto/worktree@0.30.1
  - @agentproto/secrets@2.6.3

## 1.0.18

### Patch Changes

- Updated dependencies [e0814b7]
- Updated dependencies [bf257ba]
- Updated dependencies [cf3a2a8]
- Updated dependencies [b5782a3]
- Updated dependencies [19245c8]
- Updated dependencies [957b861]
- Updated dependencies [933276c]
- Updated dependencies [0de520a]
- Updated dependencies [d1a7d07]
  - @agentproto/worktree@0.30.0
  - @agentproto/workflow-runtime@0.24.0
  - @agentproto/secrets@2.6.2

## 1.0.17

### Patch Changes

- @agentproto/secrets@2.6.1

## 1.0.16

### Patch Changes

- Updated dependencies [5fb7885]
- Updated dependencies [8429fab]
  - @agentproto/worktree@0.29.0

## 1.0.15

### Patch Changes

- Updated dependencies [5afa66e]
- Updated dependencies [c2c4620]
- Updated dependencies [7e75691]
  - @agentproto/secrets@2.6.0
  - @agentproto/worktree@0.28.0
  - @agentproto/doctype@0.3.0
  - @agentproto/workflow-runtime@0.23.2
  - @agentproto/manifest@0.4.1

## 1.0.14

### Patch Changes

- Updated dependencies [40456cc]
- Updated dependencies [a11aa6f]
- Updated dependencies [c2bcc0c]
- Updated dependencies [954ec48]
- Updated dependencies [97e295f]
- Updated dependencies [e3f1d04]
  - @agentproto/worktree@0.27.0
  - @agentproto/workflow-runtime@0.23.1

## 1.0.13

### Patch Changes

- 386d931: New `fromFrontmatter(schema, define)` helper in `@agentproto/manifest` (root export and the dependency-free `@agentproto/manifest/from-frontmatter` subpath). The doctype packages build their handle from a parsed manifest through it instead of repeating `manifest.frontmatter as unknown as <Definition>`, and `scaffold-aip` generates new packages the same way. No runtime change: the helper calls `define(manifest.frontmatter)` exactly as before.
- Updated dependencies [2e32e63]
- Updated dependencies [4d6b4c5]
- Updated dependencies [386d931]
- Updated dependencies [f60fb39]
- Updated dependencies [d16db37]
- Updated dependencies [6b2ec6a]
  - @agentproto/worktree@0.26.0
  - @agentproto/workflow-runtime@0.23.0
  - @agentproto/manifest@0.4.0
  - @agentproto/secrets@2.5.1

## 1.0.12

### Patch Changes

- Updated dependencies [63a5f77]
- Updated dependencies [ba7ad47]
  - @agentproto/secrets@2.5.0

## 1.0.11

### Patch Changes

- Updated dependencies [4615d68]
- Updated dependencies [56b04d6]
  - @agentproto/secrets@2.4.0

## 1.0.10

### Patch Changes

- Updated dependencies [c64c93a]
- Updated dependencies [57ee077]
  - @agentproto/worktree@0.25.2
  - @agentproto/secrets@2.3.2

## 1.0.9

### Patch Changes

- Updated dependencies [aed5434]
  - @agentproto/worktree@0.25.1

## 1.0.8

### Patch Changes

- 0223ee2: First release through npm trusted publishing (OIDC): published by the Release workflow without a stored npm token, with provenance. No code change.
- Updated dependencies [8233c72]
- Updated dependencies [784e8a0]
- Updated dependencies [7982001]
- Updated dependencies [a9fed9f]
- Updated dependencies [0223ee2]
- Updated dependencies [b527dc7]
- Updated dependencies [b513d18]
- Updated dependencies [1af9da1]
  - @agentproto/worktree@0.25.0
  - @agentproto/workflow-runtime@0.22.0
  - @agentproto/doctype@0.2.2
  - @agentproto/secrets@2.3.1

## 1.0.7

### Patch Changes

- d4fc593: Weekly dependency refresh (minor-patch).
- Updated dependencies [84d8f26]
- Updated dependencies [d4fc593]
  - @agentproto/secrets@2.3.0
  - @agentproto/doctype@0.2.1
  - @agentproto/workflow-runtime@0.21.6
  - @agentproto/worktree@0.24.2

## 1.0.6

### Patch Changes

- @agentproto/secrets@2.2.4
- @agentproto/workflow-runtime@0.21.5
- @agentproto/worktree@0.24.1

## 1.0.5

### Patch Changes

- Updated dependencies [72e4161]
  - @agentproto/worktree@0.24.0

## 1.0.4

### Patch Changes

- @agentproto/secrets@2.2.3

## 1.0.3

### Patch Changes

- @agentproto/workflow-runtime@0.21.4
- @agentproto/worktree@0.23.2

## 1.0.2

### Patch Changes

- @agentproto/workflow-runtime@0.21.3
- @agentproto/worktree@0.23.1

## 1.0.1

### Patch Changes

- 5b792bc: Remove private product and repository names from comments, docs, examples and tests.

  `@agentproto/auth` no longer ships a vendor provider: the `acmeAuthProvider`-style builtin export is removed and `BUILTIN_AUTH_PROVIDERS` is empty, so the registry starts empty. A host declares its own provider with `parseAuthProviderManifest` (or `defineAuthProvider`) and `registerAuthProvider`, which already existed. Breaking for code that imported the old export or looked the old id up without registering it.

  `@agentproto/role-catalog`: the legacy role map export is now `LEGACY_OPERATOR_ROLE_MAP`.

  `@agentproto/apps` (session-steward): new `extraClosableOrigins` input appended to the closable origin list in force. The generic default roots are `orchestrator` and `orchestrator:*`; a host that stamps its own root label adds it with `extraClosableOrigins`.

  The private Replicate fine-tune entry is dropped from the model catalog.

- Updated dependencies [5b792bc]
- Updated dependencies [e3f1165]
- Updated dependencies [89258dd]
  - @agentproto/secrets@2.2.2
  - @agentproto/worktree@0.23.0
  - @agentproto/doctype@0.2.0
  - @agentproto/workflow-runtime@0.21.2

## 1.0.0

### Major Changes

- c6d6c8f: Follow the AIP-36, 41 and 45 rename of `adapter` to `harness`. Manifests accept only the canonical keys, with no alias and no deprecation period.

  Major for `@agentproto/routine`, `@agentproto/harness` and `@agentproto/sandbox`, because the shape they accept breaks: a manifest that was valid before is now rejected.

  - `@agentproto/routine`: a ROUTINE.md `target.agent` requires `harness`. `target.agent.adapter` is rejected with an error that names `target.agent.harness`. `TargetAgent.agent.adapter` becomes `harness`. A failing `target` now reports the arm the author meant instead of a bare "Invalid input".
  - `@agentproto/harness`: a HARNESS.md takes the root `harness` field (required when `protocol: proprietary`). The root `adapter` is rejected with an error that names `harness`. `AgentCliDefinition.adapter` becomes `harness`.
  - `@agentproto/sandbox`: `SandboxDefinition.config` takes `installHarnesses`. `defineSandbox` and `parseSandboxManifest` reject `config.installAdapters` with an error that names `installHarnesses` (`renamedSandboxKeyError`, `INSTALL_ADAPTERS_RENAMED`).
  - `@agentproto/runtime`: a sandbox spawn installs `config.installHarnesses`. Before, a canonical spec validated and then installed nothing. A spec still carrying `config.installAdapters` now fails with `sandbox_spec_invalid` before any box boots. Routine targets reach `agent_start` with `harness`.
  - `@agentproto/cli`: the registry resolver rewrites a proprietary handle's `harness` to its resolved path.
  - `@agentproto/adapter-pi`, `@agentproto/adapter-mastra-controller`, `@agentproto/adapter-mastracode-inprocess`: their manifests declare `harness` instead of `adapter`.

### Patch Changes

- Updated dependencies [3fb2162]
- Updated dependencies [57396eb]
  - @agentproto/worktree@0.22.0
  - @agentproto/workflow-runtime@0.21.1
  - @agentproto/secrets@2.2.1

## 0.16.1

### Patch Changes

- d7b0174: Stop a dead or dropped session from pinning a computer box. `sandbox_attach` rendezvous connects no longer take a session slot nobody can release, a failed `boot`/`connect` releases the slots it took, a throwing MCP `close()` can no longer skip the provider release, and the sandbox gc pass releases dead attachés' slots on boxes that stay in use (`releaseSession`), treats registry-absent sessions as dead (daemon opt-in, grace-limited) and runs its first pass two minutes after daemon start.
- 0fcf3f4: A placement-ladder rung that has a next rung no longer sits out the computer fleet's 12 minute `503 fleet-capacity` wait. The runtime passes the new `SandboxBootOpts.capacityWaitBudgetMs` (the rung's `agentStartTimeoutMs`, default 5 minutes) to every non-final rung; the computer provider then fails the rung at once when the refusal has no `Retry-After`, or waits once, capped by that budget, when it has one. The refusal reason (for example `no-active-host`) stays in the failure message and in the `[placement]` log line. A plain `sandbox` spawn and the last rung keep the existing wait.
- Updated dependencies [057c438]
  - @agentproto/worktree@0.21.1

## 0.16.0

### Minor Changes

- c0dc0c8: Add egress IP health ledger and cooldown-aware slot selection

### Patch Changes

- 9fcc8aa: Regenerate the sandbox frontmatter schema for the AIP-36 v1.4 `network.egressIp` description, documenting the `sandbox_egress_all_cooling` failure mode when every egress slot is cooling. Description-only change; no behavior difference.
- Updated dependencies [8d3a80e]
- Updated dependencies [29a0599]
- Updated dependencies [f12741f]
- Updated dependencies [440acad]
- Updated dependencies [0d39c7f]
- Updated dependencies [7b7e06b]
- Updated dependencies [35a339d]
- Updated dependencies [457da84]
- Updated dependencies [e65057d]
- Updated dependencies [6c86b8c]
- Updated dependencies [650fa3a]
- Updated dependencies [0bc7927]
- Updated dependencies [9a31444]
- Updated dependencies [0380c2b]
  - @agentproto/worktree@0.21.0
  - @agentproto/workflow-runtime@0.21.0

## 0.15.0

### Minor Changes

- e395b66: Tag e2b sandboxes with tenantId, owner and label metadata

### Patch Changes

- Updated dependencies [ac14e7d]
- Updated dependencies [467af3b]
- Updated dependencies [ac14e7d]
- Updated dependencies [a255a13]
- Updated dependencies [467af3b]
  - @agentproto/worktree@0.20.0
  - @agentproto/workflow-runtime@0.20.3

## 0.14.0

### Minor Changes

- 61e6068: Add common sandbox list and usage surface with W0b fields
- 1d7b55a: Add auto sandbox provider with capacity overflow from computer to e2b
- d3dd524: Align `SPEC_NAME` with the canonical AIP-70 names registry, add the `defineAuth` alias for `defineAuthProvider`, and point the runtime approval request at the accepted AIP-7.
- 804db17: Make computer sandbox boot visible, bounded, and honest about impossible capacity: register a `starting` session row before the box boots and adopt it once the driver session exists (with a new `sandbox` provisioning phase), give the whole provider boot one deadline that fails with a typed `sandbox_boot_timeout` naming the stuck phase, refuse requests above the tenant's total budget with `sandbox_capacity_exceeds_budget`, log one daemon line per boot phase through the new optional `SandboxBootOpts.log`, and abort a boot whose `starting` row is killed (provider create requests are aborted on a create-phase deadline, and a completed boot is torn down so a killed spawn can never resurrect). `sandbox-computer` also gains `ComputerControllerClient.getCapacity()`, the `bootDeadlineMs` config, and additive error fields (`budget`, `phase`, `timeoutMs`, `sandboxId`); its bump is `minor` because those exports are new.
- 61e6068: Add the common sandbox list and usage surface. `@agentproto/sandbox` gains the `SandboxBox` and `SandboxUsageWindow` types plus optional `list()`/`usage()` methods on `SandboxProvider`; `@agentproto/computer-api` gains the `GET /v1/usage` schemas/types and additive W0b list fields; `@agentproto/sandbox-computer` implements `list()`/`usage()` and `ComputerControllerClient.getUsage()`, keeping absent controller fields absent.

### Patch Changes

- 5ab8114: Switch the workspace dependents of the deprecated `@agentproto/define-doctype` shim to the canonical `@agentproto/doctype` package. Update dependency keys, import specifiers, tsup externals, and generated scaffolds; keep the shim and changelogs untouched.
- 5ab8114: Switch the workspace dependents of the deprecated `@agentproto/define-doctype` shim to the canonical `@agentproto/doctype` package: dependency keys, import specifiers, tsup externals, the lockfile, and the generated AIP scaffold. The shim itself and per-package changelogs are retained unchanged.
- Updated dependencies [8d8c10c]
- Updated dependencies [c6e0daa]
- Updated dependencies [e1fa90e]
- Updated dependencies [84ac51b]
- Updated dependencies [d3dd524]
- Updated dependencies [5ab8114]
- Updated dependencies [e1fa90e]
- Updated dependencies [f18edbc]
- Updated dependencies [5ab8114]
- Updated dependencies [c6e0daa]
- Updated dependencies [f18edbc]
  - @agentproto/doctype@0.2.0
  - @agentproto/worktree@0.19.1
  - @agentproto/secrets@2.2.0
  - @agentproto/workflow-runtime@0.20.2

## 0.13.0

### Minor Changes

- ab53381: Add AIP-36 v1.3 egress IP selection and typed capacity errors to the computer sandbox provider: `config.egressIp` / spec-level `network.egressIp` (`"shared"`, `"auto"`, `"dedicated"`, or a pool slot id) is validated and forwarded at create when not shared, `BootedSandbox.egressIp` reports the controller's `{id, publicIp} | null` on boot and connect, and controller failures map to typed `ComputerSandboxError` codes including `sandbox_capacity` with `resource`/`requested`/`available`/`retryAfterMs`.

  The provider validates the controller's `egressIp` field with the typed `@agentproto/computer-api` contract, so a malformed `egressIp` in a controller response fails the call instead of being ignored.

- ab53381: Add AIP-36 v1.3 egress IP selection and capacity errors to the computer sandbox provider: `config.egressIp` / spec-level `network.egressIp` (`"shared"`, `"auto"`, `"dedicated"`, or a pool slot id) is validated and forwarded at create when not shared, `BootedSandbox.egressIp` reports the controller's `{id, publicIp} | null` on boot and connect, and controller failures map to typed `ComputerSandboxError` codes including `sandbox_capacity` with `resource`/`requested`/`available`/`retryAfterMs`.

  The provider validates the controller's `egressIp` field with the typed `@agentproto/computer-api` contract, so a malformed `egressIp` in a controller response fails the call instead of being ignored.

- fb025f0: Provider-control-plane orphan GC: `agentproto sandbox gc` and the new `sandbox_gc` MCP tool sweep a provider for boxes it still holds (and still charges RAM for) that the daemon's sandbox registry never knew and that no live session references, listing them (state, age, memory) and deleting them with `remove(..., { force: true })` only under `--apply` (dry run by default).

  A candidate must be PAST A 15-MINUTE GRACE WINDOW (`ORPHAN_GRACE_MS`) and carry NO attached session (`sessions === 0`); the new `--include-attached` CLI flag (and the MCP tool's `includeAttached`) lifts the attached-session check explicitly. A box the provider does not date can never be proven stale and is never proposed. The shared gone-detection of the ledger gc (`GONE_RE`/`isGoneError`) now also decides "already disappeared" on the provider sweep, and a sweep that never ran (no daemon, no provider configured, no `listBoxes`) is reported as `not scanned` instead of "no orphan found".

  Adds `SandboxProvider.listBoxes`/`SandboxProviderBox`, the computer provider's `GET /v1/computers` listing (`ComputerControllerClient.listComputers`), the `computerListEntrySchema`/`computerListResponseSchema` contract, and the `--provider` / `--include-attached` CLI flags. A box held by a live session is never a candidate and a failing provider is reported without stopping the sweep of the others.

### Patch Changes

- 43e1fbc: Detach and tear down computer boxes on session kill, crash, and shared-box survivor teardown.
- e4d1185: Run `sandbox_exec` against an existing computer box without consuming a session slot or disturbing the in-box daemon: adds an optional `SandboxProvider.connectForExec` exec-only attach path and has `sandbox_exec` prefer it, falling back to `connect()` for providers that don't implement it. Note: the PR already carries an equivalent changeset (`.changeset/sandbox-exec-no-session-slot.md`); this file is only a reviewer handoff and may be dropped if the existing one is kept.
- 43e1fbc: Detach and tear down computer boxes on session kill, crash, and shared-box survivor teardown. A killed session on a shared box now releases its provider/controller slot without stopping the box under the survivors, an operator kill on an already-ended (crashed-adapter) sandbox row retries box teardown, and the computer provider's holder-scoped detach is idempotent. Adds an optional `detach()` seam to `BootedSandbox`/`SandboxAgentSessionHost`. Note: the PR already carries an equivalent changeset (`.changeset/computer-box-detach-leaks.md`); this file is only a reviewer handoff.
- e4d1185: Run sandbox_exec on a busy computer box without taking a session slot or disturbing its daemon.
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

- Updated dependencies [d1e8263]
- Updated dependencies [d1e8263]
- Updated dependencies [60b0d56]
  - @agentproto/worktree@0.19.0
  - @agentproto/workflow-runtime@0.20.1

## 0.12.2

### Patch Changes

- Updated dependencies [ed1462e]
- Updated dependencies [8b228b0]
- Updated dependencies [ed1462e]
- Updated dependencies [8b228b0]
  - @agentproto/worktree@0.18.0
  - @agentproto/workflow-runtime@0.20.0

## 0.12.1

### Patch Changes

- 9ebf51d: `computer` sandbox provider: session refcount. `config.maxSessions` is forwarded at create so the controller sizes the computer for it, boot and connect attach a session, pause and stop detach it, and the last session to stop removes the computer. A stop whose detach is not answered leaves the computer in place and reports it. A connect past the controller's cap is refused. A controller without the attach routes keeps the per-process count. `@agentproto/computer-api` gains `maxSessions` on the create request and `sessionsResponseSchema` for attach and detach.

  A daemon-connect failure on a freshly booted box now removes the box instead of pausing it; a reconnected box is still paused.

- Updated dependencies [4c5f6e4]
- Updated dependencies [57ae214]
- Updated dependencies [4c5f6e4]
  - @agentproto/worktree@0.17.0

## 0.12.0

### Minor Changes

- 629e42c: Add the InstaBox sandbox provider (`@agentproto/sandbox-instabox`, AIP-36).

  - New `SandboxQuotaError` in `@agentproto/sandbox` and a `truncated` flag on `SandboxExecResult`.
  - `instaboxSandboxProvider` boots an InstaBox VM (always `vault:false`, `onTimeout:"kill"`), installs the agentproto daemon as a systemd unit with a 0600 EnvironmentFile, publishes the daemon port through the public edge, never suspends boxes, deletes the machine on boot failure, and maps account-quota failures to `SandboxQuotaError`.
  - Registered in the runtime provider catalog and the CLI (credential env key `INSTABOX_API_KEY`).

### Patch Changes

- 629e42c: Present a gated sandbox daemon's auth on the runtime's own MCP connection.

  - `ConnectHarnessOptions`/`HarnessClient.connect` accept `headers`, passed to
    the Streamable HTTP transport's `requestInit`.
  - `connectDaemonAgentSessionHost` forwards them through.
  - `createSandboxAgentSessionHost` sends `BootedSandbox.authHeaders` (or
    `Authorization: Bearer <token>`) so providers whose daemon is gated at the
    box itself — InstaBox's per-box `--auth-token` behind a public, otherwise
    unauthenticated edge — authenticate instead of 401-ing and getting reaped.

- 629e42c: Fix reattach and event streaming against a gated sandbox daemon, and a silent readFile failure.

  - `SandboxAgentSessionHost` exposes `authHeaders`; the runtime sandbox proxy
    sends them on its raw HTTP reads (`GET /sessions/:id`, the backlog read and
    the SSE event stream). Without them a bearer-gated daemon (InstaBox) answered
    401, so a session could never be re-attached after a host restart and the
    event stream always fell back to polling.
  - InstaBox `readFile` guards its `dd | base64` pipeline with `test -r`, so a
    missing or unreadable file rejects instead of resolving to empty bytes.

- 74f982c: Weekly dependency refresh (minor/patch within declared ranges) across the workspace. `@agentproto/runtime` moves to defuddle 0.19, which lifts a title-like `<h1>` into `title` instead of leading `text`, affecting `fetch_page`/`browser_extract_text` output.
- 74f982c: Weekly dependency refresh: minor/patch bumps within declared ranges across the workspace. `@agentproto/runtime` moves to defuddle 0.19 (GHSA-jg4p-g6xj-4qmf); `fetch_page`/`browser_extract_text` now return a title-like `<h1>` in `title` rather than repeating it at the top of `text`.
- Updated dependencies [1d09ab0]
- Updated dependencies [629e42c]
- Updated dependencies [f2205fd]
- Updated dependencies [74f982c]
- Updated dependencies [1d09ab0]
- Updated dependencies [3a50c3d]
- Updated dependencies [74f982c]
- Updated dependencies [f2205fd]
  - @agentproto/worktree@0.16.0
  - @agentproto/define-doctype@0.1.4
  - @agentproto/secrets@2.1.1
  - @agentproto/workflow-runtime@0.19.1

## 0.11.2

### Patch Changes

- Updated dependencies [bb711b8]
- Updated dependencies [bb711b8]
  - @agentproto/secrets@2.1.0
  - @agentproto/worktree@0.15.2

## 0.11.1

### Patch Changes

- dc01c8b: Sandbox session proxy re-arms the box lifetime every 10 minutes while a turn is in flight and runs a pre-deadline guard (final renewal or checkpoint). Docs and provider comments updated.
- Updated dependencies [24f1cf5]
- Updated dependencies [c1e3dfd]
  - @agentproto/secrets@2.0.2
  - @agentproto/workflow-runtime@0.19.0
  - @agentproto/worktree@0.15.1

## 0.11.0

### Minor Changes

- 795c382: Sandbox sessions now survive a host daemon restart. Shutdown detaches provider-box sessions instead of killing them: the host closes its connection only, leaves the box and its agent session running, persists a re-attach record (`sandboxReattach`, row stays `running` with `hostDetached`), and asks the provider to extend the box lifetime to 60 minutes (`BootedSandbox.extendTimeout`, implemented for e2b via `setTimeout`; providers cap it, a rejected request leaves the existing lifetime). At boot, before eager resume, the daemon reconnects through `SandboxProvider.connect`, replays the events the box produced meanwhile from the saved transcript seq, and re-binds the same session id without re-prompting the agent. A box that no longer exists ends the row with the new `sandbox_gone` end reason and a `gone` ledger entry. `/health` and `daemon_health` gain `sandboxSessions`, and `agentproto daemon restart`/`stop` report how many sandbox sessions were detached and re-attached. Explicit kill, idle reap and cost kill still tear the box down; device-paired sandboxes and local sessions are unchanged.

### Patch Changes

- 36dac26: Sandbox boxes are kept alive while their session is working: the proxy re-arms the box lifetime (throttled to once per 60s) when a prompt is dispatched and as box events stream back, never while idle. The e2b `extendTimeout` clamps to the 1h account cap, and `BootedSandbox`/`SandboxAgentSessionHost` expose the box's configured `lifetimeMs`.
- e74439f: Sandbox sessions are now recoverable for workspaces with no `remote` in workspaces.json. The clone source is derived from the checkout's git `origin` (ssh forms normalized to https, public repos only, cloned anonymously and read-only with no credential attached, never persisted); a workspace with no usable origin has its box working dir checkpointed to the host as a size-capped, owner-only tarball at turn end and teardown, and `session_restart` on a fresh box extracts it. Missing pieces are reported with how to fix them. The sandbox agent-session host also forwards the provider's `writeFile`.
- Updated dependencies [fe3c879]
- Updated dependencies [cedd329]
- Updated dependencies [ff572e6]
  - @agentproto/workflow-runtime@0.18.0
  - @agentproto/worktree@0.15.0

## 0.10.0

### Minor Changes

- 877bc60: `sandbox_exec` can take secrets without the caller holding them: `envProfiles: { ENV_NAME: authProfileId }` has the daemon read the profile's credential (keychain, or its sub-account provider) into the command's env. Exec errors are now cut to ~200 chars of the command (`…(N chars)`) and resolved secrets are redacted from errors, stdout and stderr; commands over 16 KB / env over 32 KB are rejected with an actionable error, and an optional `files` input uploads scripts via the new optional `BootedSandbox.writeFile` (implemented for e2b). New `agentproto sandbox exec` CLI and daemon route `POST /sandboxes/exec`, whose exit code is the box command's exit code.
- d7e24ba: Sandbox spawns can now work from a workspace's git remote. `agentproto workspace remote` (with `--token-stdin`) registers an https clone URL and a keychain credential for a workspace; `agent_start({ workspaceSlug, sandbox, worktree })` then clones it into the box, cuts `wt/<slug>` from `worktree.base`, and starts the session there with the token injected only as the `AGENTPROTO_GIT_TOKEN` env var behind a credential helper. When the box is torn down, the work branch is pushed to `origin` if it is ahead of its base, with a `git bundle` fallback saved to `~/.agentproto/sessions/<id>/delivery.bundle`, and the outcome is recorded on the session descriptor (`sandboxDelivery`). `BootedSandbox` gains an optional `readFile`, implemented for E2B.

  Behaviour changes to be aware of:

  - With `env.autoPassthrough` on a sandbox spawn that uses a Claude subscription profile (claude-code), the profile's long-lived `CLAUDE_CODE_OAUTH_TOKEN` is now resolved from the OS keychain and sent into the box. Previously it was only forwarded when it was already present in the daemon's environment, so the credential now reaches a third-party box where it did not before. Sub-account pins are unaffected.
  - `AGENTPROTO_GIT_TOKEN` is an ordinary environment variable inside the box, so the agent running there can read it (and `sandbox_exec` can print it). Register a token scoped to the one repository and revoke it when the work is done. A box booted with a workspace's token can only be reused by that same workspace.

## 0.9.0

### Minor Changes

- fdb7e74: Add `sandbox_exec` MCP tool for sandbox command execution

### Patch Changes

- Updated dependencies [dcf3f33]
  - @agentproto/workflow-runtime@0.17.2
  - @agentproto/secrets@2.0.1
  - @agentproto/worktree@0.14.6

## 0.8.5

### Patch Changes

- @agentproto/workflow-runtime@0.17.1
- @agentproto/worktree@0.14.5

## 0.8.4

### Patch Changes

- Updated dependencies [4a833e9]
- Updated dependencies [5b021a8]
- Updated dependencies [6cf7140]
- Updated dependencies [3e61035]
  - @agentproto/workflow-runtime@0.17.0
  - @agentproto/worktree@0.14.4

## 0.8.3

### Patch Changes

- Updated dependencies [fdaaf7d]
- Updated dependencies [fdaaf7d]
  - @agentproto/secrets@2.0.0

## 0.8.2

### Patch Changes

- Updated dependencies [38b5538]
- Updated dependencies [5787677]
  - @agentproto/secrets@1.3.0

## 0.8.1

### Patch Changes

- @agentproto/worktree@0.14.3

## 0.8.0

### Minor Changes

- f6b1555: Device session mirroring (BOOTSTRAP P7, refs #1637): a controller spawning into
  `sandbox: "device:<fp|name>"` can now BOTH address the host conversation and
  read turns that happened on the host.

  - P7a: a device spawn stamps `hostSessionId` + `hostFingerprint` onto the
    controller descriptor (the device provider resolves the paired host's real
    fingerprint even for a name target); `device_prompt` (tool + REST route)
    accepts a controller session id and substitutes its mapped host id when the
    exact id 404s, with an actionable error naming the host when both fail; the
    fields ride `session_list`'s compact projection (`device_sessions`' list body
    is host-authored, so controller-side ids surface via the session descriptors).
  - P7b: read-time device-mirror (`device-mirror.ts`) — the session READ paths
    (`GET /sessions/:id` and its `/output`, `/events`, `/export`,
    `/conversation` twins, plus the `agent_output` tool) sync host turns into the
    controller transcript before reading, tagged `origin: "device"` + `hostSeq` +
    `sourceRef: "device:<fp>"`, with a restart-safe dedup cursor derived from the
    mirrored file itself and a `mirrorError` marker (never stale data) when the
    host is unreachable. Consumes EXISTING host endpoints only; hosts older than
    the id-mapping fields keep today's behaviour.
  - The sandbox package only gains an optional `device?.fingerprint` on
    `BootedSandbox` / `SandboxAgentSessionHost` (device-provider metadata).

- f6b1555: Device session mirroring (BOOTSTRAP P7, refs #1637): a controller spawning into
  `sandbox: "device:<fp|name>"` can now BOTH address the host conversation and
  read turns that happened on the host.

  - P7a: a device spawn stamps `hostSessionId` + `hostFingerprint` onto the
    controller descriptor (the device provider resolves the paired host's real
    fingerprint even for a name target); `device_prompt` (tool + REST route)
    accepts a controller session id and substitutes its mapped host id when the
    exact id 404s, with an actionable error naming the host when both fail; the
    fields ride `session_list`'s compact projection.
  - P7b: read-time device-mirror (`device-mirror.ts`) — the session READ paths
    (`GET /sessions/:id` and its `/output`, `/events`, `/export`,
    `/conversation` twins, plus the `agent_output` tool) sync host turns into the
    controller transcript before reading, tagged `origin: "device"` + `hostSeq` +
    `sourceRef: "device:<fp>"`, with a restart-safe dedup cursor and a
    `mirrorError` marker when the host is unreachable. Consumes EXISTING host
    endpoints only; hosts older than the id-mapping fields keep today's behaviour.
  - Minor (not patch) because runtime adds new exports
    (`promptDeviceSession`, `syncDeviceMirror`, …) and sandbox adds the optional
    `device?.fingerprint` field on `BootedSandbox`.

### Patch Changes

- @agentproto/worktree@0.14.2

## 0.7.4

### Patch Changes

- @agentproto/secrets@1.2.1

## 0.7.3

### Patch Changes

- Updated dependencies [a68d1d6]
  - @agentproto/secrets@1.2.0
  - @agentproto/workflow-runtime@0.16.0
  - @agentproto/worktree@0.14.1

## 0.7.2

### Patch Changes

- Updated dependencies [88f2836]
- Updated dependencies [461df5e]
- Updated dependencies [14e2494]
- Updated dependencies [036c9df]
- Updated dependencies [2b36ea0]
- Updated dependencies [78cd278]
  - @agentproto/worktree@0.14.0
  - @agentproto/define-doctype@0.1.3
  - @agentproto/workflow-runtime@0.15.0
  - @agentproto/secrets@1.1.1

## 0.7.1

### Patch Changes

- Updated dependencies [904f3d4]
- Updated dependencies [9a9a3e7]
  - @agentproto/worktree@0.13.0

## 0.7.0

### Minor Changes

- b7b85d6: Auto-join wiring for sandbox boxes: optional `join: { tokenEnv: string }` on the AIP-36 `SandboxDefinition` (`@agentproto/sandbox`) names a host env var whose value (a join-token URL) is forwarded into the box under the same name at boot — sugar over `env.passthrough`, self-documenting for the auto-join case, and a no-op (never a boot failure) when the named host env var isn't actually set. `@agentproto/runtime`'s sandbox-boot slug collection (`bootSandboxAgentSession`) now includes `join.tokenEnv` in the resolved secret set whenever it's present and resolvable.

### Patch Changes

- Updated dependencies [83ffc2d]
- Updated dependencies [4ecd91b]
  - @agentproto/worktree@0.12.0

## 0.6.2

### Patch Changes

- Updated dependencies [8277109]
- Updated dependencies [c1899d7]
- Updated dependencies [8518b3f]
  - @agentproto/worktree@0.11.0
  - @agentproto/workflow-runtime@0.14.0

## 0.6.1

### Patch Changes

- Updated dependencies [1f03bf3]
- Updated dependencies [b0eeee7]
- Updated dependencies [8a29038]
- Updated dependencies [b9f9bb6]
- Updated dependencies [332aebf]
- Updated dependencies [7f50ff6]
  - @agentproto/worktree@0.10.0
  - @agentproto/workflow-runtime@0.13.1
  - @agentproto/secrets@1.1.0

## 0.6.0

### Minor Changes

- e412bd8: Sandbox spawn defaults cwd to the box's home, kills by default on close, and reconciles the ledger against the real provider

### Patch Changes

- Updated dependencies [eaa50f8]
- Updated dependencies [c3314bd]
- Updated dependencies [7c059bc]
- Updated dependencies [582b79c]
- Updated dependencies [579227e]
- Updated dependencies [6c68009]
- Updated dependencies [1e871ec]
- Updated dependencies [5a466d6]
- Updated dependencies [9a5d311]
- Updated dependencies [bdb5830]
- Updated dependencies [476b1ca]
- Updated dependencies [b61405e]
- Updated dependencies [219e8cf]
- Updated dependencies [f70d919]
- Updated dependencies [5f0f9d1]
- Updated dependencies [ef9f57e]
- Updated dependencies [502f4c9]
- Updated dependencies [8dc445b]
  - @agentproto/worktree@0.9.0
  - @agentproto/workflow-runtime@0.13.0
  - @agentproto/secrets@1.0.0

## 0.5.3

### Patch Changes

- Updated dependencies [41b8b76]
- Updated dependencies [854db1f]
  - @agentproto/workflow-runtime@0.12.0
  - @agentproto/worktree@0.8.1

## 0.5.2

### Patch Changes

- c27f0b8: Weekly minor/patch dependency bumps across workspaces (zod, @mastra/*, react, yaml, claude-agent-sdk, etc.).
- Updated dependencies [c27f0b8]
- Updated dependencies [6fb4a28]
  - @agentproto/secrets@0.2.6
  - @agentproto/workflow-runtime@0.11.1
  - @agentproto/worktree@0.8.0

## 0.5.1

### Patch Changes

- Updated dependencies [e759d6d]
  - @agentproto/worktree@0.7.0

## 0.5.0

### Minor Changes

- 5c0acd2: Reap sandboxes left behind by failed boots and add `sandbox gc`
- d3f0e0d: Expose sandbox liveness separately from session liveness: optional `SandboxProvider.probe()` with `SandboxProbeResult`, a portable `SandboxBoxGoneError` sentinel (e2b maps provider 404s to it), a `GET /sandboxes/:id/alive` runtime route, a new `"gone"` sandbox-ledger state with `sandboxAlive`/`sandboxCheckedAt` projected onto session summaries, and a LIVE column plus `--no-probe` flag for `sandbox list`.

## 0.4.0

### Minor Changes

- 648e789: Add semantic config.installAdapters field to sandbox specs
- 87a2814: feat: opt-in `env.autoPassthrough` on sandbox specs. `@agentproto/sandbox` declares the optional flag on `SandboxDefinition.env` (+ zod schema, default strictly absent); `@agentproto/runtime` implements it: when the flag is set and the spawn's host-side billing-credential resolution produced a credential, the credential's env-var NAME (its `setEnv`, e.g. `ANTHROPIC_API_KEY`) is injected into `spec.env.passthrough` before the sandbox box boots, so a fresh box inherits host auth without the caller naming vars. Only the name is injected — the value travels via the existing passthrough mechanism (host secrets broker → box env) and is never read, logged, or echoed by the flag. Billing credential only; explicit `env.passthrough` entries are unioned (deduped, caller entries kept). When no credential resolved — or the host process cannot resolve the var — nothing is injected and the spawn proceeds unchanged.
- 834bfb8: Pause is the default sandbox teardown: closing a session with no `lifecycle` declaration now pauses the box (`pause({ keepMemory: true })`) instead of killing it, so every closed box stays reattachable via `sandbox.reuse` / `agentproto sandbox attach`. Explicit declarations stay authoritative — `lifecycle.destroy_on` kills, `pause_after_idle` pauses. Paused boxes still die at their own `timeoutMs` (45 min by default), so pauses don't accumulate indefinitely.
- feffc34: Accept AIP-38 `policy` blocks in SANDBOX frontmatter schemas: the strict
  `z.object` now declares the top-level `policy` key that the vendored JSON
  draft has always advertised, so manifests carrying a policy block no longer
  fail validation as an unknown key. Note: the block's shape is not yet
  validated — the scaffolder emits `z.any()` for it until local `$ref`
  resolution is implemented; accepting the key is the change.

### Patch Changes

- d034471: Auto-install the spawned adapter into sandbox boxes' installPackages
- Updated dependencies [c809f12]
  - @agentproto/workflow-runtime@0.11.0
  - @agentproto/worktree@0.6.2

## 0.3.1

### Patch Changes

- 2f37e7b: Bump third-party dependency versions (weekly deps update)
- Updated dependencies [2f37e7b]
  - @agentproto/define-doctype@0.1.2
  - @agentproto/secrets@0.2.5
  - @agentproto/workflow-runtime@0.10.1
  - @agentproto/worktree@0.6.1

## 0.3.0

### Minor Changes

- db90fb3: Implement port exposure for sandboxes. Add `expose(port)` method and `ports` map to `BootedSandbox` to enable agents to expose HTTP server ports inside sandboxes as publicly accessible URLs. Support pre-declaring ports via `extraPorts` in the sandbox spec for eager resolution at boot time. E2B provider implements port exposure via `sandbox.getHost(port)`. Surface exposed ports in `SessionDescriptor` and `SessionSummary` via new `sandboxPorts` field.
- c71753a: Add `agent_start.appServe`: with `sandbox`, the daemon installs the app on the box (the box daemon's `app_install`), launches `agentproto app serve --host 0.0.0.0 --port <port>` detached through the box's `command_execute` (seeding the box command allowlist), and stamps the public URL on the descriptor/result; `SandboxAgentSessionHost` now carries `mcpUrl` so callers can drive the box's other daemon tools.

### Patch Changes

- Updated dependencies [c4bff00]
- Updated dependencies [f9e21fd]
- Updated dependencies [c4ebbd3]
- Updated dependencies [80c837e]
- Updated dependencies [a48dc03]
- Updated dependencies [1cd0220]
- Updated dependencies [ece3cae]
- Updated dependencies [e7e9261]
- Updated dependencies [a04bd29]
- Updated dependencies [fe9a374]
  - @agentproto/workflow-runtime@0.10.0
  - @agentproto/worktree@0.6.0
  - @agentproto/define-doctype@0.1.1
  - @agentproto/secrets@0.2.4

## 0.2.6

### Patch Changes

- Updated dependencies [11b5564]
- Updated dependencies [2fc4c69]
  - @agentproto/workflow-runtime@0.9.0
  - @agentproto/worktree@0.5.5

## 0.2.5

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
  - @agentproto/secrets@0.2.4
  - @agentproto/workflow-runtime@0.8.1
  - @agentproto/worktree@0.5.4

## 0.2.4

### Patch Changes

- Updated dependencies [76f2c78]
- Updated dependencies [e3ad769]
- Updated dependencies [6372c19]
- Updated dependencies [8a3d53d]
- Updated dependencies [c5016ed]
- Updated dependencies [b1a8b7e]
  - @agentproto/secrets@0.2.3
  - @agentproto/worktree@0.5.3
  - @agentproto/workflow-runtime@0.8.0

## 0.2.3

### Patch Changes

- Updated dependencies [5f5b1bc]
  - @agentproto/worktree@0.5.2

## 0.2.2

### Patch Changes

- Updated dependencies [4b6bbe6]
- Updated dependencies [087f0ea]
- Updated dependencies [5e75a57]
- Updated dependencies [2962637]
  - @agentproto/worktree@0.5.1
  - @agentproto/workflow-runtime@0.7.0

## 0.2.1

### Patch Changes

- Updated dependencies [c1399f3]
- Updated dependencies [8228d88]
- Updated dependencies [fd3e287]
  - @agentproto/worktree@0.5.0

## 0.2.0

### Minor Changes

- e81ad25: Add `agentproto sandbox attach` — Phase 1 of AIP-36 sandbox reconnect. New CLI verb and runtime primitives (`attachSandbox`, `buildMcpConfigSnippet`, `registerSandboxAttachTool`) for connecting to already-existing sandboxes without tearing them down. Returns durable, token-gated connection descriptors for any MCP client to use directly. Extends `SandboxProvider` with optional `connect()` method for resume-after-pause workflows, and adds token capture from Box's `--private` and e2b's traffic restriction.
- 15abbee: Add `--keep-alive` flag to `agentproto sandbox attach` for always-on rendezvous model. Keeps sandboxes indefinitely awake using provider-specific mechanisms (e.g., Box's `ttlSeconds: null` no-auto-stop) instead of letting the provider's idle/TTL auto-stop reclaim them.

### Patch Changes

- 013e7b3: Carry provider auth headers through attach; fix Box boot auth
- Updated dependencies [7192faf]
- Updated dependencies [41cd652]
- Updated dependencies [7465b6c]
- Updated dependencies [4d200a9]
- Updated dependencies [23fa73e]
  - @agentproto/worktree@0.4.3
  - @agentproto/workflow-runtime@0.6.0
  - @agentproto/secrets@0.2.2

## 0.1.5

### Patch Changes

- @agentproto/secrets@0.2.1

## 0.1.4

### Patch Changes

- Updated dependencies [57d1499]
  - @agentproto/workflow-runtime@0.5.0
  - @agentproto/worktree@0.4.2

## 0.1.3

### Patch Changes

- Updated dependencies [a116fd6]
  - @agentproto/worktree@0.4.1

## 0.1.2

### Patch Changes

- Updated dependencies [98bbebf]
  - @agentproto/worktree@0.4.0

## 0.1.1

### Patch Changes

- 7b53b8c: Relicense all packages from MIT to Apache-2.0
- Updated dependencies [7b53b8c]
- Updated dependencies [5ae8c13]
- Updated dependencies [6d4aa4b]
- Updated dependencies [60792f1]
- Updated dependencies [4f62f46]
- Updated dependencies [8a4d5d5]
- Updated dependencies [2bed7e6]
- Updated dependencies [3639abd]
- Updated dependencies [3e99abf]
- Updated dependencies [a63b4bc]
- Updated dependencies [47d3251]
- Updated dependencies [a32bb69]
- Updated dependencies [e0fbccc]
- Updated dependencies [0839e5f]
  - @agentproto/define-doctype@0.1.1
  - @agentproto/secrets@0.2.0
  - @agentproto/workflow-runtime@0.4.0
  - @agentproto/worktree@0.3.0

## 0.1.0

### Minor Changes

- 126f7c6: Add createSandboxAgentSessionHost, e2b SandboxProvider, and re-export daemon host from worktree
- e029a35: Wire agent_start.sandbox: boot box + proxy session via SandboxAgentSessionProxy
- 553597a: Add sandbox reconnect/reuse and AIP-36 lifecycle pause support

### Patch Changes

- Updated dependencies [4a1ea0f]
- Updated dependencies [f8ebe41]
- Updated dependencies [7aaf24a]
- Updated dependencies [435dfbf]
- Updated dependencies [a6dce67]
- Updated dependencies [126f7c6]
- Updated dependencies [fe13f4e]
- Updated dependencies [829a6c0]
- Updated dependencies [4733077]
- Updated dependencies [e94757d]
- Updated dependencies [2154ed5]
- Updated dependencies [5988bf4]
- Updated dependencies [e029a35]
  - @agentproto/worktree@0.2.0
  - @agentproto/workflow-runtime@0.3.0
  - @agentproto/secrets@0.1.0
