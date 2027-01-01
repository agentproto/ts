# `agentproto auth`

```text
agentproto auth login   [--host <url>] [--label <name>] [--no-browser] [--scope <s>]
agentproto auth status  [--host <url>] [--json]
agentproto auth logout  [--host <url>]
agentproto auth provider <set|list|rm> …   — LLM provider API keys
agentproto auth cred     <set|list|rm> …   — broker creds for child-MCP auth
agentproto auth profile <create|list|rm|import|set-models|set-enabled|refresh-models|rotate> …
                                           — named auth profiles (subscriptions / API keys)
agentproto auth subaccounts list <profile|account> [--create [--prefix <p>]] [--json]
                                           — orgs / workspaces / projects of an account
agentproto auth reauth <profile|parent> [--check] [--headless|--browser] [--json]
                                           — log the account behind a profile in again
agentproto auth connect <start|status|input|cancel> …
                                           — the same login run by the daemon, without a terminal
agentproto auth discover [--endpoint <e>] [--json]
                                           — scan this host for importable credentials
```

Manages host-binding tokens — the JWT `agentproto serve --connect <host>`
sends to its tunnel host (Acme, a self-hosted gateway, anything that
exposes the well-known metadata document). Tokens land in
`~/.agentproto/credentials.json`, mode 0600. See
[`../concepts/credentials.md`](../concepts/credentials.md) and
[`../reference/credentials-format.md`](../reference/credentials-format.md)
for the on-disk format.

These tokens are **not** per-adapter setup tokens. Adapter setup
secrets live in their own ledger (see [`setup.md`](./setup.md)).

## Mechanism

OAuth 2.0 Device Authorization Grant (RFC 8628) — same flow as
`gh auth login`, `gcloud auth login`, `stripe login`. Three round-trips:

1. **Discovery** — `GET <host>/.well-known/agentproto-host.json` for
   the device + token endpoints and `client_id`.
2. **Authorize** — `POST` device endpoint → `user_code` +
   `verification_uri`.
3. **Poll** — `POST` token endpoint with
   `grant_type=urn:ietf:params:oauth:grant-type:device_code` until the
   user approves in their browser; persist the bearer.

Hosts must expose `/.well-known/agentproto-host.json`. The CLI is
host-agnostic — any host that publishes the metadata works.

## `login`

```bash
# First login — host required
agentproto auth login --host wss://example.com

# Subsequent logins to the same host can omit --host
agentproto auth login

# Headless / SSH: don't try to open a browser, just print the URL
agentproto auth login --host wss://example.com --no-browser
```

Flags:

| Flag | Purpose |
|------|---------|
| `--host <url>` | The tunnel host URL. Most-recently-used wins when omitted. `wss://` and `ws://` are normalised to `https://` / `http://` for the discovery fetch. |
| `--label <name>` | Friendly device label shown on the host's approval UI. Default `username@hostname`. |
| `--scope <space-separated>` | OAuth scopes to request. Default `"tunnel:connect agent-cli:dispatch"`. |
| `--no-browser` | Skip `open` / `xdg-open` of the verification URL. The URL + user code are always printed. |

On success: `~/.agentproto/credentials.json` is created/updated with
`{ token, refreshToken?, scope, subject?, expiresAt, deviceLabel }`
keyed by the (trailing-slash-stripped) host URL.

## `status`

```bash
agentproto auth status
agentproto auth status --host wss://example.com
agentproto auth status --json
```

Prints one block per logged-in host with subject, scope, label, and a
relative expiry. `✓ active` vs `✗ EXPIRED` is computed locally; refresh
on expiry is handled by `serve` when reconnecting. `--json` emits a
machine-readable shape for scripts.

`status` exit code is `0` even when no credentials exist; absence is
not an error.

## `logout`

```bash
agentproto auth logout --host wss://example.com
# Single-host setup: --host can be omitted
agentproto auth logout
```

Best-effort server-side revocation if the host's discovery document
advertises a `revocation_endpoint` (RFC 7009). The local copy is
always deleted, even when the server call fails — you're logged out
on this machine either way.

When the credentials file ends up empty, it's removed.

## Examples

```bash
# Log into a acme host, status, logout
agentproto auth login --host wss://example.com
agentproto auth status
agentproto auth logout --host wss://example.com

# Self-hosted gateway with a custom label
agentproto auth login --host wss://acme.internal --label "ci-runner-3"

# Use the stored token implicitly with serve
agentproto auth login --host wss://example.com
agentproto serve --connect wss://example.com   # picks up the token automatically
```

## Token resolution in `serve`

`agentproto serve --connect <host>` looks up the bearer in this order:

1. `--token <jwt>` flag
2. `$AGENTPROTO_TOKEN` env var
3. `~/.agentproto/credentials.json[<host>]`

If the credential from step 3 is expired and stores a `refreshToken`,
`serve` first attempts a silent non-interactive refresh (no device-code
ceremony). Only if that fails does it log a warning and fall back to the
stale token — the host's 401 then surfaces a clearer error than a silent
disconnect. Re-run `agentproto auth login --host <host>` if silent
refresh fails or no refresh token is stored.

## `provider` — LLM provider API keys

Stores provider API keys the `models` verb and adapters resolve at spawn
time:

```bash
agentproto auth provider set anthropic sk-ant-…
agentproto auth provider set openrouter sk-or-… --base-url https://…
agentproto auth provider list [--json]
agentproto auth provider rm openai
```

## `profile` — named auth profiles

Named auth profiles (`~/.agentproto/auth-profiles.json` + OS keychain)
attach a billing credential to a name so spawns can reference it with
`--access-profile <id>` / `agent_start.access.profileRef` — or, for a
fallback list, `agent_start.access.profileRefs` (ordered candidates; the
first eligible for the model's route is billed, and none eligible fails
closed naming the candidate list). All `profile` subcommands operate
daemon-less.

### `profile create <id> <endpoint>`

```bash
op paste | agentproto auth profile create work-anthropic anthropic \
    --method oauth-bearer --label "work sub"
agentproto auth profile create gateway-or openrouter \
    --method api-key --credential-env OR_API_KEY
```

Flags:

| Flag | Description |
|------|-------------|
| `--method <oauth-bearer\|api-key>` | Required. How the credential is used at spawn time. |
| `--label <text>` | Human-readable name for the profile. |
| `--source <name>` | Source tag for oauth-bearer profiles (enables self-refreshing). |
| `--codex-home <dir>` | (with `--source codex`) Give the profile its own Codex login directory (`CODEX_HOME`), so each workspace keeps its own `auth.json`. |
| `--subaccount <kind>:<id>` | Pin the profile to a sub-account (org / workspace / project) of its account; see `auth subaccounts`. |
| `--route <route>` | Repeatable. An ADDITIONAL billing route this credential also serves, beyond `<endpoint>` — e.g. `--route opencode-go` for a key billed on both the opencode-go Go route and the opencode Zen route. Stored as the profile's `routes`. |
| `--credential-file <path>` | Read the credential from a file. |
| `--credential-env <VAR>` | Read the credential from an environment variable. |
| `--credential-ref <slot>` | Reference an existing keychain slot directly. |
| `--overwrite-credential` | Replace a credential already stored at the slot. Without it, a create that finds the slot occupied fails and changes nothing. |
| `--json` | Emit the created profile as JSON. |

The credential itself is **never** a command-line argument — pipe it on
stdin, or supply it via `--credential-file` / `--credential-env`.

### `profile list [--endpoint <e>] [--json]`

```bash
agentproto auth profile list
agentproto auth profile list --endpoint anthropic --json
```

Lists all named profiles (non-secret metadata only). `--endpoint` filters
by provider endpoint (e.g. `anthropic`, `openrouter`).

### `profile rm <id>`

```bash
agentproto auth profile rm work-anthropic
```

Removes the profile and clears its keychain slot (when no other profile
references the same slot). A key linked from the Hermes config is left there.

### `profile import <origin> <endpoint>`

```bash
agentproto auth profile import claude-code anthropic
agentproto auth profile import claude-code anthropic --id my-claude --label "Claude Pro"
```

Materializes a credential discovered by `agentproto auth discover` into a
named profile. Origins:

- `claude-code`, `codex`: source-backed, no secret is stored.
- `hermes-config`: linked. The key is read from `~/.hermes/config.yaml` each
  time it is used and never copied; the profile stops working if the key is
  removed from that file. With `HERMES_HOME` set, the file is
  `$HERMES_HOME/config.yaml` (a leading `~` and variables are expanded, as
  Hermes does): the daemon must have the same value, since it is the one that
  reads the key. On Windows the default is `%LOCALAPPDATA%\hermes\config.yaml`.
- `env`: the value is copied to the OS key store, since an environment variable
  does not outlive its shell.

| Flag | Description |
|------|-------------|
| `--id <id>` | Profile id to use instead of the auto-derived default. |
| `--label <text>` | Human-readable label. |
| `--replace-copy` | `hermes-config` only. Links an existing profile that still holds its own copy of the key, then removes the copy. The profile keeps its id, label, curation and budget. Refused, with nothing changed, if the two keys differ or the key is gone from the Hermes config. If the copy cannot be removed (a locked key store, for example), the error says the profile is already linked; run the same command again to finish. |

`agentproto doctor` lists the profiles that still hold a copy, with the exact
command to convert each one. Nothing is converted without running it.

### `profile set-models <id> <all|allow> [<ids…>]`

```bash
agentproto auth profile set-models work-anthropic allow claude-code/claude-sonnet-4
agentproto auth profile set-models work-anthropic all
```

Curates which model ids the profile is eligible for. `allow` narrows to
exactly the listed ids; `all` clears the curation (all models for the
endpoint).

### `profile set-enabled <id> <true|false>`

```bash
agentproto auth profile set-enabled work-anthropic false
```

Toggles a whole profile. A disabled profile is skipped by the catalog
and spawn resolution — effectively suspended without deleting it.

### `profile rotate <id>`

Replaces a profile's stored secret **in place**:

```bash
agentproto auth profile rotate router-entry --endpoint opencode-go \
  --credential-file /home/user/entree/cle
```

The secret goes to the slot the profile already points at; nothing else about
the profile changes, so its label, curated models, `routes`, disabled state and
subaccount pin survive. That is the difference with `rm` followed by `create`,
which loses all of it, and which leaves the machine with no profile at all when
the re-create fails.

The secret is input-only, exactly as for `create`: pipe it on stdin, or name a
file or an environment variable with `--credential-file` / `--credential-env`.
Only the one-way `fingerprint` and `last4` come back.

Refused, before anything is written: an unknown id (never silently created); a
profile with no secret of its own (`--source`-backed, or linked to a key another
tool owns); an `--endpoint` the profile does not serve (its own endpoint or one
of its `routes`); and a credential slot another profile still shares, since
re-keying it would re-key that one too.

### `profile refresh-models <id>`

Re-syncs a named auth profile's curated model ids against the current
catalog:

```bash
agentproto auth profile refresh-models openrouter-api --json
```

Explicit and opt-in; refuses a `mode: "all"` profile (nothing to
refresh).

## `subaccounts`

```bash
agentproto auth subaccounts list opencode-console           # an account (provider source)
agentproto auth subaccounts list example-ws01 --json       # or an existing profile id
agentproto auth subaccounts list opencode-console --create --prefix opencode
```

An account can have sub-accounts with their own quota. `list` asks the
sub-account provider that owns the account (providers ship with their adapter)
for its sub-accounts (for opencode, the orgs of every stored console login; a non-active login that is expired or fails is skipped); `--create` makes one pinned profile per sub-account
(`<prefix>-<name>`, idempotent) with `--subaccount <kind>:<id>` and no stored
secret where the provider resolves its own. `auth profile opencode-orgs` is a
deprecated alias for `auth subaccounts list opencode-console`.

## `reauth`

```bash
agentproto auth reauth work-codex            # a profile: logs its account in again
agentproto auth reauth codex --check         # a parent: state and expiry, changes nothing
agentproto auth reauth codex --headless      # Codex: a code to enter from any device
```

Runs the provider's own login in this terminal, then checks the stored login.
Over SSH and on a Linux machine without a display, Codex is started with
`codex login --device-auth`, which prints a link and a code instead of opening a
browser. `--headless` and `--browser` force one or the other.

## `connect`: log in without a terminal

```bash
agentproto auth connect start codex --codex-home ~/.codex-work --wait
agentproto auth connect status
agentproto auth connect cancel login_…
```

The daemon runs the same provider login on its machine and keeps track of it, so
a script, a page or a bot can follow it. Steps: `starting`, `waiting` (with the
link and the one-time code), `confirming` (the code you brought back is being
checked), `verifying`, then `succeeded`, `expired`,
`cancelled` or `failed` (with a reason, for example `device_code_disabled` when
the ChatGPT account or workspace does not allow device codes). Available for
Codex and Claude Code; other sources answer `headless_unsupported`.

Claude works the other way round: the page gives a code to bring back. Paste it
on the standard input of `input`, never as an argument:

```bash
agentproto auth connect start claude
agentproto auth connect status            # shows the link
agentproto auth connect input login_…     # then paste the code
```

The daemon runs the official `claude auth login` and writes the code to it, then
reads the account and the end of the login from `claude auth status`. An
unanswered login is dropped after 10 minutes. A stored Claude login is left alone
unless `--replace` is given, also when it cannot be read (a locked keychain, a
file without permission) or when `claude auth status` does not accept it. The same
goes for an API key that Claude Code keeps itself, which a login erases, and when
`claude auth status` gives no answer. What is stored is looked at again just before
the code is used: an access that appeared meanwhile is not replaced either. No page
is opened on the daemon's machine, except on Windows.

`cancel` stops the program. Once the code is handed over, the login stays
`confirming` until the program is gone, and ends `succeeded` if it had already been
stored.

- One ChatGPT workspace per Codex directory: `--codex-home <dir>` logs in there
  (created owner-only), then `auth profile create <id> openai --method
  oauth-bearer --source codex --codex-home <dir>` points a profile at it. The
  profile records the directory, never the login.
- Anything already stored in `auth.json` (a login, an API key, a file that cannot
  be read) is never replaced unless `--replace` is given.
- `codex login` drops the stored login as soon as it starts. So it runs in a
  directory of its own, and the new login takes the place of the old one only
  once it is checked: cancelled, expired, failed or for another account, what was
  stored before is unchanged. `auth reauth codex` works the same way. Whether
  OpenAI ends the old login on its side when a new one is approved is not known.
- Only `auth.json` is looked at. A Codex set to keep its login in the system
  keyring (`cli_auth_credentials_store` in `config.toml`) is refused with the
  reason; a login left in the keyring by an earlier setting is not detected.
- A profile that pins a workspace fails the check when the login is for another.
- The code is shown while it is useful, kept in memory only, and never logged.
  The provider's program does not receive the daemon's provider keys.

Over HTTP, with the daemon token itself, reads included. An allowed browser
`Origin` is not enough here, unlike on other routes:

| Route | Body | Answer |
|---|---|---|
| `POST /auth/logins` | `{ target, codexHome?, replace? }` | `202 { login }` |
| `GET /auth/logins`, `GET /auth/logins/:id` | | `{ logins }`, `{ login }` |
| `POST /auth/logins/:id/input` | `{ text }`, the code the page gave | `{ login }` |
| `DELETE /auth/logins/:id` | | `{ login }`, waiting stopped |

These routes are for the operator: a call from an agent session gets `403
operator_only`.

## `discover`

```bash
agentproto auth discover
agentproto auth discover --endpoint anthropic --json
```

Scans this host for credentials that can be imported into named profiles.
Looks for: claude-code login files, hermes config, environment variables,
codex auth. Each hit prints:

```text
origin: claude-code   endpoint: anthropic
  import: agentproto auth profile import claude-code anthropic
```

`--endpoint <e>` filters results to a specific provider endpoint.
`--json` emits the raw `{ credentials: […] }` array.

## `cred` — broker credentials for child-MCP auth (0.5.0+)

`login`/`status`/`logout` above manage **host-binding** tokens (this daemon
↔ its tunnel host). `auth cred` is a separate, unrelated credential type:
tokens the daemon's **`CredentialBroker`** resolves into headers for MCP
servers a *spawned agent* mounts at start time (`credentialRef` on an
`agent_start`/`sessions start --mcp-servers-json` entry) — see
[`../concepts/credentials.md`](../concepts/credentials.md) for the broker
model and [`../reference/credentials-format.md`](../reference/credentials-format.md)
for both on-disk formats.

```bash
# Register a broker credential under id "my-api"
agentproto auth cred set my-api sk-xxxxx --api-base https://api.example.com --audience mcp

# List registered broker credentials (never prints the secret back)
agentproto auth cred list
agentproto auth cred list --json

# Remove one
agentproto auth cred rm my-api
```

`set` writes the secret to the OS key store (not `credentials.json`) — macOS
Keychain; on Windows a DPAPI-protected file per slot under
`~/.agentproto/keychain-dpapi/`; on Linux libsecret via `secret-tool`, falling
back to a 0600 file under `~/.agentproto/keychain-file/` when no Secret
Service is reachable — and persists the non-secret provider
definition (`apiBase`, `audience`, `description`) to
`~/.agentproto/auth-providers.json`. `--audience` defaults
to `"mcp"`. `list`/`rm` also accept `ls` / `remove`|`delete` as aliases.
A spawned agent's `mcpServers[].credentialRef` (matching the registered
`id`, optionally `"<id>/<account>"`) resolves through this broker at spawn
time — the resolved header is merged **on top of** any static `headers` on
that entry.
