# @agentproto/skill-pack-agentpush

## 0.2.7

### Patch Changes

- e67edc0: The Telegram recipes tell agents to wire a bot of their own under another alias, and to leave the bot that answers approvals to the owner.

## 0.2.6

### Patch Changes

- 489b069: The per-boot token is kept in the daemon's own home only: its registry entry (`daemons/<port>.json`) and the home's own `runtime.json`. The `runtime.json` of any other workspace is written without it, and an old one that carries it is rewritten at boot. The registry entry is written first, atomically, in a `0700` directory with `0600` files (existing ones are tightened by the boot sweep). If it cannot be written the daemon still starts, logs the error, and reports `status: "degraded"` with a `daemonRegistry` field in `/health` and `daemon_health`; the workspace file never gets the token to make up for it. At shutdown a daemon removes its registry entry and `runtime.json` only if it published them, so stopping an older daemon after a newer one took over the same port leaves the newer one's files. The 401 messages now point to the registry entry instead of `runtime.json`. The boot sweep also removes unreadable entries and leftover temporary files once no writer can still be finishing them. The recipes and docs that read the token from the workspace file read the registry entry first and fall back to the workspace file of an older daemon. When the registry entry cannot be written, the daemon tries again a minute later (and after each failure) until it succeeds or stops, and never writes once it began to stop; `agentproto doctor` reports it as its own `daemon.registry` warning with the error code, while `daemon.health` stays ok.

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
