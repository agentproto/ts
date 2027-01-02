# `agentproto mcp`

```text
agentproto mcp add <name> [--env KEY[=value]]... -- <command> <args...>
agentproto mcp add <name> --url <http(s)://…> [--header "Name: value"]... [--sse]
agentproto mcp add <name> --url <http(s)://…> --read-only [--yes|-y]
agentproto mcp search <words…> [--json] [--limit <1-10>]
agentproto mcp list
agentproto mcp remove <name|id> [--force]
agentproto mcp migrate-secrets [--apply]
agentproto mcp mount-default <adapter> <importId...>
agentproto mcp login <alias|importId> [--url <url>] [--scope "a b"] [--no-open]
                     [--timeout <duration>] [--manual|--paste]
                     [--client-metadata-url <https://…>] [--client-id <id>]
agentproto mcp logout <alias|importId>
```

Add and maintain **imported MCPs** — the MCP server pointers recorded in
`~/.agentproto/imported-mcps.json` (see [`settings.md`](./settings.md), which
carries them between machines). `add`, `list`, `remove`, `migrate-secrets` and `mount-default` work
on local files and need no running daemon; `login`/`logout` manage the
OAuth credential for a remote import; `search` looks a server up in the open
library before you add one.

When `AGENTPROTO_HOME` is set, the import registry is stored there.
Shrinking the registry leaves a timestamped sibling backup with mode `0600`.
Backups are kept until you delete them and may contain credentials that were
present in the original registry.

Removing an import mounted in an active session returns `import_in_use`.
To confirm removal, pass `confirmInUse: true` to `mcp_imported_remove` or
`?confirmInUse=true` to the HTTP DELETE endpoint.

Not to be confused with [`mcp-bridge`](./mcp-bridge.md) / [`mcp-app`](./mcp-app.md),
which are stdio MCP servers, or [`install-mcp`](./install-mcp.md), which registers
the daemon's own MCP server with coding CLIs.

`agentproto mcp`, `agentproto mcp --help`, `-h` and `help` print the usage text
and exit `0`. An unknown subcommand prints the usage to stderr and exits `2`.

## `add`

```bash
agentproto mcp add everything -- npx -y @modelcontextprotocol/server-everything@2.5.1
DEMO_API_KEY=… agentproto mcp add demo --env DEMO_API_KEY -- npx -y some-server@1.2.3
agentproto mcp add remote --url https://mcp.example.com/mcp --header "Authorization: Bearer ${TOKEN}"
```

`add` needs an interactive terminal. Without one it is refused before the server
is started or contacted, nothing is saved, and the message gives the command to
run by hand. `--yes` does not change this. The check also refuses a process
started by the daemon, even on a terminal, because that is not a person.
`add-local`, `login --url` when it would create an import, `login --allow-tool`,
`mount-default`, and `settings import` of a bundle that adds an MCP server or sets
what sessions run or mount or who approves follow the same rule. The plan of a
`settings import` names each address, program and key it adds.

Imports a server without a `.mcp.json` or a registered workspace. It prints the
exact command and package version (with a warning when an `npx` / `bunx` / `dlx`
package is not pinned to an exact version), starts the server, lists its tools,
and only then saves the import. If the server does not start, nothing is saved.

With `--read-only`, `add` allows only the tools the server declares read-only
when imported.

- `add` asks for confirmation before saving. `--yes` (or `-y`) skips the
  question but never replaces the person.
- The read-only allow-list is only the server's own declaration at the moment of
  the add, so it is not a guarantee of what that server will do later.

Secrets:

- every `--env` and `--header` value is stored in the OS keychain, and the output
  names the entry; `--env KEY` reads the value from your environment, which keeps
  it out of the shell history;
- a value that looks like a secret in the server arguments or in the URL is
  refused, since both are stored in clear. This is a pattern check, not a
  guarantee.

The daemon starts the server with its own environment, so pass every variable the
server needs with `--env`. `add` itself runs the server once, on this machine,
with your shell's environment.

## `search`

```bash
agentproto mcp search calendar
agentproto mcp search postgres --limit 10 --json
```

Looks for a server in the open MCP registry and shows only the ones that
answer. Your words go to the registry and to nothing else; the results are
contacted from this machine, without an account, a registration or a token, to
see whether they respond. Nothing is added — `add --url … --read-only` does
that.

```text
Found for 'calendar' (listed by the open registry, which is not checked; these servers were contacted to see if they answer):
1. Calendar
   https://calendar.example.com/mcp
   published by example.com · no account needed
   add: agentproto mcp add <name> --url 'https://calendar.example.com/mcp' --read-only
```

Each hit says who published it (`published by …`, or `listed by …, not
confirmed`) and whether it can be added as it stands: `no account needed`
(with the exact `add` command, its URL shell-quoted, `--sse` when the listing is
an SSE endpoint), `needs an account (sign-in available)`, `needs an account (an
app must be created with its publisher first)`, `key to provide (cannot be
added yet)` or `unreachable`. The registry is not checked: a hit is a listing,
not a recommendation.

| Flag | Default | Description |
|------|---------|-------------|
| `--limit <n>` | `5` | How many hits to test and show, from 1 to 10. |
| `--json` | off | Print `{query, hits, failures, hidden}` instead of the text. |

| Exit | Meaning |
|------|---------|
| `0` | At least one source answered, whether or not it found anything. |
| `1` | Every source failed. |
| `2` | Bad arguments (fewer than three characters, unknown option, `--limit` out of range). |

## What the daemon starts

A stdio server is a command the daemon runs on this machine. It starts one only
when it has it on record, in `mcp-launch-approvals.json` in the agentproto home:

- the first time, the stdio imports in place (as stored, not as their source
  reads that day) and the servers from your Claude Code (`claude-code`) and
  Codex (`codex`) harness configs under `$HOME` (the only sources counted for
  launch approval; workspace/project files and other discovered sources are
  excluded, and their files are not read for this) are recorded without asking,
  and their names are logged for you to review. A server whose environment
  changes what runs (see below) is left out, and logged with the variable's
  name: import it yourself once. This holds at every first start, so at every
  start of a daemon that keeps no state;
- an import through the daemon (`mcp_import`, `POST /mcps/imports`) made with
  your own tools, outside a workflow step and not from an app's page, is
  recorded;
- anything else, including an import from a paired device, from a workflow step
  or from an app's page, a server added with `agentproto mcp add` or one whose
  command, args, cwd or env changed, asks the owner once, on an approval card (some starts are
  only the owner's to ask: see below).

On Telegram the card is only a link to the approval page, never an Approve
button. The link needs `approvals.uiBaseUrl`: without it the Telegram notice has
no button, says the request cannot be decided from Telegram and names that
setting, and the owner answers on another channel, such as the approval card of
an MCP client that shows one. The card shows the whole start: the server, the
command and its args, the cwd and the
environment as `NAME=value`. The value of a variable named like a secret, or looking
like one, shows as `(hidden)`, and the card says so. A line longer than 480 characters, or more
than 1500 in all, is refused: import that server from your own terminal.

Nobody, you included, is offered a card that would hide the value of a variable
whose environment changes what runs (`PATH`, `LD_*`, `DYLD_*`, `NODE_OPTIONS`,
`npm_config_*`, `PIP_*`, `UV_*`, `PYTHONPATH`, `JAVA_TOOL_OPTIONS`, `GIT_SSH*`,
`HOME`, `XDG_CONFIG_HOME` and the others of `LOADER_ENV_NAMES`, in any case).
Only your own start is offered a card that shows such a variable, that hides a
secret-looking value under an ordinary name, or whose command line reads a
hidden value back (the card names that variable; the spellings it recognises are
a help, not a guarantee). Anyone else is refused. Your card shows a hidden
value by its name only, so read the name. Once on record, sessions may use the
server: one you recorded and a session starts is the intended case. The files
such a variable names are not bound, so a later change to them does not ask.

After you update, an existing server whose environment sets a variable that
changes what runs (`PATH` and `HOME` are the likely ones) is not taken on its
own: the daemon log names it, and sessions are refused until you import it again,
or start it yourself and say yes. The same holds for one added later with
`agentproto mcp add`: your own first start asks, a session's does not.

Known limit: a server written with `agentproto mcp add` whose environment is too
long for the card, or whose loader variable has a hidden value, cannot be
accepted today: shorten it.

`mcp_discovered_list` names the variables of each server and flags those that
change what runs (`loaderEnv`), and the answer of an import does the same: check
them before you import a server someone else wrote. The card is the only way to
say yes to a start: a rule that refuses it admits no exception.

The operator bridge (`agentproto mcp-bridge`, recognised by its command line)
is not taken from harness configs into that first record and cannot be imported
by a session.

A yes given on a card is also bound to the content of the command file and of
every file argument; a changed file asks again. It does not cover what those
files load in turn, nor a native runtime found by name on the `PATH` (such as
`node`), so that upgrading it asks nothing. If the record is deleted or cannot
be read, every start asks again. When the program's own file is not named on the
command line (`node <folder>`, `python -m …`, a bare command), the card says
that later changes of its files will not be asked again. A program of the same
operating-system user that is not confined can write the record itself.

An http or sse server the daemon opens that is the daemon itself, from an import
or from a config file, answers only your own tools and paired devices,
outside a workflow step and not from an app's page. A
session's own mount is not affected.

## `list` and `remove`

`list` shows each import's command or URL and the names of its variables and
headers, never their values. `remove` deletes the import and its keychain
entries; it refuses while a running session of the local daemon mounts it, unless
`--force` is given.

## `migrate-secrets`

Moves literal header and env values in `imported-mcps.json` behind OS-keychain
references (`secretRefs`), so the file no longer holds the secrets in clear.

| Flag | Default | Description |
|------|---------|-------------|
| `--apply` | off (dry run) | Actually store the values and rewrite the file. Without it nothing is written. |

Never automatic — you run it, per machine.

**Dry run** (default) lists what *would* move, by key name only — values are
never printed:

```text
Would move to keychain (dry run — nothing written; pass --apply):
  github: headers.Authorization
  my-server: env.API_KEY, env.OTHER_TOKEN
```

When nothing is literal: `No literal header/env values to move.`

**`--apply`** works per key: the keychain write happens first and is read back
to verify; only then is the value in the snapshot replaced by the
`<secretRef>` marker. The file is rewritten **once**, atomically, at the end.
A key that fails verification stays literal and is reported as a
`warning:` on stderr. Ends with `<n> value(s) moved.`

Any other argument exits `2` (`unexpected argument`).

| Exit | Meaning |
|------|---------|
| `0` | Dry run, nothing to move, or every value moved. |
| `1` | `--apply` finished with at least one warning (some key stayed literal). |
| `2` | Bad arguments / unknown subcommand. |

## `mount-default`

```text
agentproto mcp mount-default <adapter> <importId...>
```

Makes every **future** spawn of `<adapter>` mount the given imported MCPs
natively (a real `mcpServers` entry), instead of only being reachable through
the daemon gateway. It:

1. creates the bundle `harness-<adapter>` with the given ids as its
   `mcpImports`, or appends the new ids to it if it already exists;
2. lists that bundle in `defaults.adapters.<adapter>.bundles` in
   `~/.agentproto/config.json` (if not already listed).

| Argument | Description |
|----------|-------------|
| `<adapter>` | Adapter slug, lowercase kebab-case (`^[a-z0-9][a-z0-9-]*$`). |
| `<importId...>` | One or more ids from `imported-mcps.json`. Every id must already be imported; unknown ids are rejected with the list of valid ones. |

Opt-in per adapter — nothing is mounted natively by default. Repeat the
command to add more ids. If `harness-<adapter>` already exists as a wildcard
bundle (`mcpImports: "*"`), it is left unchanged.

```text
bundle harness-codex: created (+github, linear)
defaults.adapters.codex.bundles: linked
New 'codex' spawns mount these natively; running sessions are unchanged.
```

The first line reads `created`, `updated` (ids added) or `unchanged`; the
second reads `linked` or `already linked`. Running sessions are not affected.

| Exit | Meaning |
|------|---------|
| `0` | Bundle and config are in the desired state. |
| `1` | Rejected input (bad adapter slug, unknown import id) or a failed write. |
| `2` | Missing `<adapter>` / `<importId...>`, or an argument starting with `-`. |

## `login` / `logout`

```text
agentproto mcp login <alias|importId> [--url <url>] [--scope "a b"] [--no-open]
                     [--timeout <duration>] [--manual|--paste]
                     [--client-metadata-url <https://…>] [--client-id <id>]
agentproto mcp logout <alias|importId>
```

Remote (http/sse) MCPs that accept no API key or static header can
authenticate with OAuth 2.1 (RFC 9728 resource-metadata discovery, PKCE). For
client registration it uses, in order: a pre-registered `--client-id`, an
OAuth Client ID Metadata Document (SEP-991) when the authorization server
advertises `client_id_metadata_document_supported: true`, or RFC 7591 dynamic
client registration. `login` runs the whole consent:

1. discovers the server and resolves the client (pre-registered, metadata
   document, or dynamic registration);
2. prints the authorization URL and the requested scopes, then waits on a
   single-use, time-bound `127.0.0.1` loopback listener (opens a browser unless
   `--no-open`; it prefers port `33418` — the port listed in `agentproto`'s
   metadata document — and falls back to an ephemeral port if that is busy);
3. stores the client + tokens as **one OS-keychain item per import** — never
   in `imported-mcps.json`; the browser page reports success only after the
   authorization-code exchange succeeds, and shows the error if it fails;
4. verifies with `tools/list`, and only then records
   `auth: { type: "oauth" }` on the import.

| Flag | Default | Description |
|------|---------|-------------|
| `--url <url>` | — | Create a manual http import when the alias is unknown. |
| `--scope "a b"` | server default | Space-separated OAuth scopes to request. |
| `--no-open` | off | Print the URL without opening a browser. |
| `--timeout <duration>` | `5m` | How long to wait for the consent (`90s`, `30m`, `2h`; a bare number is seconds). Min 10s, max 2h; anything else is rejected. |
| `--manual` (`--paste`) | off | Also accept the callback URL pasted on stdin (see below). |
| `--client-metadata-url <url>` | `https://agentproto.sh/oauth/client-metadata.json` | HTTPS URL of the SEP-991 Client ID Metadata Document to present when the server advertises support. |
| `--client-id <id>` | — | Use a client_id already registered at the server instead (mutually exclusive with `--client-metadata-url`). |
| `--client-file <path>` | — | Use your own OAuth client (`client_id` + `client_secret`) from the JSON file your provider lets you download: the `installed` section, else `web`, else the top level. Requires `--scope`; exclusive with `--client-id` and `--client-metadata-url`. An error never quotes the file. |
| `--auth-param key=value` | — | Add a parameter to the authorization URL (repeatable), e.g. `access_type=offline`. Saved on the import (not secret), so a reconnection repeats it. `client_id`, `client_secret`, `redirect_uri`, `state`, `code_challenge`, `code_challenge_method`, `response_type`, `scope` and `resource` are refused. |
| `--allow-tool <name>` | — | Set the import's tool allow-list in the same write as the login (repeatable). Without it the existing list is kept. |

`--client-secret` is refused on purpose: an argument stays in your shell history. The
secret lives only in the OS keychain (a separate item beside the login, never in
`imported-mcps.json`), so a reconnection does not ask for it again. `logout` keeps that
client; `mcp remove` deletes it. Once the login works, delete the downloaded client file. The stored client is tied to the exact server URL and the authorization server it was made for: if either changes, it is not used and you are asked for the client again. The imports file is re-read and written under its lock,
so an edit made while you approved is kept.

**Manual mode.** When the browser is on another machine (SSH, remote box), the
loopback redirect can't reach the listener. After consent the browser lands on
an error page at `http://127.0.0.1:PORT/callback?code=…&state=…`; with
`--manual`, paste that full URL on stdin. The listener stays open in parallel
(the registered `redirect_uri` is still the listener's), so whichever arrives
first finishes the login. The `state` is checked against the one this login
generated; a URL without a code or with a wrong state is refused. The consent
URL that `login` prints does carry a `state` (it is meant to be opened); what
is never printed is the pasted callback URL, the authorization code and the
tokens. The URL is read from stdin only: the state is fresh per login, so a
URL can't be supplied up front as a flag. If stdin is closed (non-interactive
shell) the paste path just stays idle and the loopback listener keeps waiting.

The import must already be a remote (http/sse) MCP, or be creatable via
`--url`. Stored state is bound to the server origin, so a live-repointed
import never receives tokens.

The daemon refreshes tokens on its own and never starts an interactive flow:
when credentials are missing or revoked it fails with
`oauth login required … ask the person to connect it (mcp_login_start …) or run: agentproto mcp login <alias>`.

### Connecting without a terminal

An agent (or any client of the daemon) can do the same consent in two calls.
The import must already exist; `--url` creation stays a CLI thing.

- `mcp_login_start {alias, scope?}` (or `POST /mcps/login`) returns
  `{loginId, authorizationUrl, instruction, expiresAt}`. The person opens the
  link and approves; an agent never does it for them.
- `mcp_login_complete {loginId, callbackUrl?, waitMs?}` (or
  `POST /mcps/login/:id/complete`) waits for the loopback return and answers
  `{status}`: `pending`, `connected` (with the server's `tools`), `denied`,
  `failed`, `expired` or `cancelled`. When the person's browser is on another
  device, pass the address it ended on as `callbackUrl`.
- `mcp_login_cancel {loginId}` (or `DELETE /mcps/login/:id`) ends it.

A session expires after 10 minutes (the link stops working), settles once (a
second paste or a replayed address is refused), is independent of every other
session, and there is one per import at a time. Answers and logs never hold the
authorization code, the `state` or a token; the authorization link itself
does carry the `state`, so give it only to the person who will approve. The
routes need the daemon token and refuse a session; sessions use the tools.

When an imported server is not connected, `mcp_imported_status` shows
`authRequired: {alias, action}` and the MCP app host's `auth_required` carries
the same pair: `action` is the sentence the agent relays to the person.

`logout` revokes the stored tokens at the server's `revocation_endpoint`
(RFC 7009) when it publishes one, then forgets the stored OAuth state (the
keychain item) for the named import even if the revocation fails or times out,
printing which happened; the import entry itself is left in place.

```text
Logged in: qonto (manual:cli:qonto) — import created
Granted scopes: accounts
3 tool(s): list_accounts, get_balance, …
```

| Exit | Meaning |
|------|---------|
| `0` | Login verified (or logout completed). |
| `1` | Consent failed, verification failed, or the import is not a remote MCP. |
| `2` | Missing `<alias\|importId>` / a flag needs a value / unexpected option. |

## See also

- [`settings.md`](./settings.md) — exports/imports imported-MCP pointers between machines
- [`install-mcp.md`](./install-mcp.md) — registers the daemon's MCP server with coding CLIs
- [`mcp-bridge.md`](./mcp-bridge.md) — stdio proxy to the daemon `/mcp` endpoint
