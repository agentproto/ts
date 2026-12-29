# Phone-connect door: address, provisioning authorization, trial page

Status: delivery 1 (code + contract + tests against a stand-in service). The real
provisioning service and its zone are infrastructure and are **not** part of this
change; what remains to plug in is listed at the end.

## Inventory: what already exists

| Piece | What it gives | Fit for the door |
|---|---|---|
| `packages/runtime/src/remote-providers/cloudflare-provisioned.ts` | Client of a provisioner: `PUT/DELETE {provisionerUrl}/v1/tunnels/{key}` with a bearer (api key or OIDC device login); `start` forwards the target port to the provisioner and runs `CloudflaredRunner` with the one tunnel's connector token; `stop` stops the connector; `destroy` deletes the reservation. | Reused as is. One small addition: an optional `leaseSeconds` on the PUT (`TunnelIdentity.leaseSeconds`). |
| `remote-providers/registry.ts` | Slug → provider; `cloudflare-provisioned` is a built-in. | The door builds the provisioned provider directly and checks its slug; it never resolves a slug from configuration. |
| `remote-providers/cloudflared-runner.ts`, `cloudflared-spawn.ts`, `dns-resolver.ts` | Supervised connector, token in env only, DNS gate, health probes. | Reused. Health `error` drives "network lost". |
| `packages/cli/src/commands/tunnel.ts`, `tunnel-serve.ts` | CLI creation of a general tunnel (`--port`, `--provider`). | Not used: it makes a long-lived, user-named tunnel. The door needs a short, dedicated one. |
| `packages/cli/src/commands/_tunnel-binary.ts` | Checks that `cloudflared` is on `PATH`; hints. | There is **no verified installer** (no pinned version or checksum) anywhere in the repo. Missing, see the end. |
| `packages/rendezvous`, `packages/secrets/src/pairing` | An untrusted WebSocket splicer and the pairing handshake; `<fingerprint>.agentproto.cloud/pair` is a pairing page. | They splice two sockets; they allocate no HTTPS origin to a local port, so they give no tunnel and no access to the provisioner. Not usable for the door's address. |
| `packages/runtime/src/apps/door/access.ts` | The access model (port of its own, exact `Host`, closed routes). | The listener follows the same model. |
| `packages/runtime/src/accounts/*` | Profiles, slots, usage. | Nothing to reuse for the door. |

What was missing for a provisioner compatible with `PUT/DELETE` on a zone we
control, without an account of our own: a way for an installation to obtain a
short authorization from a private gesture, a rule that binds it to one
installation and one tunnel, a lease, and the client lifecycle around them.

## What this change adds (`packages/runtime/src/accounts/phone-connect/`)

- `listener.ts`: a loopback HTTP server on a machine-chosen port that is never a
  daemon port. It answers only the exact public `Host`; every other route is a
  404; it forwards nothing, so the daemon is out of reach through it even when
  the daemon accepts calls without a token. Global request ceiling, no
  upgrade/CONNECT.
- `address.ts`: the address of one opening on a `cloudflare-provisioned` tunnel,
  opened by a gesture, bounded to 30 minutes, closed on success, cancel,
  withdrawal, lease end, connector down for 60 s, or a pause of the machine.
  Closing stops the connector, cancels starts in progress, deletes the
  reservation (retried while the lease could still run) and revokes the
  authorization. A quick (`trycloudflare.com`) tunnel is never built, not as a
  fallback either, and an address outside the configured root is refused.
- `provisioning.ts`: the client of the authorization exchange below.
- `test-page.ts`: the trial page. No form, no input; it opens the real official
  sign-in pages of a request prepared locally with
  `Telegram.WebApp.openLink(url, { try_browser: true })`, shows a resume marker,
  and shows an explicit action when the client kept its in-app browser.
- `gate.ts`: listener + address + page as one door; closing the door closes the port.

Not wired to the daemon yet: delivery 2 (owner access) adds the routes, the
private gesture and the audit. The stand-in service used by the tests is
`__tests__/fake-provisioner.ts`; it is not the real service.

## Contract of the provisioning service

Tunnel calls are the existing `cloudflare-provisioned` v1 contract, with the
authorization below as the bearer. Added: `leaseSeconds` on the PUT.

### Authorization

```
POST   {provisionerUrl}/v1/authorizations
       body { botId, installationId, openingId, proof, possession }
       200  { authorization, expiresAt }
DELETE {provisionerUrl}/v1/authorizations/current      (Bearer <authorization>)
       2xx | 404 | 401: all mean it no longer works
```

- `proof`: the fresh, signed Telegram proof of the paired owner in a private
  chat, produced by the private gesture that opens the door. The service
  verifies the signature for this bot, accepts it for five minutes and at most
  60 seconds ahead.
- `possession`: the installation's signature over `openingId` and a digest of
  `proof`, made with the key the installation registered when it paired. A proof
  seen by someone else buys nothing without it.
- `authorization`: opaque, short (it ends at most a few minutes after the
  lease), revocable, held in memory by the installation. It is bound by the
  service to that installation and bot.
- Binding: with this authorization the service accepts only `PUT`/`DELETE` of the
  tunnel key `phone-connect`; any other key is refused (`one_tunnel_per_installation`).
  The service picks the domain and the hostname (stable per installation); a
  request that names a hostname or another `root` is refused. Two installations
  never see each other's reservation.
- Lease: `leaseSeconds` is clamped by the service to at most 1 800. The service
  deletes the reservation by itself when the lease passes without a new PUT, so
  a machine that lost its network leaves nothing behind. The authorization may
  still `DELETE` its own reservation for a grace period after it ends.
- The service cannot inspect the loopback port on the person's machine; the
  local launcher fixes the target (loopback, never the daemon's port).
- No administration secret is in the archive or on the machine. The only
  credentials on the machine are the authorization and the connector token of
  its single tunnel, both in memory or in the connector's environment.

## What is left to plug in

1. The real provisioning service on a zone we control: the two authorization
   routes, the binding rules, the lease expiry, per-installation namespacing
   and rate limits. Its host and the zone's root go to the egress allowlist of
   the hosted machines.
2. The private gesture and the installation's key registration at pairing
   (`possession`): delivery 2 and the pairing flow.
3. A verified `cloudflared` installation (pinned version, checksum, fixed
   download host) behind `_tunnel-binary.ts`, so a fresh machine needs no
   manual install. Until then the connector must be on `PATH`.
4. Live evidence on a fresh hosted machine, a fresh OVH machine and a fresh
   personal computer, and on iPhone and Android (real pages, Google
   sign-in to the consent screen, reload and wait over five minutes). Nothing in
   this change claims a live tunnel was exercised.
5. The exact official links and labels of the trial page (delivery 3 confirms
   them), and whether to serve Telegram's client library from this origin
   instead of loading it from Telegram.
