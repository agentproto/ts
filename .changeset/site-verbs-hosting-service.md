---
"@agentproto/runtime": minor
---

Sites: three daemon tools — `site_publish`, `site_status`, `site_stop` — over a
hosting service reached through a configurable provider (`list_site_adapters`,
`setup_site_provider`), whose endpoint and credential live in that machine's
setup and never in a constant; the endpoint must be https (or a loopback
address) and is re-checked on every call.

Two new approval targets pin the act itself, and the daemon writes the card from
the payload: `action:site:publish` for `{ action, slug, expectedVersion, digest,
entry, port }` and `action:site:stop` for `{ siteId, expectedVersion }`, both
living two hours. They are consumed with the target binding before any network
call, and a decision made by a delegated agent is refused — only a person
approves a site or its stop.

`site_publish` confines the source to the real path of the working directory of
the session it acts for, refusing a directory outside it, a working directory
that is the home directory or contains it, and a session running in a sandbox
(`source_not_local`). It then packages the directory into a reproducible tar.gz
(entries sorted, `mtime`/`uid`/`gid` zeroed, gzip without a timestamp, 20 MiB
and 2000 entries at most). The package refuses what it may not carry rather than
skipping it: symlinks, hard links, paths needing a PAX extension, absolute
paths, `..`, backslashes, control characters, duplicate entries, and the entries
a hosting machine must never receive (`.git`, `.ssh`, `.aws`, `.config`,
`.npmrc`, `.env*`, `*.pem`, `*.key`). The service owns the site id (opaque, `s_`
followed by 20 hex), the hostname and the zone; a `202` is reported as in
progress, never as success.
