# @agentproto/clerk

## 0.3.0

### Minor Changes

- 4ef5725: Add a board arm to the clerk hook. `run.board` makes the pass extract the tasks, promises and blockers an agent stated in its last turns and write them as rows on the session's board, through a ledger the host injects (`BoardClerkLedger`; the package imports nothing from the runtime, and the daemon hands it the task ledger). The arm is off unless a level names it, so an existing installation does not change. A replayed pass writes nothing twice (board diff plus a stable idempotency key per row), and a ledger that throws or refuses is reported in the pass result without breaking the pass.

## 0.2.3

### Patch Changes

- 0223ee2: First release through npm trusted publishing (OIDC): published by the Release workflow without a stored npm token, with provenance. No code change.

## 0.2.2

### Patch Changes

- d4fc593: Weekly dependency refresh (minor-patch).

## 0.2.1

### Patch Changes

- bc18933: A clerk command's stderr is appended to `~/.agentproto/logs/clerk-<sessionId>.err` instead of being dropped, so a failing pass (exit 1) leaves a cause behind.
- 89ad4ba: The clerk's default `run` is now empty instead of `routine: "steward"`, a routine that does not exist. A clerk enabled with nothing to run does a clean no-op with one info line instead of a failing pass; an explicitly configured `run` is unchanged.

## 0.2.0

### Minor Changes

- 3e78d31: Extract the AIP-68 clerk pass into the new `@agentproto/clerk` package. The hook configuration, the turn-end subscriber and the pass runner now live there; `@agentproto/runtime` depends on the package and re-exports the same public names.
- 3e78d31: Extract the AIP-68 clerk pass into the new `@agentproto/clerk` package: hook configuration (agent > workspace > daemon resolution), the debounced/single-flight turn-end subscriber, and the routine/command pass runner now live there. `@agentproto/runtime` depends on the package and re-exports the same public names, so its public API is unchanged.
