---
"@agentproto/runtime": minor
---

Sites: three daemon tools — `site_publish`, `site_status`, `site_stop` — over a
hosting service reached through a configurable provider (`list_site_adapters`,
`setup_site_provider`), whose endpoint and credential live in that machine's
setup and never in a constant; the endpoint must be https (or a loopback
address), is re-checked on every call, and a redirect is never followed.

The bearer can be **reused from an existing sign-in**: `sessionFrom:
"tunnel:<slug>"` reads the OIDC session a tunnel provider's device login already
wrote, refreshes it here when it expires, and refuses it unless its issuer and
client id are the ones the provider is configured for (`oidcIssuer` +
`oidcClientId`). A stored `apiKey` stays available for a service that accepts a
plain key, and a `401` names which of the modes is in play. The token's own
`iss`, `aud` and `exp` are read before anything is spent (no signature check)
and a mismatch is refused by name — wrong issuer, audience not accepted,
expired, unreadable — instead of surfacing as a bare `401` after a person's
approval was consumed. The expected issuer and audiences come from the
provider's setup (`oidcIssuer`, `oidcClientId`, and `oidcAudience` when a token
carries an audience other than the client id); no value is written into the
package.

Two new approval targets pin the act itself, and the daemon writes the card from
the payload: `action:site:publish` for `{ action, slug, expectedVersion, digest,
entry, port }` and `action:site:stop` for `{ siteId, expectedVersion }`, both
living two hours. A `create` card is version 0 and a `replace` card a version
that exists, so the two can never be confused. Both are consumed with the target
binding before any network call — and after the client is resolved, so a
forgotten setting never burns someone's approval. A decision made by a delegated
agent is refused: only a person approves a site or its stop.

A slug is checked before the card is opened — 1 to 40 characters, lower-case
ASCII letters, digits and inner hyphens, no accent, no space, no leading or
trailing hyphen — and never silently corrected, so nobody approves a name the
service would refuse. An empty slug is a value, not a missing one: an account's
first site may take the account's own address, and the card says that in words.
The card schema repeats the same rule on its own, reserved host names included,
so no surface can describe a publish that the service would refuse once the
approval was spent.

`site_publish` passes the source through the daemon's own rule for reading a
folder whole (`refuseSecretRead`, the same guard every reading tool follows)
before it reads anything, and then confines it to the real path of the working
directory of the session it acts for, refusing a directory outside it, a working directory
that is the home directory or contains it, a source inside the daemon's own home
(or one that contains it), and a session running in a sandbox
(`source_not_local`). It then packages the directory into a reproducible tar.gz
(entries sorted, `mtime`/`uid`/`gid` zeroed, gzip without a timestamp, 20 MiB
and 2000 entries at most). The package refuses what it may not carry rather than
skipping it: symlinks, hard links, paths needing a PAX extension, absolute
paths, `..`, backslashes, control characters, duplicate entries, and the entries
a hosting machine must never receive (`.git`, `.ssh`, `.aws`, `.config`,
`.npmrc`, `.netrc`, `.env*`, `id_rsa`/`id_dsa`/`id_ecdsa`/`id_ed25519`,
`*.pem`, `*.key`), matched on the lower-cased name. Path characters are held to
the packer's own rule — ASCII letters, digits, dot, underscore, hyphen and
slash, starting with a letter or a digit — so `été.txt`, `mon fichier.txt`,
`_app/x.js`, `.well-known/x.txt` and `a/[id].js` are refused here, before a card
is opened, rather than after a person approved them. The service owns the site id (opaque, `s_` followed by 20
hex), the hostname and the zone; a `202` is reported as in progress, never as
success.
