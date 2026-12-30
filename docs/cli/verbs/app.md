# `agentproto app`

```text
agentproto app install <appDir|url|file.agentapp|appId> [--ref <ref>] [--subdir <path>] [--data-dir <path>] [--repoint] [--json] [--yes] [--no-dependencies]
agentproto app install <appId> --license <file|https url|-> [--catalog <url>] [--trust-publisher <fingerprint>] [--data-dir <path>]
agentproto app license add <appId> [<file|https url|->] [--catalog <url>] [--trust-publisher <fingerprint>]
agentproto app resync <appId>
agentproto app list
agentproto app data init-root <path>
agentproto app tunnel <dir> [--session <id>] [--hostname <fqdn>] [--name <name>] [--public] [--json]
agentproto app catalog [--refresh] [--json]
agentproto app setup  <appId> [--only <id>] [--force] [--dry-run] [--yes]
                       [--answer <id>=<v>] [--decline <id>]
                       [--allow-setup-cmd]
agentproto app secret set  <appId> <NAME> [--from-file <path>] [--replace]
agentproto app secret rm   <appId> <NAME>
agentproto app secret list <appId> [--json]
agentproto app uninstall <appId> [--json]
agentproto app update [<appId>|--all] [--dry-run] [--json]
agentproto app store [--print]
agentproto app pack   <appDir> [--out <path.agentapp>] [--release]
                       [--deny-file <rules.json>] [--json]
agentproto app unpack <file.agentapp> [--dir <outDir>] [--json]
agentproto app serve  [appDir] [--port <n>] [--allow-origin <origin>] [--app <appId>] [--json]
                      [--remote-mcp-url <url>] [--remote-mcp-auth <token>]
                      [--remote-app-id <appId>]
agentproto app build  <appDir> [--json]
agentproto app dev    <appDir> [--port <n>] [--allow-origin <origin>] [--json] [-- <viteArgs...>]
agentproto app init   <template> [dir]
agentproto app validate [dir] [--json]
```

> This page covers the `agentproto app` CLI verb (install/serve/pack/build/
> dev/tunnel). For what a bundled agent can actually reach at runtime — `app_run`,
> and which tool ids an `AGENT.md` can declare — see [Which tools can an app
> agent call?](../guides/app-agent-tools.md).

Bundle an agentproto app folder (one carrying a valid `.agentproto/APP.md`)
into a single self-contained `.agentapp` tar.gz — the "APK for agentproto
apps" — and unpack that bundle back into a folder, verifying an aggregate
SHA-256 before restoring. Entirely local and dependency-free (system `tar`):
no daemon, no network. `build` and `dev` compile/run an app's optional `ui/`
**source** project (Vite + TypeScript) into/against the static
`.agentproto/ui/` that `serve`, `pack`, and the MCP-Apps panel actually
consume — see [Optional `ui/` source project](#optional-ui-source-project)
below.

An app folder is any directory with `.agentproto/APP.md` plus the agents
(`.agentproto/agents/<id>/AGENT.md`), workflows
(`.agentproto/workflows/<id>/WORKFLOW.md`), and optional UI
(`.agentproto/ui/`) it references — the shape `defineApp().emit(dir)`
(`@agentproto/app`) produces. The bundle walks the WHOLE folder
(including `.agentproto/` and any loose workspace files, but skipping any
`node_modules/` or `.git/` directory at any depth — a `ui/` source tree ships
both and neither belongs in the shipped app), so unpacking restores the
exact tree and relative paths that `readAppRefs` / `app_install` depend on
survive the round-trip. The APP.md `package` block narrows what ships, and
`pack --release` drops dev-only files and the build step (see `pack` below).

## Subverbs

### `install <appDir|url|file.agentapp|appId> [--ref <ref>] [--subdir <path>] [--data-dir <path>] [--repoint] [--json]`

Register the app (its `id` from `.agentproto/APP.md`) → `<appDir>` mapping in
`~/.agentproto/apps.json`, the same file the daemon's `app_install` writes, so
`agentproto app serve --app <id>` and the daemon can resolve it. Idempotent:
re-running for the same id updates the entry. With the daemon up the install is
`app_install {dir}`; with it down the CLI runs the same install in-process, so
the record (agents, workflows, ui, …) is identical either way. An app that does
not load is rejected, not registered.

The client resolves the daemon port as `AGENTPROTO_DAEMON_PORT` > `daemon.port` in
this home's config > `18790`. Before a write, it checks the daemon's `/health` home
identity: if the answering daemon serves another agentproto home, the
command refuses and names both homes. Start a daemon for this home, or
target the other one explicitly with `AGENTPROTO_DAEMON_PORT` or
`AGENTPROTO_DAEMON_URL` if that is what you meant.

If APP.md's `ui` block declares a `build` (`{ command, cwd?, sources? }`),
`app_install` builds the UI bundle first when it's missing or older than the
newest matching `sources` file — see [`ui.build`](#ui-build-dont-commit-the-generated-bundle)
below. No `ui.build` and a missing `ui.path` fails install with a clear
error naming the path, same as before this existed.

| Flag | Default | Description |
|------|---------|-------------|
| `--yes` | off | For a catalog `<appId>` whose app requires other apps: accept the install plan (the apps it requires, in install order, where each comes from, what is already installed, what is optional) without asking. Without it the CLI shows the plan and asks. The install is all or nothing: if a step fails, the apps it added are removed again. Not used with `--license`. |
| `--no-dependencies` | off | Install the app alone, without the apps it requires. Not used with `--license`. |
| `--data-dir <path>` | see below | Where the app's durable data — everything `app_data_read` / `app_data_write` / `app_data_list` touch — lives. Absolute, `~`-relative, or relative to `<appDir>` (a path that lands inside the app's code dir is a forbidden location — see below). This is what keeps multi-GB generated output out of the app's source tree. |
| `--json` | off | Print the daemon's answer as JSON instead of the short human summary (`installed <id> <version>`, data dir, `open: <address>`). For a single app that is the full install record; for an app installed with its dependencies it is the plan answer `{ installed: [...], skipped: [...] }`. The summary also lists warnings, unmet requirements and services that did not start, and points to `--json` when there are any. |

With the host link policy enabled, a local install while the daemon is stopped reports a newly declared Telegram route in the summary and as `linkRouteAdded` in JSON.

The registered **data dir** is resolved by the AIP-53 data plan, in order:
`--data-dir` → the operator's `apps.dataDirs.<appId>` config key → the
entry's previously registered data dir (a bare re-install never moves an
app's data) → the global data root: `apps.dataRoot` in the config, else
`$AGENTPROTO_APP_DATA_ROOT`, else `~/.agentproto/app-data/<url-encoded
appId>`. It is stored absolute; the daemon's `app_install {dir, dataDir}`
follows the same precedence. The APP.md `data.dir` frontmatter hint no
longer places data — it only names the app's legacy data location inside
its code dir. Local and remote installs share the same default; only an
explicit `--data-dir` or the config keys override it.

Whatever level produced it, the resolved dir goes through the AIP-53
**forbidden-locations** control, after symbolic links are resolved: a dir
inside the app's code dir (a reinstall replaces that tree), inside a git
working tree (a `.git` file or directory at an ancestor), or inside a
temporary directory (`/tmp`, `/var/folders`, `os.tmpdir()`) is refused,
with the violated rule named in the error. The same control re-checks
every configured root and every `apps.dataDirs` entry when the daemon
loads its config, and audits existing installs: an app recorded in a
forbidden location is not broken — it keeps running, flagged
`data-location-unsafe` in `app_list` and `daemon_health`, until its data
is relocated.

The data dir (and the state root, separately) is also guarded by AIP-53
**data markers**. The root of a data dir is its nearest ancestor that
carries `.agentproto-data-root.json` (the folder itself counts). An app
first initialized under a marked root records the root's id, and its data
dir carries `.agentproto-app-data.json`; a reinstall never touches either
marker. Since the daemon never writes the root marker itself, a data root
is marked by the operator with
[`agentproto app data init-root <path>`](#data-init-root-path) (the data
root, the state root, or any parent of them). From there the availability
guard applies:

- An app whose data root carries no marker (or a marker naming another
  root) is refused `APP_DATA_UNAVAILABLE` by `app_run`, `app_call`,
  `app_tool_call`, every `app_data_*` / `app_state_*` tool and service
  startup; the error names the expected marker and its path, and nothing
  is created on the way. Install is only downgraded to an immediate
  `data-unavailable` issue in `registryProblems` naming `init-root` (the
  app runs, its data tools refuse).
- An initialized app whose data dir (or its marker) is gone is refused
  `APP_DATA_MISSING`: a data dir is never silently recreated, because a
  recreated dir would silently read as "empty" and get overwritten.
- A data dir whose marker names a different root, or that exists with
  files but no marker, is refused `APP_DATA_CONFLICT` and never adopted
  or overwritten; at install the conflict is fatal (nothing is
  installed). Reads included: a never-initialized app never serves a
  directory that already holds foreign data.
- A reinstall onto the same data dir keeps the recorded root id. A
  reinstall onto a DIFFERENT data dir (or state dir) is a relocation:
  the stale root id is dropped and the new dir is first-initialized -
  adopted when its marker names this app under the new root, refused on
  foreign data - instead of stranding the app behind the old root id.
- An app whose recorded data dir still sits under its code dir (a
  pre-data-plan layout) is exempt: it keeps the legacy behavior, no
  guard, no markers.
- The daemon audits all of this at boot and periodically: the issues show
  up as `data-unavailable` / `data-missing` in `app_list`'s
  `registryProblems`, and when a root's marker comes back the app's
  background services are re-ensured.

How paths resolve against it (the daemon's rule, `packages/runtime/src/app-data.ts`):

1. An app-relative path resolves under the data dir.
2. Under the default layout (`dataDir` = `<appDir>/data`, or a record written
   before the field existed) a leading `data/` is the legacy spelling from
   when the plane was anchored at `<appDir>` and is dropped —
   `data/trips/x.json` and `trips/x.json` name the same file.
3. While the recorded data dir sits under the app's code dir (the
   pre-data-plan layout above), a path (or its top-level folder) that does
   not exist under the data dir but does under `<appDir>` resolves there:
   files written by a pre-data-dir install keep working, and
   `app_data_list` merges both views. Once the data lives outside the
   code dir the fallback is cut: no read or write resolves under the
   code dir any more, and the availability guard owns the data dir.

#### Installing from a git URL or a `.agentapp`

A git URL (`https://…`, `git@…`, `file://…`) or a `.agentapp` (an `https://`
/ `file://` URL, or a local path) is installed **by the running daemon**
(`app_install {url, ref?, subdir?}` / `{file}`), so start the daemon first:

- **git**: shallow clone into `<daemon state dir>/apps/<repo>[-<subdir>]`
  (`~/.agentproto/apps/…`, never your cwd). `--ref` picks a branch or tag,
  `--subdir` the app's path inside the repo. The installed commit is pinned
  as `source: { kind: "git", url, ref?, sha, subdir? }`.
- **`.agentapp`**: downloaded (30 s timeout, 200 MB cap) or read, digest
  verified exactly like `unpack`, then installed under
  `<state dir>/apps/<id>`. Pinned as
  `source: { kind: "agentapp", url, sha256, version }`. A digest mismatch
  refuses the install and leaves any previous install untouched.

Re-installing replaces the app dir atomically and keeps the app's data dir.
`app_list` / `app_status` show `source`.

#### Installing by app id from the catalog

An `@scope/name` argument that is **not** an existing path is looked up in
the daemon's `app_catalog` (the default catalog is
https://agentproto.sh/catalog/v1/apps.json). The entry's pinned source is
installed: `{url, sha256}` for a bundle, `{url, ref, subdir, sha}` for git,
plus the catalog URL so `update` follows that catalog. A git entry still
never runs `ui.build` without `--allow-build`. An existing path always wins;
an unknown id fails and points at `agentproto app catalog`.

```bash
agentproto app install @agentproto/session-chat
```

#### Installing a paid app (experimental)

```bash
agentproto app install @acme/reports --license ./reports-license.txt
```

`--license` records the license of the app, then installs the version its
catalog lists. It accepts:

- a file that holds the entitlement (preferred);
- the https address the publisher gave you;
- `-`: a hidden prompt, or a pipe, for an address or an entitlement.

The address gives access to the license, so treat it like a password. What you
type in a command stays in your shell history and is briefly visible in the
process list: a file or `-` avoids both. No command prints the address or the
entitlement.

The catalog is one you registered, or the one you give with `--catalog`; it is
never taken from the license. The first time you meet a publisher, and when its
keys change, the command shows the address of its catalog and the fingerprint of
its keys. Compare the fingerprint with the one the publisher gives, then type
`yes`. Without a terminal, pass the exact fingerprint with
`--trust-publisher sha256:…`. Trusting a publisher also adds its catalog to the
ones agentproto reads from now on, for listings and updates. The command refuses to confirm a publisher from an
agent session.

Later updates (`resync`, `update`) use the recorded license. When it does not
cover a new version, they install the latest version it covers when that is newer
than the installed one, and say which version was listed. Otherwise the installed
one stays and keeps working, and `update --all` skips it. Either way the command
says where to renew and which license to name. A new installation also gets the
latest version the license covers. A version its publisher marks as a repair is
installed even after the end of the updates.

### `license add <appId> [<source>] [--catalog <url>] [--trust-publisher <fingerprint>]`

Record a license without installing. The source is the same as for `--license`
above, `-` by default. The license is kept in `~/.agentproto/entitlements/`,
readable by you only; `uninstall` keeps it. A license for another edition than
the installed one is refused, and the recorded one stays: to change edition, use
`install <appId> --license` with the package of the edition you bought. Run it on the machine the daemon
runs on, as the same user.

### `resync <appId>`

Ask the daemon to re-check a git / `.agentapp` install against its source
(`git ls-remote` vs the pinned sha; re-download vs the pinned `sha256`).
Prints `{ "changed": false }`, or reinstalls and prints
`{ "changed": true, "from": …, "to": … }`. An app installed from a local
directory is re-installed from that same directory (data directory kept) and
prints `{ "appId": …, "changed": …, "dir": … }`; an APP.md that now declares
another id is refused. The daemon does the same at startup for a local
install whose APP.md changed, unless that APP.md declares `ui.build`.

### `list`

Print every registered app with its version, install source (`local`, `git`, or
`bundle`, plus the catalog URL it came from), and any available update. The
update check is best-effort: it asks the daemon's `app_updates` when the daemon
is reachable and falls through to listing without update info when it is not.
Each app is followed by its `dir` and `data dir` (entries written before the
data-dir field existed resolve through the data plan's default, like the
daemon). With nothing installed it prints `No apps installed. Browse:
agentproto app store  (or: agentproto app catalog)`.

### `data init-root <path>`

The operator command that marks a data root: it writes
`.agentproto-data-root.json` (a fresh random root id) at `<path>`, creating
the directory when missing. Absolute or `~`-relative; no daemon needed,
a pure local file operation.

Idempotent: a root that already carries a marker keeps it (never
overwritten) and reports it. This is the ONLY writer of the root marker:
the daemon never creates one by itself, so a data root without one is not
a data root yet, and an app whose data resolves on an unmarked (or
foreign-marked) root is refused with `APP_DATA_UNAVAILABLE` until this
command has marked the root (or any parent of it: a shared folder or a
whole volume works too).

Point the daemon at the root with `apps.dataRoot` (or
`apps.stateRoot` for the state root, `apps.dataDirs.<appId>` for one app)
in the config, then restart it:

```bash
agentproto app data init-root /Volumes/app-data
```

### `catalog [--refresh] [--json]`

List the daemon's `app_catalog`, grouped into `Installed`, `Available`, and
`Builtin`: app id, version, tier, installed or not, update available, and which
catalog source it came from, followed by any source warnings (unreachable
source, stale cache). Builtin panels print `builtin` instead of an install
state. `--refresh` bypasses the daemon's 5-minute cache of remote sources.
Needs the daemon.

### `setup <appId> [options]`

Run an installed app's AIP-53 `setup[]` steps through the running daemon
(`app_setup_run`). It never prompts; answers are flags. Handled step kinds are
`prompt` (not a secret), `choice`, `external`, `check` and `auth-profile`; any
other kind fails with `setup_unsupported_step` while the other steps still run.
A `check` is evaluated on every pass and is never recorded as done. Needs the
daemon. Exit codes: `0` when the app is `ready`, `1` when setup is still
`required` or the call failed, `2` for a usage error.

| Flag | Default | Description |
|------|---------|-------------|
| `--only <id>` (repeatable) | none | Run only the named step ids, in declared order. |
| `--force` | `false` | Re-run steps already recorded; ignores `skip_if` and probes. |
| `--dry-run` | `false` | Report what would run; record nothing. |
| `--yes` | `false` | Apply every default; never grants command consent. |
| `--answer <id>=<v>` (repeatable) | none | Answer a prompt or choice step. The value is sent as text; a boolean prompt reads `true`/`false`, and `true` confirms an external step. |
| `--decline <id>` (repeatable) | none | Decline an optional step. |
| `--allow-setup-cmd` | `false` | Consent to app-supplied commands (`check.cmd`, `skip_if.cmd`). |

### `secret set|rm|list <appId> [<NAME>]`

Stores the keys an installed app needs, on macOS, Windows and Linux. Only the
names the app declares under `requires.secrets` in its `APP.md` are accepted.
No daemon needed.

```bash
agentproto app secret list @acme/example-app
agentproto app secret set  @acme/example-app API_KEY
agentproto app secret set  @acme/example-app KEY_FILE --from-file ./key.json
agentproto app secret rm   @acme/example-app API_KEY
```

- `set` asks for the value with a hidden prompt, or reads it from a pipe or from
  `--from-file`. You never type the value in the command itself, and it is
  never printed. A file of several lines is kept as it is; after a single line, the
  final line break is dropped. The limit is 16 KiB of UTF-8 text.
- On macOS, a value of more than about 4,000 characters is passed for a moment as
  an argument of the system's `security` tool, so other programs on the computer
  could see it in the process list. A shorter one is not.
- A value already stored is kept unless you pass `--replace`.
- `list` shows `stored` or `not stored`, never the value. It looks at the key
  store only, not at the daemon's environment.
- An app tool uses the new value at its next call, an app service when it next
  starts.

Run it as the user the daemon runs as. Remove an app's secrets before you
uninstall it: afterwards the command no longer knows which names it declared.
Where values are kept: [App tool secrets](../concepts/credentials.md#app-tool-secrets-requiressecrets).

### `uninstall <appId> [--json]`

Remove an installed app's record from the daemon (`app_uninstall`). Its data
dir is kept.

### `update [<appId>|--all] [--dry-run] [--json]`

Without an app id, list the available updates (`app_updates`). With an app id
(or `--all`), apply them (`app_resync`, which installs the current catalog
entry with its digest verified). `--dry-run` only lists.

### `store [--print]`

Open the daemon's App Store panel (`<daemon url>/store`) in the default
browser; `--print` only prints the URL. See the
[App Store guide](../guides/app-store.md).

### `serve [appDir] [--port <n>] [--allow-origin <origin>] [--app <appId>] [--json]`

Serve an agentproto app's UI as a standalone webapp with a working
`window.McpApp` bridge wired to the daemon's `/mcp` endpoint. The same
HTML dashboard that renders inside an MCP-Apps panel now runs in a plain
browser tab with full MCP connectivity.

The UI root is resolved from APP.md frontmatter: when `ui.path` is
declared (e.g. `ui.path: ui/index.html`), the directory containing that
file is used as the UI root; when `ui` is absent, the legacy
`.agentproto/ui/` directory is used. When `ui.build` is declared, the
bundle is built first if missing or stale (same as `install`, above); a
missing resolved UI root with no `ui.build` (or a failing build) is a
hard exit-2 error naming the path/command, not a silent 404.

Options:

| Option | Meaning |
|---|---|
| `--port <n>` | Port to listen on (then `PORT`, then the declared `ui.port`, else a free port). A taken explicit port is an error. |
| `--host <addr>` | Address to bind (default `127.0.0.1`). Beyond loopback, tool calls and uploads need the access token (below). |
| `--allow-origin <origin>` | Accept bridge calls from this web origin (`https://host[:port]`, repeatable, never `*`), and its host as `Host` on a loopback bind. Without it only the server's own pages are answered (below). |
| `--app <appId>` | Serve an installed app by id instead of `appDir`. |
| `--access-token-file <path>`, `--insecure-no-auth` | The access token beyond loopback (below). |
| `--json` | Print the listening address as one JSON line. |

#### `ui.build` — don't commit the generated bundle

```yaml
ui:
  path: .agentproto/ui/index.html
  build:
    command: pnpm run build
    cwd: ui
    sources:
      - ui/src/**
      - ui/index.html
      - ui/vite.config.ts
```

`command` is a shell command line run with cwd `cwd` (default: the app
dir); `sources` (default `["src/**"]`, relative to `cwd`) is compared by
mtime against `ui.path` to decide staleness. `app_install`, this command,
the daemon's `GET /apps/:appId/ui`, and the MCP panel all resolve it
through the same `ensureAppUiBuilt` (`@agentproto/runtime/app-ui-build`),
single-flight per bundle path so concurrent first requests build once.
Output is captured to `~/.agentproto/logs/app-ui-build/<app>-<hash>.log` (outside the app dir); a failing build
surfaces that log's tail in the error instead of a bare 404. The build goes
through the [command guard](host.md#command-guard-heavy-local-commands) when its
shims are installed, and is stopped with everything it started after 180 s. A
build refused as busy (exit 75) is not a failure: the previous bundle keeps being
served and the next request tries again; with no previous bundle, the error says
the machine is busy. This is
distinct from [`agentproto app build`](#build-appdir---json), which only
knows the `<appDir>/ui/` Vite-project convention and must be run by hand —
`ui.build` is declarative (any command, any layout) and runs automatically.

| Flag | Default | Description |
|------|---------|-------------|
| `appDir` | current directory | Directory holding `.agentproto/APP.md`. Ignored in remote mode (see below). |
| `--app <appId>` | unset | Serve an installed app by its registered id (from `~/.agentproto/apps.json`, written by [`install`](#install-appdir---data-dir-path)) instead of a directory path. Mutually exclusive with `appDir`. |
| `--port <n>` | `PORT` env, then `ui.port` in `APP.md`, else OS-assigned | Port to bind. Resolution order: explicit `--port` > `PORT` env var > `APP.md` `ui.port` > OS-assigned. A declared `ui.port` that is already taken falls back to auto-assign; an explicit `--port` that is taken is a hard error. Not read in remote mode (no `APP.md`) — there `--port` or `PORT` env or auto-assign applies. |
| `--remote-mcp-url <url>` | unset | Streamable-HTTP MCP endpoint of a remote server (e.g. `https://api.example.com/mcp`). Setting this enables **remote mode** (see below). Env: `AGENTPROTO_REMOTE_MCP_URL`. |
| `--remote-mcp-auth <token>` | unset | Bearer token sent as the `Authorization` header on every MCP request to the remote server. Env: `AGENTPROTO_REMOTE_MCP_AUTH`. |
| `--remote-app-id <appId>` | unset | The MCP-Apps app id to render in remote mode, or a full `ui://…` resource URI. A bare id is fetched as `ui://<appId>`. Env: `AGENTPROTO_REMOTE_APP_ID`. |
| `--json` | `false` | Print `{ url, appDir, daemonMcpUrl }` (or, in remote mode, `{ url, mode: "remote", appId, resourceUri, daemonMcpUrl }`) on stdout instead of a human summary. |

Start the daemon first (`agentproto serve`); the bridge proxies tool calls to
`http://127.0.0.1:<daemon.port>/mcp`.

`app serve` also exposes a same-origin file-upload endpoint for app UIs:
`POST /__agentproto/upload?filename=<name>` with the raw file bytes as the
body. Files land in `<appDir>/inbox/` with a sanitized, collision-avoided
name, and the endpoint returns `{ path, bytes }`. Uploads are capped at 200 MB.

**The bridge answers its own pages only.** A browser sends any web page's
request to a local address, so `/__agentproto/*` (tool calls, uploads) checks
who is asking, and answers 403 before it reads the body (no tool is called,
nothing lands in `inbox/`) unless the request comes from:

- no `Origin` at all (a script, `curl`), unless the browser marks it
  `Sec-Fetch-Site: cross-site`;
- the address being served (an `Origin` with the same host and port as the
  `Host` header);
- a loopback page, such as a dev server on another local port;
- an origin named with `--allow-origin <origin>` (repeatable,
  `https://host[:port]`, never `*`), or the origin of `AGENTPROTO_PUBLIC_URL`.

Any other `Origin`, `null` included (a page opened from `file://` sends it),
is refused, and CORS headers are sent only to an accepted origin. While the
server listens on loopback, a `Host` that is not a loopback name is refused
too, unless it is the host of an `--allow-origin`: put a tunnel or a reverse
proxy in front with `--allow-origin https://its-host`. `app dev` applies the
same rules to its bridge (see below).

**Beyond loopback, tool calls need a token.** With `--host` set to anything
other than `127.0.0.1`, `::1` or `localhost`, the static page and its assets
still load without a credential, but every `/__agentproto/*` route (tool calls,
uploads) answers 401 unless the request carries the access token, either as
`Authorization: Bearer <token>` or as the cookie that a first visit to
`/?t=<token>` sets (HttpOnly, SameSite=Strict, Secure behind an https proxy; the
token is then dropped from the address bar). The token is read from
`--access-token-file <path>`, else from `AGENTPROTO_APP_SERVE_TOKEN`, else a
fresh one is generated into `~/.agentproto/app-serve/` (mode 0600, outside the
app folder) and reused on the next start. `app serve` never serves dotfiles or
dot-directories from the UI root (only `.well-known`). It is never printed and never taken as a flag
value. `--insecure-no-auth` turns the gate off, for a setup that already
authenticates in front of the server.

**Remote mode** (`--remote-mcp-url` set): instead of serving a local app dir
and proxying tool calls to the local daemon, `app serve` connects its MCP
client to a REMOTE MCP server and renders one of ITS MCP-Apps `ui://`
resources as a browser tab. There is no local app directory in this mode —
the HTML is fetched over MCP (`readResource`) and no `ui.tools` allowlist
applies: every tool the remote server exposes is forwarded, with the
loopback-only bind as the safety gate.

### `pack <appDir> [--out <path.agentapp>] [--release] [--deny-file <rules.json>] [--json]`

Reads `<appDir>/.agentproto/APP.md`, walks the entire app dir, computes an
aggregate SHA-256 over every file, writes a `manifest.json` at the bundle
root, and emits a gzipped tar archive containing `manifest.json` plus the
app folder's *contents* (not a wrapping folder). Extraction therefore yields
`manifest.json`, `.agentproto/`, and the loose files at top level.

| Flag | Default | Description |
|------|---------|-------------|
| `--out <path>` | `<safeId>-<version>.agentapp` in cwd | The output `.agentapp` path. When omitted, derives a filesystem-safe filename from the app `id` and `version` (e.g. `@agentproto/job-application-kit` v`0.1.0` → `agentproto-job-application-kit-0.1.0.agentapp`). With `--entry`, a directory means "into this dir", and a path ending in `.agentapp` is used as the bundle path itself. |
| `--release` | `false` | Build the publishable bundle (see below). |
| `--deny-file <rules.json>` | `AGENTPROTO_PACK_DENY_FILE` | Operator refusal rules kept outside the app: `{"paths": [globs], "content": [regex sources]}`. Applies in every mode (see below). |
| `--entry` | `false` | Requires `--release`. Also write a validated catalog entry next to the bundle (see below). |
| `--asset-url <url>` | GitHub Releases URL | With `--entry`: the published bundle URL recorded in the entry's `source.url`. |
| `--publisher <name>` | none | With `--entry`: the entry's `publisher` field (APP.md `store.publisher` wins). |
| `--media-base-url <url>` | `https://raw.githubusercontent.com/agentproto/apps/main/media/<appId>/<version>` | With `--entry`: base URL of the store listing's local media (APP.md `store:` icon/screenshots), copied to `media/<appId>/<version>/` next to the entry. See [Store listing](../guides/distribute-an-app.md#store-listing-the-page-at-agentprotoshappsslug). |
| `--json` | `false` | Print the generated `manifest.json` on stdout instead of a human summary (with `--entry`: the bundle path, entry file path, and the entry itself). |

The optional APP.md `store:` block supports `tagline`, `categories`,
`publisher`, `publisherUrl`, `homepage`, `repository`, `icon`, a `listing`
markdown file, and `screenshots` with alt text. `publisherUrl`, `homepage`,
and `repository` must use HTTPS.

Fails with exit code `2` if `<appDir>` has no `.agentproto/APP.md`.

**What ships.** Every file except `node_modules/` and `.git/`, filtered by the
optional APP.md `package` block:

```yaml
package:
  include: [".agentproto/**"]   # when set, only matching files ship
  exclude: ["notes/**"]         # matching files are dropped
  stripBuild: true              # drop ui.build from the packed APP.md
```

Globs are `/`-separated paths relative to the app dir: `**` spans
directories, `*` stays inside one segment (no braces, no negation).
`.agentproto/APP.md`, the `ui.path` entry and the files in its sibling
`assets/` directory always ship.

**`--release`** is the mode for a bundle you publish:

1. Runs `ui.build` first when the UI bundle is missing or stale (same check
   as `app build` / the daemon). Fails when the machine is too busy to build
   (exit 75): a stale bundle is never packed.
2. Adds the default excludes to `package.exclude` (a declared `exclude`
   adds to these, it never removes them):
   - dev trees: `ui/**`, `docs/**`, `data/**`, `scripts/**`, and at the app
     root only `dev/**`, `test/**`, `tests/**` (so an agent named `dev` or
     `test` under `.agentproto/agents/` still ships);
   - tests anywhere: `**/__tests__/**`, `**/*.test.*`, `**/*.spec.*`;
   - repo docs at the root: `README.md`, `CHANGELOG.md`, `CONTRIBUTING.md`
     (`LICENSE` and `NOTICE` ship);
   - tooling: `.github/**`, `.vscode/**`, `.idea/**`, `.gitignore`,
     `.editorconfig`, `tsconfig*.json`, `vitest.config.*`, `jest.config.*`,
     `eslint.config.*`, `.eslintrc*`, `.prettierrc*`;
   - artifacts: `**/*.log`, `**/*.map`, `**/.DS_Store`, `**/.env`,
     `**/.env.*`.
3. Fails (`missing-ui`, exit `1`) if the declared `ui.path` is not in the
   bundle after the build.
4. Removes `ui.build` from the packed APP.md (unless `package.stripBuild:
   false`), so an install never runs a build command. The SHA-256 covers
   the rewritten APP.md, so always publish the digest of the release pack.
5. Refuses files named like internal working notes — `*BRIEF*.md`,
   `HANDOFF*.md`, `*-HANDOFF.md`, `WORKLOG*`, `SCRATCH*`, `CLAUDE.md`,
   `.claude/**` — matched case-insensitively on the relative path of every
   selected file, including a file `package.include` re-adds. Outside
   `--release` these names pack normally.

**Refusal rules (`--deny-file`).** A JSON file of operator rules, kept
outside the app so it never ships with it:

```json
{ "paths": ["reports/**"], "content": ["acme-private"] }
```

`paths` are globs over the bundle-relative path (same syntax as
`package.exclude`, exact case); `content` are regular expression sources
matched case-insensitively against the **name and text** of every text file
that would ship. Rules apply in **every** mode, not only `--release`. With
`--entry` the catalog metadata (entry JSON) is checked against the content
patterns too. Binary files are skipped; a text file over 8 MiB cannot be
scanned and is refused when content rules are set (fail closed). The error
lists every offending file and the rule that refused it — never the matched
text. An unreadable or malformed rules file exits `2`; a refusal exits `1`
(`forbidden-content`).

**`--entry`** writes the publishing pipeline's other half, a catalog entry
for the bundle just packed:

- Written next to the bundle as `<slug>-<version>.entry.json`, where
  `<slug>` is the last segment of the appId without its scope
  (`@agentik/session-chat` -> `session-chat`).
- A validated `AppCatalogEntry` with `tier: "bundle"` and
  `license: {kind: "free"}`: `appId`/`name`/`description` come from APP.md,
  as do the optional `category`, `icon`, and `placement`; APP.md must
  declare a `version` or packing fails. `source` carries the bundle's
  manifest `sha256` (exactly what `unpack` / `app_install {sha256}`
  verify), the bundle's byte `size`, `version`, and the `url`:
  `--asset-url` if given, else the GitHub Releases asset URL of the public
  `agentproto/apps` repo, tag `<slug>@<version>` (`@` encoded `%40`),
  asset `<slug>-<version>.agentapp`.
- Feed the entries to `agentproto catalog build` to produce the published
  `apps.json`; see
  [distribute-an-app](../guides/distribute-an-app.md#5-publish-a-remote-catalog).

### `unpack <file.agentapp> [--dir <outDir>] [--json]`

Extracts the bundle to a temp dir, reads and validates `manifest.json`
(required, `format: agentapp/v1`), recomputes the aggregate SHA-256 over the
listed files and compares it to the manifest — a mismatch means the bundle
is corrupted and the command fails (exit `1`) without restoring. On success
it copies the app contents (excluding `manifest.json`, which is a bundle
artifact, not part of the app) into the destination.

| Flag | Default | Description |
|------|---------|-------------|
| `--dir <dir>` | `<safeId>-<version>` in cwd | Dest folder to restore into. When omitted, derives `<safeId>-<version>` from the manifest. |
| `--json` | `false` | Print a machine-readable verification summary on stdout. |

### `serve [appDir] [--port <n>] [--json]`

Serves an agentproto app's UI as a standalone webapp with a working
`window.McpApp` bridge, so the same UI that renders inside an MCP-Apps panel
runs in a plain browser tab with full MCP connectivity. The UI root is resolved
from APP.md frontmatter `ui.path` (directory containing the entry file), falling
back to the legacy `.agentproto/ui/`. Port resolution:
`--port` > `PORT` env var > the app's declared `ui.port` (APP.md frontmatter) > an
OS-assigned free port. Requires the daemon (`agentproto serve`) to be
running — the bridge forwards tool calls to its `/mcp` endpoint.

### `build <appDir> [--json]`

Builds `<appDir>/ui/` (the optional Vite UI **source** project — see
[Optional `ui/` source project](#optional-ui-source-project)) into
`<appDir>/.agentproto/ui/`, the static output `serve`/`pack`/the MCP-Apps
panel consume.

- No `ui/package.json`, or one with no `scripts.build` → **no-op success**
  (exit `0`): the app is a hand-written static UI with nothing to compile.
  Human output: `no ui build step — static UI passthrough`. `--json`:
  `{"built":false,"reason":"no-ui-project"}` (missing `ui/package.json`) or
  `{"built":false,"reason":"no-build-script"}` (present but no
  `scripts.build`).
- Otherwise runs `<pm> run build` with cwd `<appDir>/ui`, stdio inherited.
  The package manager is detected from a lockfile — `pnpm-lock.yaml` →
  pnpm, `package-lock.json` → npm, `yarn.lock` → yarn — checked in
  `<appDir>` first, then `<appDir>/ui`, defaulting to pnpm.
- A non-zero build exit is a hard failure (exit `1`). After a successful
  build, `agentproto app build` verifies `<appDir>/.agentproto/ui/index.html`
  exists; if the ui project's `vite.config.ts` doesn't emit there
  (`outDir: "../.agentproto/ui"`), that's also exit `1`, with a hint.
- `--json` success: `{"built":true,"uiDir":"<abs .agentproto/ui path>"}`.

Fails with exit code `2` if `<appDir>` has no `.agentproto/APP.md`.

### `dev <appDir> [--port <n>] [--json] [-- <viteArgs...>]`

Runs `<appDir>/ui/`'s own dev server (`<pm> run dev`, same package-manager
detection as `build`) with a live `window.McpApp` bridge — the `app serve`
experience but with Vite's HMR instead of a static build. Requires
`<appDir>/ui/package.json` to declare a `scripts.dev`; a hand-written static
UI has nothing to hot-reload — use `agentproto app serve` instead (exit `2`
otherwise).

Two servers run: the ui project's own dev server (whatever port it picks)
and a bridge-only HTTP server this command owns — `POST
/__agentproto/tool-call` plus `OPTIONS`/CORS, since the browser talks to the
Vite dev origin, a different port than the bridge. `--port` sets the
bridge server's port (default: OS-assigned). The dev server child is spawned
with `AGENTPROTO_BRIDGE_URL=http://127.0.0.1:<bridgePort>` in its
environment, so a scaffolded `vite.config.ts` can proxy `/__agentproto` to
it. Extra args after `--` are forwarded to `<pm> run dev`.

The bridge listens on `127.0.0.1` only and answers the same pages as `app
serve`: the Vite page is a loopback origin and needs no option, any other
`Origin` (`null` included) gets 403 before the body is read, and CORS headers
go to an accepted origin only. When Vite is opened through a network name
(`-- --host 0.0.0.0` and the machine's address), declare that origin with
`--allow-origin https://host:port` (repeatable, never `*`); it is then
accepted as the `Origin` and as the `Host` of a proxied call.

When APP.md declares `ui.port` (the same frontmatter `serve` reads) and no
`-- <viteArgs>` were passed at all, `dev` appends `--port <declared>` to the
`<pm> run dev` invocation itself, so the ui dev server's own URL is stable
and matches the app's declared surface — this is unrelated to the `--port`
flag above, which only controls the bridge server. Passing any explicit
`viteArgs` disables the hint entirely: you're steering the dev server
directly, so nothing gets merged on top of your flags.

Ctrl-C or the dev server child exiting tears both servers down; `app dev`
exits with the child's exit code. `--json` prints
`{"bridgeUrl":"...","appDir":"..."}` on one line before handing the
terminal to the dev server.

### `init <template> [dir]`

Scaffold `[dir]` (default: the current directory) from `<template>` — the
same `scaffoldApp` operation `pnpm create agentproto-app <dir>` drives, so
no second package install is needed. Refuses a non-empty target directory
(exit `2`, reason `target-not-empty`); an unknown template is also exit `2`.

Templates:

| Template | Shape |
|----------|-------|
| `react-ts` | Vite + TanStack Router/Query `ui/` source project + `.agentproto/` shell (the `create-agentproto-app` default) |
| `vanilla` | minimal `.agentproto/` shell + static UI |
| `book` | the book-app trame (category `book`, library stub, install skill) |
| `trame` | the minimal AIP app trame — see below |

The `trame` template emits everything `validate` (below) knows how to
check, mirroring the book-factory app layout:

```text
<dir>/.agentproto/APP.md                       (id from the dir slug, one agent, one workflow,
                                               ui.tools incl. app_state_get/app_state_list,
                                               verify.command: "node scripts/verify.mjs")
<dir>/.agentproto/agents/<slug>-agent/AGENT.md
<dir>/.agentproto/workflows/<slug>-flow/WORKFLOW.md
<dir>/.agentproto/workflows/<slug>-flow/prompts/run.md
<dir>/.agentproto/ui/index.html                (single file, window.McpApp-aware stage board)
<dir>/gates/example.mjs                        (exit 0 + one-line JSON report)
<dir>/scripts/verify.mjs                       (runs the gates, prints {ok, findings})
<dir>/data/DATA.md                             (the data-plane key dictionary)
<dir>/tests/gate.test.mjs                      (node --test suite)
```

The workflow ships ONE `kind: agent` step (harness-pinned: `model`,
`effort`, `role`, `promptFile` — the file wins over the inline prompt)
followed by ONE `kind: gate` step running `node gates/example.mjs` from the
app root. A gate's `cwd` and `args[]` accept a LEADING `$…` run-time ref
(`$input|$item|$steps.<id>|$index`) with trailing text — e.g.
`cwd: $input.bookDir` or `args: ["$input.bookDir/knowledge"]`; a relative
resolved `cwd` (incl. `.`) resolves against the run's own cwd.

### `validate [dir] [--json]`

Check `[dir]` (default: the current directory) against the app loader.
Exit `0` iff ALL of:

1. `loadAppHandle` (`@agentproto/app`) succeeds — `APP.md` parses, every
   `AGENT.md` loads, and the `defineApp` attachment invariant holds.
2. Every declared workflow loads via `@agentproto/workflow-loader` —
   harness blocks, `promptFile` resolution, and `kind: gate` steps are
   validated there.
3. Every `ui.tools` entry is a tool the daemon registers or any `app_*`
   tool. The daemon list is `DAEMON_TOOL_NAMES`
   (`@agentproto/runtime/daemon-tool-names`), generated from a real
   gateway's `tools/list` with every optional surface wired (workflows,
   pairing/devices, llm-endpoint, ...) and kept exact by a runtime test, so
   it follows the daemon of the same release. A tool added in a newer daemon
   needs a CLI from that release.
4. When APP.md declares `data.dir`, `<dir>/<data.dir>/DATA.md` exists (the
   data plane must ship its key dictionary — see `data/DATA.md`).
5. When APP.md declares `verify.command`, it is run — argv-split on
   whitespace, NO shell, cwd = the app dir, 10-minute cap. Its stdout is
   printed verbatim and its exit code propagated: with no other findings,
   `validate` exits with the verify command's own exit code.

When APP.md declares a `data` block, `validate` also emits a `[warning]` if
the app's scripts build their own data folder and none reads
`AGENTPROTO_APP_DATA_DIR`. The daemon passes the resolved data dir in that
variable, so such scripts keep writing to the old place after relocation.
Warnings do not affect the exit code.

Findings print one per line as `[error]` or `[warning]` followed by
`<scope>: <message>` on stderr.
`--json` prints `{ ok, findings: [{scope, level, message}] }` on stdout;
exit `0` iff `ok`.

### `tunnel <dir> [--session <id>] [--hostname <fqdn>] [--name <name>] [--public] [--json]`

Create a public HTTPS tunnel to the app's UI through the running daemon,
printing the URL to share. The app manifest at `<dir>` is loaded first so a
missing `ui.port` is reported before any daemon round-trip; the tunnel itself
is created by the daemon's `app_tunnel` tool, which owns the provider
credentials and the tunnel registry. Requires the daemon to be up and the
app to declare `ui.port` in its APP.md (error otherwise).

A link handed to a person must survive a restart, so a **stable `--hostname`
is required**: without it the daemon's `app_tunnel` refuses rather than minting
a silent ephemeral `*.trycloudflare.com` URL (this verb exposes no
`cloudflare-quick` escape hatch — use `agentproto tunnel create` for an
ephemeral tunnel). The reference is [`app-links.md`](../../reference/app-links.md).

Private by default: the printed URL is a signed link with a TTL, not the
bare host.

| Flag | Default | Description |
|------|---------|-------------|
| `--session <id>` | unset | Also print the miniapp deep link `<url>/s/<sessionId>` for that session. |
| `--hostname <fqdn>` | *(required)* | Stable public hostname for the tunnel, served by `cloudflare-named` using the named-tunnel creds already registered with the daemon (`setup_tunnel_provider cloudflare-named`); no secret is passed on the CLI. |
| `--name <name>` | unset | Friendly tunnel name slug. |
| `--public` | `false` | Opt out of the access guard — the URL is no longer a signed, expiring link (only for content that is genuinely public). Mirrors the `app_tunnel` MCP tool's `public` argument. |
| `--json` | `false` | Print `{ tunnelId, url, provider, targetPort, [name], [hostname], [sessionLink], stable, [warning] }` instead of a human summary. |

## Optional `ui/` source project

An app's `.agentproto/ui/` is always the thing actually served — a plain
`index.html` + assets, hand-written or built. An app MAY additionally carry
a `ui/` **source** project (a Vite + TypeScript project) that *builds into*
`.agentproto/ui/`:

- `vite.config.ts` sets `outDir: "../.agentproto/ui"`, `emptyOutDir: true`,
  and `base: "./"` (relative asset paths, since the daemon / `app serve` /
  the MCP-Apps panel serve static files with no rewrite rules and may serve
  from a subpath).
- The router (if any) uses hash history (`createHashHistory`) for the same
  reason: one `index.html` + hash routes works from any subpath, and even
  `file://`, with no per-route HTML emission needed from the static host.
- No `ui/` directory, or a `ui/` without a `package.json` build script,
  means the app is a hand-written static UI — `app build` no-ops
  successfully and `app dev` isn't available (use `app serve`).

`create-agentproto-app` scaffolds this shape (Vite + TanStack Router +
TanStack Query + `@agentproto/sdk`) end to end.

## The `manifest.json`

```json
{
  "format": "agentapp/v1",
  "id": "@agentproto/job-application-kit",
  "name": "Job Application Kit",
  "version": "0.1.0",
  "description": "…",
  "agents": ["job-scout", "job-tailor"],
  "workflows": ["job-hunt"],
  "ui": ["index.html"],
  "files": [".agentproto/APP.md", "base-cv.json", "dossiers/…"],
  "fileCount": 29,
  "totalSize": 123456,
  "sha256": "abc123…",
  "createdAt": "2026-08-11T…",
  "agentprotoVersion": ">=0.1.0"
}
```

`files` are relative paths (sorted); `ui` is an array of bundled UI
filenames when the app declares one. `sha256` is an aggregate over the
concatenated bytes of every bundled file in `files` order (excluding
`manifest.json` itself), which is exactly what `unpack` recomputes to
verify integrity.

## Stage board

`app serve` and `app dev` both respond to
`GET /agentproto/stageboard.js` with a dependency-free vanilla ES module
(`content-type: text/javascript`, no-store caching — never stale in dev)
that renders the app's state ledger as a stage board. There is nothing to
build or bundle: import it from any served UI page and mount it on an
element.

```html
<div id="stages"></div>
<script type="module">
  import { mountStageBoard } from "/agentproto/stageboard.js";
  window.McpApp.connect().then((bridge) => {
    mountStageBoard(document.getElementById("stages"), {
      appId: "@you/your-app",          // the installed app id
      callTool: bridge.callTool,       // the window.McpApp bridge
      refreshMs: 15000,                // auto-refresh (optional)
      // onValidate: () => …,          // optional hook for a Validate button
      // onApprove: (approval) => …,   // optional custom approval handler
    });
  });
</script>
```

What it renders:

- One column per stage in first-seen order (the folded snapshot's key
  order), one row per item — or a single stage-level row for ledgers that
  never used items.
- Per status chips using the daemon's vocabulary (`pending`, `running`,
  `gated-failed`, `blocked`, `done`, `approved`).
- A collapsible per-row gate detail: last `gate-report` findings (from
  `payload.report.findings` when present, else the raw payload), attempt
  count, and the `appRunId` of the most recent run that touched the row.
- A visible "last updated" timestamp and a Refresh button; auto-refresh
  every `refreshMs` (default 15s).
- A Validate button when you pass `onValidate`; otherwise the app's
  `verify.command` is shown if `app_status` exposes one, and the button is
  hidden when neither exists.
- An Approvals block listing `app_status.awaitingApprovals[]` (when that
  field is present) with an Approve button per entry. Approving asks `who`
  via a prompt input and calls `workflow_escalation_resolve`; if that tool
  is not in the app's `ui.tools` allowlist, the board degrades gracefully
  (feature-detected from the 403). Pass `onApprove` to handle approvals
  yourself instead.

All styles are scoped under `.ap-stageboard` and driven by CSS variables —
theme it by overriding e.g. `--ap-stageboard-accent`, `--ap-stageboard-line`,
`--ap-stageboard-good`, `--ap-stageboard-bad`, `--ap-stageboard-warn` on an
ancestor element.

The pure fold behind the render (`toRows(snapshot, events)`) is exported
from the module too, so tests and other renderers can reuse it without a
DOM.

> Note: the `create-agentproto-app` trame template does not yet ship this
> snippet — until it does, copy the `<script type="module">` block above
> into your app's UI by hand.

## Examples

```bash
# Register an app, keeping its generated output on a big external volume
agentproto app install ./tripsmith --data-dir /Volumes/big/tripsmith-data

# Pack a real app into the current directory
agentproto app pack ./job-application-kit

# Pack with an explicit output path and JSON manifest
agentproto app pack ./job-application-kit --out kit.agentapp --json

# Unpack into a chosen folder (verifies SHA first)
agentproto app unpack kit.agentapp --dir ./my-app

# An unpacked folder is itself packable again (round-trip stable)
agentproto app pack ./my-app

# Scaffold the minimal app trame, then prove it is sound
agentproto app init trame ./my-app
agentproto app validate ./my-app --json

# Build a ui/ source project into .agentproto/ui/ (no-ops for a static UI)
agentproto app build ./my-app

# Run the ui/ dev server with a live MCP bridge (daemon must be running)
agentproto app dev ./my-app

# Forward extra args to the underlying dev server
agentproto app dev ./my-app -- --host 0.0.0.0
```
