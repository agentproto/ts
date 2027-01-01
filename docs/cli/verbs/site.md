# Sites

Publish a directory as a small site on a hosting service, read one site's
state and address, and stop one. Three daemon tools, reached with
[`agentproto call`](./call.md):

| Tool | What it does |
|------|--------------|
| `site_publish` | Package a directory, consume the approval that pins the package, publish it. |
| `site_status` | Read one site as the service holds it. Reading needs no approval. |
| `site_stop` | Consume an approval, then stop one site; its data and files stay. |

Plus the two adapter tools: `list_site_adapters` and `setup_site_provider`.

The daemon speaks to a **hosting service** through a contract of three routes
(`POST /v1/sites`, `GET /v1/sites/{id}`, `POST /v1/sites/{id}/stop`). Which
service, and which credential, is configuration on this machine — never a
constant in the code, and the endpoint must be `https` (or a loopback address
during a local test), because a bearer travels on it and the certificate is
always verified.

The service owns the site: its id, its address and the zone that address lives
under. A site id is opaque — `s_` followed by 20 hex characters — and is never
derived from a readable name, so two sites can never collide. The daemon
relays what the service answers and never invents an id or an address.

## Setup

Once per machine. The bearer is one of three, in this order:

| Configuration | What it means |
|---|---|
| `--sessionFrom tunnel:<slug>` + `--oidcIssuer` + `--oidcClientId` | **Reuse a sign-in that already exists**: the OIDC session a tunnel provider's device login wrote (`tunnel-sessions/<slug>.json`, 0600), refreshed here when it expires. The issuer and client id say what that session must be, and a session minted for anything else is refused before it is spent. |
| `--apiKey` | A service that accepts a plain key. |
| `--oidcIssuer` + `--oidcClientId` alone | This provider's own device login, for a service whose login writes a session for it. |

`--oidcAudience` says which audience a token must carry when that differs from
the client id: one or more values, space- or comma-separated. Leave it out and
the client id is the expected audience. None of these values is written into
the daemon.

```bash
agentproto call setup_site_provider --slug sites-http \
  --baseUrl https://host.example.com \
  --sessionFrom tunnel:cloudflare-provisioned \
  --oidcIssuer https://auth.example.com --oidcClientId public-client-id
```

The fields are stored owner-only (0600), never echoed back, and the endpoint is
re-checked on every call. A `401` from the service names the mode in play —
`sessionFrom tunnel:<slug>`, `a stored apiKey`, or the provider's own session —
so the fix is visible without guessing.

### What a wrong sign-in says

The daemon reads the token's own `iss`, `aud` and `exp` before spending
anything (no signature check: the service alone decides whether a token is
genuine). It refuses **before** an approval is consumed, so nobody loses a card
to a configuration mistake, and it names exactly which part is wrong:

| Refusal says | What to change |
|---|---|
| nothing is stored at `…/tunnel-sessions/<slug>.json` | run that provider's device login, or point `sessionFrom` elsewhere |
| the token expired at `<time>` and was not renewed | run that device login again |
| issued by `iss <X>`, this provider expects `iss <Y>` | align `oidcIssuer` with the session |
| carries `aud <X>`, which contains none of the expected audiences | the service must accept that audience for this client — a deployment setting on the service side — or this provider needs an `apiKey`; neither is a code change |
| not a readable signed token | store a signed token there, or use `apiKey` |

```bash
agentproto call list_site_adapters
```

Lists each provider with its status and its `authMode` (`apiKey`, `oidc` or
`none`). No credential and no base URL is returned.

## Approvals

Each write has its own approval target, and the **daemon writes the card from
the payload**: what a person reads is exactly what is pinned, and an agent
cannot describe one act and pin another.

| Target | Payload | Life | The card says |
|--------|---------|------|---------------|
| `action:site:publish` | `{ action, slug, expectedVersion, digest, entry, port }` | 2 h | which site, which version, which package fingerprint |
| `action:site:stop` | `{ siteId, expectedVersion }` | 2 h | which site and version stop, and what stays |

A card lives two hours: one given for a package — or for a stop — must not
still be spendable days later. `expectedVersion` on a stop is what stops an
approval given on Monday from cutting the site on Friday, after it moved on.

`action` and `expectedVersion` are required, on the card and on the call:
without them an approval given for a new site could replace an existing one,
and an old approval could bring an old version back. A `create` card is version
`0`; a `replace` card is a version that exists, so "create version 5" can never
be approved as if it were a creation.

The readable half of an address — the slug — is checked before the card is
opened, so a person never approves a name that cannot be served: 1 to 40
characters, lower-case ASCII letters, digits and inner hyphens, no accent, no
space, no leading or trailing hyphen. A slug is never silently corrected; what
the daemon refuses, it says why.

An **empty slug is allowed**, and means something: an account's first site may
take the account's own address, with no name in front of it. The card says so
in words rather than showing empty quotes. A second such site needs no rule
here — the service refuses the address it has already reserved
(`hostname_taken`). The card schema also refuses the names a host keeps for
itself (`www`, `admin`, `api`, `mail`), so no surface can put one in front of a
person.

A decision made by a **delegated agent is refused** (`approval_delegated`):
only a person approves a site. The approval is consumed on that payload,
before any network call — so a refusal publishes nothing, and a package that
would not match its approval never spends it.

## Publishing

```bash
agentproto call site_publish \
  --approvalId apr_1 --action create --slug demo --expectedVersion 0 \
  --sourceDir ./app --entry server.mjs --port 8080
```

| Option | Required | Meaning |
|--------|----------|---------|
| `--approvalId` | yes | The `action:site:publish` approval for **this** package. |
| `--action` | yes | `create` for a new site, `replace` for a new version. |
| `--slug` | yes | Readable name, unique per account. |
| `--expectedVersion` | yes | `0` for a creation, the version being replaced otherwise. |
| `--sourceDir` | yes | Directory to package, under the session's working directory. |
| `--entry` | yes | Entry point inside the package, relative (`server.mjs`). |
| `--port` | yes | Port the entry listens on, 1024 to 65535. |
| `--digest` | no | The `sha256:...` you expect. Omit to use the one computed here. |
| `--limits` | no | Resource limits asked for; the service caps them. |
| `--sessionId` | no | The session the publish acts for (default: the calling one). |

The order is the whole point of the tool:

1. the daemon must hold `sessionId`, and the caller must be allowed to act for
   it — the same gate `agent_kill` uses. A publish always acts for a session,
   and only a session on this machine: a session running in a sandbox is
   refused (`source_not_local`), because its files live in the box and
   bringing them back is not part of this lot;
2. the source directory is resolved through `realpath` and must lie **under**
   that session's working directory (`source_outside_session` otherwise), so a
   brain without a shell cannot package a home directory. A working directory
   that *is* the home directory, or that contains it, is refused — a bound that
   bounds everything bounds nothing. Nothing is ever read through a link that
   leaves the tree;
3. the package is built locally and hashed. Whatever the approval pinned is
   the package's identity: same files in, same bytes out;
4. the client is resolved — configuration and credential — **before** anything
   is spent, so a forgotten setting never burns someone's approval;
5. the approval is **consumed** on the payload, bound to
   `action:site:publish`, before any network call;
6. only then the publish request, with an `Idempotency-Key` for this attempt.
   A redirect is never followed: the package will not be replayed at a second
   address.

### What a package is

A directory, walked and written into a tar archive, then gzipped. It is
**reproducible**: entries sorted by path, `mtime` 0, `uid`/`gid` 0, empty user
and group names, mode 0644 (0755 for executables), and a gzip wrapper with no
timestamp. Two runs over the same files give the same digest, which is why an
approval can pin it.

What a package may **not** carry is a refusal, never a warning: a symbolic
link, a hard link, a device, a pipe, an absolute path, a `..`, a backslash, a
control character, a duplicate path, or anything a portable tar header would
have to describe with a PAX extension. The same goes for the entries a hosting
machine must never receive: `.git`, `.ssh`, `.aws`, `.config`, `.npmrc`,
`.netrc`, `.env*`, the four private-key names (`id_rsa`, `id_dsa`, `id_ecdsa`,
`id_ed25519`) and any `*.pem` or `*.key` — matched on the lower-cased name, so
`.ENV` and `ID_RSA` are caught too. A file that merely starts with `id_`, like
`id_map.js`, is nobody's key and passes.

Path **characters** are checked here too, because the packer on the other side
rejects anything outside the same set and the daemon refuses to open a card for
a package that will be refused afterwards: a path uses ASCII letters, digits,
dot, underscore, hyphen and slash only, and starts with a letter or a digit. So
`été.txt`, `mon fichier.txt`, `_app/x.js`, `.well-known/x.txt` and `a/[id].js`
are refused here, by name, with no approval spent.

The source is judged by the daemon's own rule for reading a folder whole,
before anything is read: `refuseSecretRead` holds the agentproto homes and
everything under them that is not a folder a tool may read, following links on
the way. A source inside the daemon's own home, or one that contains it, is
refused for that reason — that tree holds provider credentials. Bounds are 20 MiB and 2000 entries, and
they are checked while reading, so an oversized tree fails before anything is
built.

### Reading the answer

| Answer | What it means |
|--------|---------------|
| `status: "live"` | Published. `site.siteId`, `site.hostname`, `site.url` are the service's. |
| `status: "pending"` | Accepted, not placed yet. Read `site_status` before handing the address out. |
| `status: "failed"` | The host reported a failure; this comes back as an error, with the host's own code. |
| An error | Nothing was published. The code says why. |

## Reading and stopping

```bash
agentproto call site_status --siteId s_0123456789abcdef0123
agentproto call site_stop   --approvalId apr_9 --expectedVersion 3 \
  --siteId s_0123456789abcdef0123
```

`site_status` returns the site as the service holds it, including `state`,
`version`, `url` and any `lastError` (a code and a message, never a secret or
a host path).

`site_stop` consumes its `action:site:stop` approval on `{ siteId, expectedVersion }` first,
then stops the process and takes the name down; the data and the files stay.
A site that is already stopped is an explicit `already_stopped` error, not a
silent success. A stopped site still counts against the account's site limit.

Stopping is a person's decision, so an emergency stop is not a daemon verb: it
belongs to the service's own operations route, journalised as such.

## Errors

| Code | Cause |
|------|-------|
| `session_not_found` | No such session on this daemon. |
| `session_not_owned` | The caller may not act for that session. |
| `session_required` | A publish names no session, so there is nothing to confine the source to. |
| `source_outside_session` | The source directory is outside the session's working directory, or that directory is (or contains) the home directory. |
| `source_not_local` | The session runs in a sandbox: its files are in the box, not here. |
| `archive_unsafe` | The package carries something it may not: a link, a refused hidden entry, a bad path. |
| `archive_too_large` | Over 20 MiB or 2000 entries. |
| `approval_not_found` | No such approval. |
| `approval_not_approved` | The approval is not approved (or not anymore). |
| `approval_already_consumed` | The approval was already used. |
| `approval_expired` | The approval expired before it was used. |
| `approval_delegated` | A delegated agent decided it; only a person may. |
| `approval_refused` | The approval is bound to something else; the message names the engine's own code. |
| `digest_mismatch` | The package does not hash to the digest you gave. Nothing was sent, no approval spent. |
| `entry_not_in_archive` | The entry point is not a file of the package. |
| `invalid_site` | Out-of-range `port`, unusable `entry`, reserved or malformed `slug`, malformed `siteId`. |
| `site_not_configured` | No usable `baseUrl` stored: run `setup_site_provider`. |
| `unauthenticated` | The service refused the credential. |
| `not_allowed` | This account may not publish sites on that service. |
| `forbidden` | The service closed the account's door. |
| `site_not_found` | Unknown to this account — the same answer for someone else's site. |
| `slug_taken` | The slug is already used on this account. |
| `hostname_taken` | The address is already reserved, by this account or another. |
| `version_conflict` | The current version is not `expectedVersion`. |
| `already_stopped` | The site is already stopped. |
| `quota_exceeded` | The account is at its site limit; stop one first. |
| `host_full` | The hosting machine is full; nothing was written. |
| `provider_failed` | The host could not place the package. |
| `provider_timeout` | The host did not answer in time; read the state before retrying. |

An error message never contains the service's base URL, a token or a database
address.

## Example

```bash
# Configure once
agentproto call setup_site_provider --slug sites-http \
  --baseUrl https://host.example.com --apiKey sk-example

# Publish, against the approval a person gave for this package
agentproto call site_publish --approvalId apr_1 --action create \
  --slug demo --expectedVersion 0 --sourceDir ./app \
  --entry server.mjs --port 8080

# Is it live yet?
agentproto call site_status --siteId s_0123456789abcdef0123

# Take it down; the data stays
agentproto call site_stop --approvalId apr_9 --expectedVersion 3 \
  --siteId s_0123456789abcdef0123
```

## See also

- [`call.md`](./call.md) — how a daemon tool is reached from the shell
- [`approvals.md`](./approvals.md) — the approvals a publish and a stop consume
- [`tunnel.md`](./tunnel.md) — a local port made reachable, the sibling family
