# @agentproto/sandbox-daytona

## 0.1.0

### Minor Changes

- 2739393: Add `@agentproto/sandbox-daytona`, a real Daytona sandbox provider (persistent sandbox, daemon behind a preview URL, pause/resume, exec, file transfer, exposed ports), wired into the sandbox catalog, the registry (`DAYTONA_API_KEY`, capabilities) and the CLI's bundled providers. Box is now called boat (boat.dev): labels and docs say so, `BOAT_API_KEY` is accepted as an alias of `BOX_API_KEY`, and the `box` slug, package and legacy API URL are unchanged.

### Patch Changes

- 5151bc0: Add a `detached-process` supervisor strategy to the shared `bootstrapDaemon` helper (provider-managed process handle, env passed directly, no env file, `requireAuth: false`) and use the helper for `@agentproto/sandbox-daytona`'s CLI install, setup commands and health probes. Daytona keeps its SDK `process.start` daemon handle, preview-URL exposure and persistent sandbox lifecycle; provider behavior is unchanged.
- 70536fd: `SandboxProvider.probe()` now reports a provider-neutral `SandboxStatus`
  (`running`, `paused`, `stopped`, `failed`, `gone`) next to the verbatim
  `state`, plus optional `endsAt` / `onTimeout` (filled by e2b). The box
  provider gains a `probe()`, so the runtime can now tell whether a box sandbox
  still exists. The conformance suite checks the new status.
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
