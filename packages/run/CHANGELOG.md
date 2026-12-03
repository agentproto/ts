# @agentproto/run

## 0.3.0

### Minor Changes

- 1f73d44: Add the AIP-58 generic run record. `RunRecord` models the spec's run resource (`kind` workflow, app, routine or tool, `ref`, `input`, `parentRunId` and `rootRunId`, `steps`, `runner.hostId`, `spend`, `output`, `artifacts` with sha256) stored at `<runsRoot>/<runId>/run.json`. `createRunRecord`, `readRunRecord`, `updateRunRecord`, `listChildRunRecords` and `addRunArtifact` write atomically, validate on read, refuse illegal status transitions and edits to a terminal run, make a child inherit its parent's `rootRunId`, and compute an artifact's sha256 from the file. `WorkflowRun` and the existing exports are unchanged.
- 6fd1662: The run event log accepts namespaced event types `<ns>:<name>` (for example `acme:order-shipped`) next to the closed `run.*` / `step.*` set, so a host or an app can record its own domain events in a run's log instead of hiding them in a `step.output` payload. The namespaces `run`, `step`, `aip` and `agentproto` are reserved and `append` refuses them with a clear error, as it refuses a malformed type. Namespaced events are observation only and are returned by `list()` and `readRunEvents()` in `seq` order. Behavior change: `append` used to accept any string as a type and now throws on a type that is neither in the closed set nor a valid non-reserved namespaced type. The runner no longer appends its non-spec `run.steps-finalized` event when it corrects stuck steps at boot; the persisted run file carries the correction.
- b527dc7: Resume suspend steps on matching resume.on events and honour timeout_ms

### Patch Changes

- 0223ee2: First release through npm trusted publishing (OIDC): published by the Release workflow without a stored npm token, with provenance. No code change.
- Updated dependencies [7982001]
- Updated dependencies [0223ee2]
- Updated dependencies [b527dc7]
  - @agentproto/workflow-runtime@0.22.0

## 0.2.8

### Patch Changes

- d4fc593: Weekly dependency refresh (minor-patch).
- Updated dependencies [d4fc593]
  - @agentproto/workflow-runtime@0.21.6

## 0.2.7

### Patch Changes

- @agentproto/workflow-runtime@0.21.5

## 0.2.6

### Patch Changes

- @agentproto/workflow-runtime@0.21.4

## 0.2.5

### Patch Changes

- @agentproto/workflow-runtime@0.21.3

## 0.2.4

### Patch Changes

- @agentproto/workflow-runtime@0.21.2

## 0.2.3

### Patch Changes

- Updated dependencies [57396eb]
  - @agentproto/workflow-runtime@0.21.1

## 0.2.2

### Patch Changes

- Updated dependencies [0380c2b]
  - @agentproto/workflow-runtime@0.21.0

## 0.2.1

### Patch Changes

- @agentproto/workflow-runtime@0.20.3

## 0.2.0

### Minor Changes

- 89e3acc: Extract the AIP-58 run substrate into the new `@agentproto/run` package. The per-run workspace, the append-only event log, the on-disk run store, the file-backed step cache, and the pure run-record types now live there; `@agentproto/runtime` depends on the package and re-exports the same public names.
- 89e3acc: Extract the AIP-58 run substrate into the new `@agentproto/run` package: the per-run workspace layout, the append-only event log, the on-disk run store, the file-backed step cache, and the pure run-record types. `@agentproto/runtime` depends on the package and re-exports the same public names, so existing consumers keep working.

### Patch Changes

- @agentproto/workflow-runtime@0.20.2
