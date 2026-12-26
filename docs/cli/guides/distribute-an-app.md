# Distribute an app

Once an app runs on your daemon ([scaffold it](create-agentproto-app.md),
[serve it](../verbs/app.md)), the next question is how it reaches other
machines and other people. agentproto ships three distribution primitives,
and none of them need a server beyond static file hosting:

1. **Git install** — `app_install {url, ref, subdir}` clones a repo, and
   `app_resync` keeps the install current against it.
2. **`.agentapp` bundle** — `agentproto app pack` zips the app into a single
   verified artifact; `app_install {url}` installs it from any HTTP host.
3. **Remote catalog** — a static JSON file listing apps; `app_catalog`
   merges it into the local view so a UI can offer one-click installs.

Every install records its **provenance** on the installed-app record
(`source`), which is what makes re-sync, sha verification and reproducible
updates possible.

---

## 1. Install from git: `app_install {url}` + `app_resync`

```jsonc
// via the daemon's MCP tools
app_install {
  "url": "https://github.com/acme/agentproto-apps",
  "ref": "main",            // optional branch or tag
  "subdir": "apps/weather"  // optional path inside the repo
}
```

The install clones the repo at `ref`, resolves the app in `subdir` (or the
repo root), validates its `APP.md` frontmatter, builds the UI bundle when
one is declared, and registers it. The installed record pins:

- the resolved commit (`source.sha`),
- the resolved ref (`source.ref`),
- the URL and subdir.

`app_resync {appId}` re-checks that source later: `git ls-remote` for the
installed ref against the pinned sha. Current → `{changed: false}`; moved →
reinstall and report `{changed: true, from, to}`. The app's durable data
directory (`dataDir`) is kept across a resync, so generated output and
app-scoped storage survive the update.

A failed remote re-install never wipes the previous install: the old record
stays registered and usable until the new one validates.

## 2. Install from a `.agentapp` bundle

```bash
agentproto app pack ./my-app --release --out ./my-app.agentapp
```

`--release` builds the UI first, leaves UI sources, docs, data, scripts,
tests, the root `README.md` / `CHANGELOG.md` / `CONTRIBUTING.md`, repo
tooling config, logs and source maps out of the bundle (`LICENSE` still
ships), strips `ui.build` from the packed APP.md, and refuses files named
like internal working notes (`*BRIEF*.md`, `HANDOFF*.md`, `WORKLOG*`,
`SCRATCH*`, `CLAUDE.md`, `.claude/`). Narrow the contents further with the
APP.md `package` block (`include` / `exclude` globs), or add your own
refusal rules with `--deny-file` — see `agentproto app pack`.

Then host the `.agentapp` file anywhere static files are served, and:

```jsonc
app_install { "url": "https://static.example.com/apps/my-app.agentapp" }
```

The bundle's `sha256` is verified on download and pinned on the record
(`source.kind: "agentapp"`). Corrupted or tampered files are refused.
`app_resync` works the same way: re-download, compare hashes,
`{changed: false}` when identical.

```jsonc
// check what an install actually came from
app_status { "appRunId": "..." }        // runtime view
app_list { "full": true }               // every record incl. source
```

Apps installed from a local `dir` carry no `source`; `app_resync` on those
re-installs the app from that same dir (data dir kept), so the record follows
an APP.md you edited or pulled in place. The daemon also does it at startup,
except for an APP.md that declares `ui.build`: call `app_resync` for those.

## 3. Declare what your app needs and exposes

Distribution works better when the consumer knows what it is accepting.
Four APP.md frontmatter keys describe the app's boundary:

```yaml
---
id: weather-app
name: Weather App
placement: box        # local | box | any | split
requires:
  agentproto: "2.1.0" # the oldest agentproto release the app runs on
  browser: false      # needs the user's real browser
  fs: false           # needs the local filesystem beyond app data
  gpu: false
  secrets: [WEATHER_API_KEY]
  apps: []            # other app ids this app depends on
exposes:
  agents: [weather-assistant]
  workflows: [get-forecast]
accepts:
  tasks: true         # accept A2A tasks (§4)
---
```

- `placement` says where the app wants to run: `local` (host machine),
  `box` (a sandbox box), `any`, or `split`.
- `requires` is the capability contract a host checks before offering the
  app to a user.
- `requires.agentproto` is a minimum, not a range: that release and every later
  one. An older agentproto refuses to install the app, to update to that version
  of it, or to run it, and says which release is needed; an app that is already
  installed stays, with its data. Its workflows do not start either, from a
  routine, a cron job or a retry included, its existing sessions are not resumed,
  restarted or continued, and its own and imported tools do not run. Its page
  still opens and reads its data. Releases that predate this key refuse the
  install too, but name the key instead: say on your page which release the app
  needs. `app pack --entry` copies it to the entry's `minAgentprotoVersion`. A
  daemon built from a checkout counts as the release its pending changes will
  become, shown by `agentproto --version` and `agentproto daemon status`.
- `exposes` is the A2A-visible surface — ids must exist among the app's
  declared agents/workflows.

`app_apply` validates `requires` on the same scope before the app's
capabilities become available there.

## 4. Expose the app over A2A

Every installed app that sets `exposes` and `accepts.tasks` gets two HTTP
routes on the daemon:

```
GET  /.well-known/agent-card.json                    the daemon index card
GET  /a2a/apps/:appId/.well-known/agent-card.json    one card per app
POST /a2a/apps/:appId                                A2A 1.0 JSON-RPC task ingress
```

The card is built by `@agentproto/a2a` from the app handle: name,
description, and one skill per exposed agent/workflow. `SendMessage` against
the ingress starts an app run of the requested agent skill, and `GetTask`
reads back its state and the agent's answer. Nothing else opens: an app that
does not set `accepts.tasks` has no ingress at all. The full round trip,
including calling it from another machine, is in
[Call an app's agents over A2A](a2a.md).

## 5. Publish a remote catalog

The default public catalog is a static JSON file served at
`https://agentproto.sh/catalog/v1/apps.json`, which relays the
`catalog/v1/apps.json` generated in the `agentproto/apps` repo (see
[the public catalog flow](#the-public-catalog-flow) below). The
`.agentapp` bundles it references are assets of GitHub Releases on the
public `agentproto/apps` repo: one release per app version, tagged
`<slug>@<version>` (the `slug` is the last segment of the appId without its
scope: `@agentik/session-chat` -> `session-chat`), with the bundle attached
as `<slug>-<version>.agentapp`. Its asset URL is therefore
`https://github.com/agentproto/apps/releases/download/<slug>%40<version>/<slug>-<version>.agentapp`
(the `@` of the tag is encoded `%40`).

Any catalog is still just a **static JSON file** on any HTTP host, in the
`app-catalog/v1` format:

```json
{
  "schema": "app-catalog/v1",
  "generatedAt": "2026-10-02T00:00:00Z",
  "entries": [
    {
      "appId": "weather-app",
      "name": "Weather App",
      "description": "Forecasts and alerts",
      "category": "app",
      "version": "1.2.0",
      "tier": "bundle",
      "publisher": "example",
      "publisherUrl": "https://example.com",
      "license": { "kind": "free" },
      "source": {
        "kind": "agentapp",
        "url": "https://static.example.com/apps/weather-app-1.2.0.agentapp",
        "sha256": "3f5a0c9e8b7d6a5f4e3d2c1b0a9f8e7d6c5b4a3f2e1d0c9b8a7f6e5d4c3b2a1f",
        "version": "1.2.0"
      }
    }
  ]
}
```

Only `appId` and `source` are required. A `.agentapp` source needs `url`,
`sha256` (the bundle's `manifest.json` digest, printed by
`agentproto app pack --release --json`) and `version`; a git source needs
`url` and the pinned commit `sha` (plus optional `ref` / `subdir`). The
other fields (`name`, `description`, `category`, `icon`, `version`, `tier`
-- `git` | `bundle` | `hosted`, `placement`, `publisher`, `publisherUrl`,
`license`, `requires`, `dependencies`, `minAgentprotoVersion`, `featured`) are optional
metadata for a store UI. Unknown fields are ignored; an entry that fails
validation is skipped with a warning, the rest of the catalog still loads.
`dependencies` (`[{ id, version?, optional? }]`) lists the apps the app needs;
`app pack --entry` writes it from the app's `requires.apps`.

### Paid apps in a catalog (experimental)

> **Experimental.** These fields may change without a deprecation period.
> A catalog describes a paid app and agentproto installs it with an
> entitlement; buying happens on the publisher's own page.

A catalog document can announce, besides `entries`:

```json
{
  "schema": "app-catalog/v1",
  "keys": [{ "keyId": "acme-2026", "publicKey": "<base64 of the SPKI DER of an Ed25519 key>" }],
  "latestCoveredUrl": "https://shop.example.com/catalog/latest-covered",
  "entitlementRefreshUrl": "https://shop.example.com/entitlements/refresh",
  "entries": [
    {
      "appId": "@acme/reports",
      "version": "2.0.0",
      "releasedAt": "2026-12-01",
      "entitlement": { "required": true, "purchaseUrl": "https://shop.example.com/buy/reports" },
      "source": { "kind": "agentapp", "url": "https://shop.example.com/reports-2.0.0.agentapp", "sha256": "…", "version": "2.0.0", "archiveSha256": "…" }
    }
  ]
}
```

- `keys` are the publisher's Ed25519 public keys, the ones that verify the
  entitlements it issues. A key that is not well formed is dropped with a
  warning; the catalog still loads.
- `entitlement.required` marks an app that needs a signed entitlement;
  `purchaseUrl` (https) is where it is bought. `releasedAt`
  (`YYYY-MM-DD` or `YYYY-MM-DDTHH:MM:SS[.sss]Z`, fractions of a second
  accepted) is the release date of that version,
  compared with the end of the entitlement's update window. The schema stays
  shape-only, so a paid entry without `releasedAt` still loads (an older reader
  must never drop an entry over a limit); but no entitlement covers a version
  without a date. The helper `paidEntryProblems` reports a paid entry whose
  `releasedAt` is missing or not a readable date (same reading as the
  entitlement's update window); `app pack --entry` and `catalog verify` call it,
  so such an entry is flagged when it is produced or verified.
- `latestCoveredUrl` (https, on the origin of the catalog) is where agentproto
  asks for the latest version an entitlement covers. See
  [When the update window is over](#when-the-update-window-is-over).
- `entitlementRefreshUrl` (https) is where a newer entitlement is fetched to
  replace the one a machine holds. It must be on the catalog's own origin
  (same scheme, host and port); one that is not, or is not an https address, is
  dropped with a warning and the catalog still loads. Nothing calls it yet.
- `source.archiveSha256` is the SHA-256 (64 hex characters) of the whole
  `.agentapp` file, so that the archive can be checked before it is opened:
  the `sha256` next to it covers the contents of the files, not their names.
  `app pack --entry` writes it. It is required for a paid entry, which must be
  an `.agentapp` package: `paidEntryProblems` reports a paid entry without it,
  while the schema stays shape-only and the entry still loads. A value that is
  not 64 hex characters makes the entry invalid, never "unchecked".
- Optional, inside `entitlement`: `editions` (a non-empty list of distinct
  edition names this listing sells; absent means any), `fix: true` (this
  version repairs a version that was sold: it lifts the end of the update
  window (`updatesUntil`) and nothing else; the end of use, the device, the
  edition and a withdrawal are still checked), `model` (`purchase` or
  `subscription`) and `trialUrl` (https). `model` and `trialUrl` are for
  display only; what an entitlement allows comes from its own claims. An entry
  with any of them wrong (an empty list, a repeated name, `fix: false`, an
  unknown `model`, an address that is not https) is skipped with a warning, like
  one with a bad `purchaseUrl`. A reader from before this change ignores all of
  them. `editions` and `fix` are applied when a paid app is installed or
  updated; see [Editions and repairs](#editions-and-repairs).
- **Showcase.** An entry may have no package: no `source`, but
  `publisherCatalogUrl` (https; the catalog that lists the installable entry)
  and usually `entitlement.purchaseUrl`. `source` is required for every other
  entry. A showcase is returned apart from the installable entries
  (`bySource[].showcases`), so nothing that installs from entries meets one.

**Trust.** The keys of a catalog are valid for that catalog and the apps it
publishes, and no others. `app_catalog`'s remote client returns them per
source, next to that source's address (`bySource[].url` and its normalised
form `catalogUrl`, the form an entitlement's `catalog` claim takes); they are
never merged across sources. A `keyId` announced twice with different keys is
dropped (all of its keys) with a warning; announced twice with the same key, it
is kept once. When a source cannot be reached, its keys come from the last copy
read (`stale: true`), so a key withdrawn since may still be listed there.
`purchaseUrl`, `publisherCatalogUrl` and a showcase's `publisherUrl` are read in
normalised form and refused when they carry credentials or a backslash. A key
must be written in canonical base64 (no whitespace); otherwise it is dropped
with a warning.

**Publishing.** `agentproto app pack --release --entry --purchase-url <https-url> --released-at <date>` writes a paid entry (both options or neither; nothing is written otherwise); without them the entry is the free entry as before. `agentproto catalog build --base` carries the base's `keys`, `latestCoveredUrl` and showcases as written, and fails on a key it cannot read or that carries anything besides `keyId` and `publicKey` (a private key is never read or accepted). `catalog verify` downloads nothing for a showcase, and reports a reserved bundle that answers HTTP 401 or 403 as "not checked, entitlement required" with exit code 3 (1 stays "a check failed", 0 only when everything was checked); it sends no entitlement. `paidEntryProblems` is now called by `app pack --entry` and `catalog verify`. `app pack --entry` also writes `source.archiveSha256`, for every entry, free or paid; `catalog verify` checks it against the downloaded file before opening the archive, and a mismatch is a failure. `catalog build --base` also carries `entitlementRefreshUrl`, as written (https, normalised form, otherwise the build fails), and keeps each entry's `entitlement` fields and `source.archiveSha256` as written.

**Presenting an entitlement.** The package of a paid entry is requested with
`Authorization: Bearer <entitlement>`, over https, and only at the exact origin (host and port) of the catalog that issued
it: serve the package from there, or answer with a redirect. A redirect to
another https origin is followed without the entitlement, so sign that address
if it must stay private. Answer 401 or 403 to refuse. The first time a
publisher is met the user confirms the address of its catalog and its keys;
a new or changed key counts only once the user confirms it, and a key you stop
announcing stops counting. Keep the old key announced until the entitlements it
signed have been replaced.

**Installing.** `app_install`, `app_resync`, `app_provision` and
`app_install_plan_apply` check the recorded entitlement before the first write, then download with it. Refusals
have a code: `entitlement-required`, `entitlement-invalid`,
`entitlement-unsupported`, `entitlement-version-not-covered`. The package
is downloaded only when the entry gives `source.archiveSha256`, and the file is
checked against it before it is opened. A refused update
leaves the installed app and its data as they are. The install record notes the
license id, the `editions` the package accepts and its `purchaseUrl`, and nothing
else; the entitlement is kept in
`~/.agentproto/entitlements/`, and stays when the app is uninstalled or when the
publisher answers 401 or 403. The catalog of a confirmed publisher is read like a
configured one, so updates follow it; the question put to the user says so. `app_install` takes the path of a license
file (`licenseFile`), never the entitlement, and never confirms a publisher in
the user's place: the user does it with
[`agentproto app license add`](../verbs/app.md). Give buyers a file, or an https
address that answers with `{"entitlement": "..."}` or with the text of the
entitlement alone, and publish the fingerprint of your keys where they can compare it. Do not make that
address single-use: a buyer who stops to compare the fingerprint asks for it
again.

#### Editions and repairs

A listing with `editions` opens only for an entitlement whose `edition` is one of
them. Another one is refused as `entitlement-invalid`, before any download, and
no other version is looked for. `agentproto app license add` compares too, with
the editions the installed package accepts, or with the listing when the app is
not installed: a license for another edition is not recorded, and the previous
one stays. To change edition, the user installs the package of the edition they
bought, with its license.

A version marked `fix: true` is installed even when it was released after the
update window. Its edition is still compared. Your server decides who gets the
file: answer 401 or 403 to an entitlement the repair is not for, because it was
sold for an earlier series for instance. When that repair came out after the
update window, agentproto then asks `latestCoveredUrl` once, as described below,
so answer there with the repair of the series that was sold.

#### When the update window is over

An installed app keeps working: nothing is checked when it starts.
`app_updates` says `covered: false` for a version released after the window. If
the entitlement covers another version that is newer than the installed one, it
is named in `coveredVersion`, and `app_resync` installs it. Otherwise
`app_resync` refuses, and the installed version stays: an app never goes back to
an earlier version. Both give `renewal`: the entry's `purchaseUrl` and the
license id to name there.

A new installation also gets the latest version the entitlement covers. To find
it, agentproto sends `GET <latestCoveredUrl>` with `Authorization: Bearer <entitlement>`.
Answer 200 with one catalog entry, in the same form as in `entries`, for an
older version than the listed one, with its `releasedAt` and its own `sha256` and
`archiveSha256`;
404 when no version is covered; 401 or 403 to refuse. The digest of that version
is not in the catalog, so this answer is trusted as the catalog is: the address
must be on the exact origin of the catalog, and a redirect is not followed. The
package is then downloaded and checked like any other.

**What `app_catalog` reports.** A paid installable entry carries `entitlement`
(`required`, `purchaseUrl`) and `releasedAt`. A showcase is a row with
`installable: false` and no `source`, listed after every installable row (local
entries, remote entries, installed apps and builtin panels) whatever the order of
the sources; it is left out when its app id is already listed, or superseded
(`replaces`) by a row that is listed. It carries `publisherCatalogUrl` and
`entitlement.purchaseUrl`, never offers an install, and `agentproto app install`
answers it with those addresses; `agentproto app catalog` lists it apart, and the
App Store panel shows links instead of an Install button. A source that announces
`keys` or a `latestCoveredUrl` gets one entry in a `{ sources }` content block
(`catalogUrl`, `entitlementCatalogUrl` in the form an entitlement's `catalog`
claim takes, `keys`, `latestCoveredUrl`, `stale`), once per source and never
repeated on a row. Content blocks come in a fixed order: the rows, then
`{ sources }` when present, then `{ warnings }` when present, always last. With no
paid field in any source, the output is what it always was. `agentproto app catalog --json` carries that block as a `sources`
member, between `entries` and `warnings`, only when a source announced something.

**Compatibility.** A free entry reads exactly as before. A daemon from before
this change ignores `keys`, `latestCoveredUrl`, `entitlement` and `releasedAt`
(unknown fields are ignored), and skips a showcase with the warning
`entries[N] invalid`, since its entry schema requires `source`: a showcase
must not be published before a version that reads it is released.

### Publishing with the CLI: pack --release --entry, then catalog build

You do not have to hand-write those entries. Two CLI verbs cover the
publishing path:

```sh
# 1. Pack a release bundle AND write a catalog entry next to it:
agentproto app pack <appDir> --release --entry [--out <dir|file.agentapp>] \
  [--asset-url <url>] [--publisher <name>]
```

`--entry` (which requires `--release`) writes the bundle as
`<slug>-<version>.agentapp` and a validated `<slug>-<version>.entry.json`
catalog entry beside it: `appId`, `name`, `description`, `category`, `icon`
and `placement` come from the APP.md frontmatter, `version` must be
declared there (packing fails without it), `tier` is `bundle`, `license`
defaults to `{kind: "free"}`, and `source` carries the bundle's own
`sha256` (the exact digest `app_install {sha256}` verifies at install
time), its byte `size`, and the asset `url`: `--asset-url` if given, else
the GitHub Releases URL of the `agentproto/apps` repo described above.

```sh
# 2. Merge the entries into the published apps.json:
agentproto catalog build <entry.json|dir>... --out <apps.json> \
  [--base <apps.json>] [--check] [--emit-ts <first-party-catalog.ts>]
```

`catalog build` validates every entry file (a directory is walked
recursively for `*.json`, so it can take the `agentproto/apps` repo's
`entries/` tree directly), merges them over `--base` by `appId` (an
incoming entry replaces the existing one when its version is >=; an older
version is warned about and ignored) and writes a deterministic document:
entries sorted by `appId`, 2-space indent, trailing newline. Without
`--base`, the result contains exactly the given entries, so a deleted
`entries/<appId>.json` makes the app disappear from the catalog; the same
`appId` twice among the inputs is an error. `generatedAt` is kept
from `--base` when nothing changed, so a no-op build produces no diff.
`--check` writes nothing and exits 1 when `--out` is out of date
(ignoring `generatedAt`), the CI drift guard. `--emit-ts` also
renders the daemon's embedded first-party fallback
(`packages/runtime/src/first-party-catalog.ts`); the same file is
regenerated from the live published catalog by
`pnpm --filter @agentproto/runtime catalog:first-party`, which runs with
each release that bumps `@agentproto/runtime`
(`scripts/version-packages.mjs`). Publishing an app needs no change in this
repo: daemons read the live catalog, and the embedded list is only used when
that catalog is unreachable and no copy of it is on disk.

### The public catalog flow

The public catalog's SOURCE is the `agentproto/apps` repo, not a hand-held
JSON blob:

- `entries/<appId>.json` holds one `AppCatalogEntry` per app (the file an
  `app pack --release --entry` writes, committed under its appId).
- The repo's CI regenerates `catalog/v1/apps.json` with
  `agentproto catalog build entries --out catalog/v1/apps.json --check`.
- The site serves that generated file at
  `https://agentproto.sh/catalog/v1/apps.json` (the URL
  `DEFAULT_CATALOG_SOURCE_URL` points at), by relaying it. Bundles are
  still GitHub Release assets: first-party ones on `agentproto/apps`,
  third-party ones wherever the publisher hosts them.

To publish a third-party app:

1. Host the `.agentapp` somewhere https-reachable (e.g. a GitHub Release
   on your own repo).
2. `agentproto app pack <appDir> --release --entry --asset-url <url>`:
   the entry's `source.url` points at your hosting.
3. Check it locally before anyone else sees it:
   `agentproto catalog verify <entry.json>` (add
   `--offline-file <appId>=<local>.agentapp` to skip the download). This
   downloads/substitutes the bundle, checks size and digest, unpacks it,
   and confirms the APP.md matches and passes `app validate`.
4. Open a PR on `agentproto/apps` adding `entries/<appId>.json`. Ids under
   the `@agentproto/*` scope are reserved for the maintainers (that rule
   is enforced by the repo's CI, which knows the PR author, not by the
   CLI).

### Store listing (the page at agentproto.sh/apps/&lt;slug&gt;)

An entry can carry a store listing, shown on the public page
`https://agentproto.sh/apps/<slug>` and in the daemon's `/store`: `tagline`,
`longDescription` (markdown; raw HTML is not rendered), `screenshots`
(`{url, alt, width?, height?}`), `icon`, `categories`, `publisher`,
`publisherUrl`, `homepage`, `repository`. All are optional. Declare them in
APP.md and `app pack --release --entry` puts them in the entry:

```yaml
store:
  tagline: Notes with your agents.            # 1 to 120 characters
  categories: [productivity, notes]            # at most 5, [a-z0-9-]
  publisher: Acme
  publisherUrl: https://acme.dev                # https only
  homepage: https://acme.dev/notes             # https only
  repository: https://github.com/acme/notes
  icon: store/icon.svg                         # app path or https URL; png/jpeg/webp/svg, 256 KB max
  listing: store/LISTING.md                    # long description, 20 000 characters max
  screenshots:                                 # at most 8; png/jpeg/webp, 1 MB max each
    - path: store/screenshots/editor.png
      alt: The note editor next to an agent session   # required
    - url: https://acme.dev/shots/sync.png
      alt: Notes synced across sessions
```

`store/` never ships in the bundle. Local media (`path:`) are checked
(format, size, png/jpeg pixel size), copied to
`media/<appId>/<version>/` next to the entry, and referenced as
`<media-base-url>/<file>`. The default base is the catalog repo
(`https://raw.githubusercontent.com/agentproto/apps/main/media/<appId>/<version>`):
add that `media/` folder to your entry PR. To host media yourself, pass
`--media-base-url https://your.host/path` and upload the folder there.

`agentproto catalog verify` re-checks the listing: limits, https URLs, alt
text, and each image's format and size. The agentproto/apps CI runs it
with `--local-media https://raw.githubusercontent.com/agentproto/apps/main/=.`
so media added by the PR are read from the checkout before they exist on
`main`.

`app_catalog` always queries the **default public catalog** first, then
the sources you add. Add yours in either place (config wins over the
catalog file when both list sources; both ADD to the default one):

```jsonc
// ~/.agentproto/app-catalog.json:
{ "apps": [], "sources": [{ "url": "https://static.example.com/catalog.json" }] }
// or daemon config:
{ "catalog": { "sources": [{ "url": "https://static.example.com/catalog.json" }] } }
// turn the default catalog off, or point it elsewhere:
{ "catalog": { "defaultSource": false } }
```

`app_catalog` merges remote entries after local ones (dedupe by `appId`,
first wins — the default catalog before yours), caches each source for 5
minutes in memory and keeps its last good copy under
`~/.agentproto/cache/catalog/`, and `app_catalog {refresh: true}` bypasses
the in-memory cache. A failing source — bad JSON, timeout, 5xx — never
fails the tool: it is reported in the response's `warnings[]` and its
cached copy is served with `stale: true`. When the default catalog has
never been reachable, a small first-party list embedded in the daemon
stands in for it (`origin: "embedded"`).

Each remote entry carries its `source`, so a store UI can call
`app_install {url, ref, subdir, sha}` (git) or `app_install {url, sha256}`
(`.agentapp`) straight from the listing — passing the entry's digest makes
the install refuse anything that doesn't match it. That is the whole
registry story: a static JSON file next to static `.agentapp` files on any
HTTP host, no server logic required.

### Updates

Pass the entry's `catalogUrl` when installing from a listing —
`app_install {url, sha256, catalogUrl}` — and the record keeps
`source.catalogId`. From then on:

- `app_updates` compares each catalog-tracked app with its catalog's current
  entry (without installing anything): an entry is an update when its digest
  / commit differs and its version is not lower than the installed one.
- `app_resync {appId}` installs that entry — from the entry's own URL,
  verified against its digest — so a new release published under a new,
  versioned URL (`my-app-0.3.0.agentapp`) is picked up. Only the catalog the
  app was installed from is followed, never another source listing the same
  `appId`.
- `app_catalog` marks such an entry `updateAvailable: true`.

---

## The full loop

```bash
# author & publish (once)
agentproto app pack ./my-app --release --out ./my-app.agentapp
# host my-app.agentapp + catalog.json on any static host

# consume (anywhere)
app_install { "url": "https://static.example.com/apps/my-app.agentapp" }
app_catalog { "refresh": true }          # see the remote listing
app_resync { "appId": "my-app" }         # later: pick up the new bundle
```

Related pages: [app verb reference](../verbs/app.md),
[scaffold an app](create-agentproto-app.md),
[app agent tools](app-agent-tools.md).
