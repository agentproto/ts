# @agentproto/skill-pack-agentpush

## 0.2.5

### Patch Changes

- 544d12d: Group the runtime messaging modules (A2A task protocol, inbound ingestion, inter-session message envelope and tools, outbound transmit, delivery supervision and the Telegram channel) into a `messaging/` folder. Pure move, no behaviour change. The agentpush skill mentions the moved transmitter-bindings path.

## 0.2.4

### Patch Changes

- 0223ee2: First release through npm trusted publishing (OIDC): published by the Release workflow without a stored npm token, with provenance. No code change.

## 0.2.3

### Patch Changes

- 42f8b1c: Documentation sync for already-shipped features. The CLI references now document the `capabilities.deferredToolDiscovery` gate on the daemon self-mount (a harness that cannot call a tool omitted from its last `tools/list` gets an eager `?deferred=0` mount), the `sandbox_checkpoint_gc` plan/apply steps in the `maintain` workflow (with `safe`/`keep`/`unknown` classification and `--apply-merged` gating), and the corrected conditional requirement for `transmit_message.sessionId` (required with the default `bind: true`, optional with `bind: false`). No runtime behavior changes.

## 0.2.2

### Patch Changes

- f2d5f89: Sync the agentpush SKILL.md `transmit_message` return-shape docs with runtime behavior (success/failure shapes, `message_id`, `blocked_reason`/`suggestion` for HTTP-200 blocked/failed statuses).

## 0.2.1

### Patch Changes

- 2f37e7b: Bump third-party dependency versions (weekly deps update)

## 0.2.0

### Minor Changes

- 5ec07b1: New `@agentproto/skill-pack-agentpush` skill pack: agentpush transmitter skill (inbound/outbound message routing, session binding, contact wiring) and relocated auth skill (with updated credentialRef documentation for child-MCP mounting). Publishes to npm and as Claude Code plugin bundle.
