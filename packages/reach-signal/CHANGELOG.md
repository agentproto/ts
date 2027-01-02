# @agentproto/reach-signal

## 0.2.7

### Patch Changes

- Updated dependencies [8aef758]
  - @agentproto/reach@0.6.1

## 0.2.6

### Patch Changes

- Updated dependencies [e27cbea]
- Updated dependencies [e27cbea]
- Updated dependencies [d5e2b6b]
  - @agentproto/reach@0.6.0

## 0.2.5

### Patch Changes

- Updated dependencies [46e13c1]
  - @agentproto/reach@0.5.0

## 0.2.4

### Patch Changes

- Updated dependencies [c15c118]
  - @agentproto/reach@0.4.0

## 0.2.3

### Patch Changes

- Updated dependencies [282c2f0]
  - @agentproto/reach@0.3.1

## 0.2.2

### Patch Changes

- Updated dependencies [2ae5636]
  - @agentproto/reach@0.3.0

## 0.2.1

### Patch Changes

- 0223ee2: First release through npm trusted publishing (OIDC): published by the Release workflow without a stored npm token, with provenance. No code change.
- Updated dependencies [0223ee2]
  - @agentproto/reach@0.2.1

## 0.2.0

### Minor Changes

- 2ec4813: Add `@agentproto/reach-signal`, a REACH webhook receiver that relays a tell to Signal through a signal-cli REST API. A Signal route is one `webhook` line in `reach.routes`; the daemon has no Signal code. The receiver reserves each `dedupeKey` before sending, bounds its memory and the request body, validates its secret at construction, and truncates by code point. In the runtime, the approval engine no longer imports or names Telegram: the Telegram surfaces and bridge route now come from a contributor passed to `resolveApprovalSurfaces`, with unchanged behaviour.

### Patch Changes

- d4fc593: Weekly dependency refresh (minor-patch).
- Updated dependencies [b1a0a76]
- Updated dependencies [31c4639]
- Updated dependencies [7de42f8]
- Updated dependencies [5810205]
- Updated dependencies [d4fc593]
  - @agentproto/reach@0.2.0
