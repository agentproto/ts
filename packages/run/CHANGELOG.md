# @agentproto/run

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
