# Phone-connect door: address, provisioning authorization, trial page

Status: delivery 1, 2026-12-29 (code + contract + tests against a stand-in service). The real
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
  404, and so is the page once the opening is over, checked at every request; it
  forwards nothing, so the daemon is out of reach through it even when
  the daemon accepts calls without a token. Global request ceiling, no
  upgrade/CONNECT.
- `address.ts`: the address of one opening on a `cloudflare-provisioned` tunnel,
  opened by a gesture, bounded to 30 minutes, closed on success, cancel,
  withdrawal, lease end, connector down for 60 s, or a pause of the machine.
  Closing stops the connector, lets a start in progress end (then cuts it),
  deletes the reservation (retried while the lease could still run) and revokes
  the authorization. A new gesture waits for that release; when it cannot be
  finished at once the gesture is refused ("try again") and sends nothing. So
  when the service keeps refusing deletions, the door stays closed until the end
  of the lease. A quick (`trycloudflare.com`) tunnel is never built, not as a
  fallback either, and an address outside the configured root is refused.
- `connector-record.ts`: the pid and identity of the running connector, so that
  the next start stops one left by a killed daemon. A process whose identity
  does not match is never touched.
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
- Check and write together: the service checks the authorization in the same
  transaction as the write (`PUT` or `DELETE`). A call that was already on its
  way when its authorization was revoked, or ended, changes nothing.
- Revocation frees: revoking an authorization deletes its reservation in the same
  operation. "Its" means the reservation this authorization wrote last; one
  written since by another authorization of the same installation is left alone.
  The client cannot recall a call the service has accepted. Without these two
  rules, such a call can leave a reservation behind until its lease ends.
- Target: the machine asks for a target (loopback, a port of its own, never the
  daemon's), but the connector forwards to what the **service's configuration**
  says. Nothing on the machine fixes it. So the door checks before it says it is
  open: it asks its public address for a random path, and only its own listener
  knows the answer. A second wrong answer, or none within a minute, closes it.
  Until that check fails (a few seconds), a misconfigured service does expose
  what it points at; the service rules below are what prevents it.
- No administration secret is in the archive or on the machine. The only
  credentials on the machine are the authorization and the connector token of
  its single tunnel, both in memory or in the connector's environment.

### Required of the service before a first live deployment

None of this is code in this repository. Items marked (client) also need a
change on the machine's side, which is not made yet.

Authorization:

- A proof is accepted once. An installation has one live authorization at a
  time: a new one ends the previous one.
- The possession signature covers a version, the service's address, the
  installation, the bot and an expiry, besides the opening and the proof's
  digest, so it is worth nothing elsewhere or later. (client: today it covers
  the opening and the digest only)
- The answer gives a duration besides the end time, so that a machine whose
  clock is wrong still computes a right lease. (client: today it reads the time)
- The installation's key can be rotated and withdrawn; withdrawing it ends its
  authorizations.

Tunnel:

- `DELETE` removes only what this authorization wrote last. If another
  authorization has written since, it changes nothing. This holds in the grace
  period too.
- A target other than `http://127.0.0.1:<port>` is refused. The `Host` header is
  not rewritten, and anything but the door's hostname gets a 404.
- Every opening gets a new tunnel and a new connector token; or the token is
  changed and the existing connections are cut. An old connector must never
  serve a new opening.
- The end of a reservation, asked for or by its lease, also removes its DNS
  records.

Operation:

- Rate limits per installation, per bot and per network address, on the exchange
  first of all.
- Documented error codes, stable, without internal detail. A redirect is never
  an answer: the client refuses it.
- Logs without a proof, a signature, an authorization, a connector token or a
  full public address.

## Infrastructure facts for the first deployment

Recommendations from the infrastructure side, not enforced by this code:

- **Provisioner host.** The existing tunnel provisioning service (the one the `cloudflare-provisioned`
  provider already speaks to, `/v1/*` behind a hashed-key bearer) can serve the authorization
  routes as is. Its host is configuration (`provisionerUrl`), never a constant in the archive.
- **Door root.** A root of its own, separate from the provisioner's own domain and from the pairing
  pages' root: for example `door.<zone>` with `assignedOnly` and workers disabled, set in the service's
  `TUNNEL_ROOTS` (configuration, no code). To create when the time comes: that root entry, a wildcard
  DNS record and Cloudflare certificate for it, a dedicated `sk-` key for installations, and a check that
  the service's Cloudflare token covers the zone. The door passes this root as `root`; the client refuses
  any address outside it.
- **Blocking point before public opening.** The Cloudflare account's named-tunnel quota (10 of 10 used at the
  time of writing). One door per installation uses one named tunnel: raise the quota, or share
  tunnels per route, before opening to the public.
- **Egress of hosted machines.** The controller expresses rules as `{host, port}` over TCP only
  (64 at most). The connector is therefore started with `--protocol http2` (TCP 7844; UDP/QUIC is not
  expressible). Rules: `region1.v2.argotunnel.com:7844`, `region2.v2.argotunnel.com:7844`, the
  provisioner host `:443`, and the door root's hosts `:443` for the opening check and the probes; plus the DoH resolvers
  `cloudflare-dns.com:443` and `dns.google:443` if the DNS gate is kept. Which layer applies the rule
  is not readable from the controller code: confirm on a fresh machine that outbound TCP 7844 works and
  UDP is refused.
- The phone-side hosts of the trial page (Telegram's client library and the official sign-in pages)
  are not machine egress.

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
