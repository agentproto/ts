# @agentproto/tunnel

## 0.3.0

### Minor Changes

- 8d4b846: Own the push entry and the hook (AIP-60 feeds, AIP-73 tunnels). The public address webhooks are pointed at is now designated, never guessed: `AGENTPROTO_PUBLIC_URL`, then `ingress.publicUrl` in the config, then the active tunnel with the new role `ingress` (`tunnel_create role:"ingress"`); several candidate tunnels with no designation are an ambiguity and push readiness says so instead of picking the first one. The daemon proves the address reaches only itself before any hook is attached or repointed: the tunnel contract gains an optional `connectors()` (implemented for `cloudflare-managed` through the Cloudflare API; more than one connector is a certain conflict) and every other provider is covered by an in-band probe, `GET /.well-known/agentproto/ingress-probe?nonce=` (HMAC with a dedicated key, 8 probes at start then 3 a minute, rate limited per client and globally with a 429). A feed records the instance that owns its hook: a hook aimed at another live ingress is never repointed, the feed carries the reason in `ingressConflict` (its health `state` is left to the delivery supervision), and the owner's address change is followed without a restart (`repointAll`, driven by the tunnel registry's new `onChange`). `TunnelRegistry` gains `onChange`/`connectors`; `SentinelPublicUrlResolver` is now a callable with an optional `problem()`.

### Patch Changes

- 0223ee2: First release through npm trusted publishing (OIDC): published by the Release workflow without a stored npm token, with provenance. No code change.

## 0.2.1

### Patch Changes

- d4fc593: Weekly dependency refresh (minor-patch).

## 0.2.0

### Minor Changes

- c333e4e: Add `@agentproto/tunnel` (Tunnel Provider contract, auth modes, credential store, base HTTP client) and `@agentproto/tunnel-agentik` (tunnels.agentik.net provider). Implements the draft `tunnel/v1` spec proposed in agentproto/agentproto#150.
- b0d7203: Pick the hostname root of a provisioned tunnel. A provisioning service that serves several domains (the agentik tunnel service now serves `tunnel.agentik.net` and `agentproto.cloud`) assigns the hostname under the `root` the caller asks for, else under the API key's default.

  - `@agentproto/tunnel`: `CreateTunnelInput.root?: string`.
  - `@agentproto/tunnel-agentik`: `create` sends `root` in the PUT body when set.
  - `@agentproto/runtime`: `tunnel_create` and `POST /tunnels` accept `root`. Only `cloudflare-provisioned` takes it (any other provider refuses it, as does an empty value); it is normalized, stored on the descriptor (`TunnelDescriptor.root`, persisted), handed to the provider as `TunnelIdentity.root`, and sent on every PUT (start, restore on boot, hostname swaps). `ensureKeyed` treats a root change as a config change: it restarts the tunnel and, without an explicit hostname request, lets the service assign a new name under the new root.
  - `@agentproto/cli`: `agentproto tunnel create --root <domain>`; the usage text now lists `cloudflare-provisioned`.

- 84f99bf: Export `SPEC_NAME = "tunnel/v1"`, the spec id AIP-73 is registered under in the canonical names registry. The canonical spec pin moves to agentproto/agentproto `a883a2d` in the same change, since the constant and the registry entry only pass `check-names` together.
