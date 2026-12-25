# Credentials

Two unrelated credential stores live under `~/.agentproto/`, covering two
different problems:

1. **Host bearer tokens** (`credentials.json`) — this daemon authenticating
   *to its tunnel host* (`agentproto auth login`). Covered below.
2. **Broker credentials** (`auth-providers.json` + OS keychain) — secrets a
   *spawned agent's* MCP servers need, resolved at spawn time via
   `credentialRef`. See "Broker credentials" further down and
   [`verbs/auth.md`](../verbs/auth.md#cred--broker-credentials-for-child-mcp-auth-050).

## Host bearer tokens

The CLI stores host bearer tokens in `~/.agentproto/credentials.json`,
mode `0600`, one file per OS user with many hosts inside. Tokens come
from `agentproto auth login` (RFC 8628 device flow) — see
[`verbs/auth.md`](../verbs/auth.md) for the flow itself.

## Where

- Path: `$AGENTPROTO_HOME/credentials.json` (defaults to
  `~/.agentproto/credentials.json`).
- File mode: `0600` enforced on every write. Skipped on Windows
  (per-user profile directory is already private).
- Never logged. The CLI scrubs token values from any output it
  produces.

## Format

```jsonc
{
  "version": 1,
  "hosts": {
    "wss://example.com/api/v1/agentproto/tunnel": {
      "token": "eyJ…",
      "tokenType": "Bearer",
      "expiresAt": "2026-08-08T12:34:56.000Z",
      "refreshToken": "rt_…",
      "scope": "tunnel:connect",
      "subject": "user_abc",
      "obtainedAt": "2026-05-10T08:21:11.000Z",
      "deviceLabel": "jeremy@laptop",
      "revocationId": "jti_…"
    }
  }
}
```

Full per-field schema in
[`reference/credentials-format.md`](../reference/credentials-format.md).

## Per-host keying

Hosts are keyed by the URL you passed to `agentproto auth login
--host <url>`, trailing slash stripped. The same key powers:

- `agentproto serve --connect <url>` — looks up the token when
  `--token` isn't supplied.
- Plugin code reading credentials via
  `@agentproto/cli/util/credentials` — same lookup semantics, so a
  plugin that talks to its vendor's MCP can reuse the cli's auth
  store.

The host URL is matched verbatim against the file's keys. If you
logged in to `https://example.com` but a plugin probes
`https://example.com/api/v1`, the plugin must walk back to the host
root (or expose a `--host` flag) — there's no path-stripping done
automatically.

## Reading from plugin code

```ts
import {
  loadCredentials,
  normaliseHost,
  isExpired,
} from "@agentproto/cli/util/credentials"

const all = await loadCredentials()
const cred = all.hosts[normaliseHost("https://example.com")]
if (cred && !isExpired(cred)) {
  // use cred.token
}
```

This is the supported way for plugins to share the auth store. Don't
read `~/.agentproto/credentials.json` directly — the format may evolve
across major versions and the helpers track it.

## Refresh

Some hosts issue a `refreshToken` alongside the access token. `agentproto
serve --connect <host>` attempts a silent non-interactive refresh when
reconnecting with an expired credential that has a stored `refreshToken`.
Run `agentproto auth login --host <url>` only when silent refresh fails
or no refresh token exists.

## Logout

```bash
agentproto auth logout --host <url>
```

Removes the host from the file. If the host exposed a `revocationId`,
the CLI sends it back so the server-side row gets revoked, not just
the local copy.

## Broker credentials

Separate from everything above: `agentproto auth cred set|list|rm` manages
credentials for MCP servers a *spawned agent* mounts, not this daemon's own
host auth. The secret itself goes to the OS key store — macOS Keychain on
macOS, a DPAPI-protected file per slot under `~/.agentproto/keychain-dpapi/`
on Windows (per-user encryption), and libsecret via `secret-tool` on Linux
with a 0600 file under `~/.agentproto/keychain-file/` as the headless
fallback; only the non-secret
provider definition (`apiBase`, `audience`, `description`) is persisted to
`~/.agentproto/auth-providers.json`. A session's
`mcpServers[].credentialRef` (`"<id>"` or `"<id>/<account>"`) resolves
through the daemon's `CredentialBroker` at spawn time, and the resulting
header is merged on top of any static `headers` already on that entry.
Full command reference:
[`verbs/auth.md#cred`](../verbs/auth.md#cred--broker-credentials-for-child-mcp-auth-050).

## What an app gets of the daemon's environment

An app's agent session, and the commands it asks the daemon to run
(`command_execute`), do not receive the daemon's whole environment. They get
system and network variables (`PATH`, `HOME`, the locale, proxies,
certificates), without the user's SSH agent (`SSH_AUTH_SOCK`), and what the
launch itself sets.

An agent session gets the credential of the account chosen for it. When none was
chosen, it keeps one key if the daemon has it, the one of its model's provider:

- the route the launch names, or the provider the CLI's model menu declares;
- for a model that is not in the menu, its prefix: `openrouter/...` keeps
  `OPENROUTER_API_KEY`;
- otherwise it is the CLI's own provider, else, for a name without a prefix, the
  provider of the CLI's default model;
- when none of these is known, no key is kept.

Codex reads the same provider's key under two names: `CODEX_API_KEY` is kept
with `OPENAI_API_KEY`.

This holds on every machine. Where the operating system offers no confinement
(Windows, Linux without bubblewrap), an app's session can still read the user's
files, a CLI's own settings and login included: only the variables are closed.

`git` runs without the user's global settings in these commands.

The rest of an app is not covered:

- a command step of its workflows (`kind: gate`) and its services receive the
  daemon's environment;
- a tool receives the variables its `TOOL.md` and `DRIVER.md` name.

Sessions the user starts outside an app are unchanged.

## App tool secrets (`requires.secrets`)

An installed app names the secrets its bundled tools need under
`requires.secrets` in its `APP.md`. When `app_tool_call`, an exposed app tool,
or a workflow `tool` step runs, the daemon resolves each name the driver asks
for (through `auth.state.env`) from the stored credential source — the
credential store / OS keychain — **before** falling back to the daemon
environment. A caller-supplied secret wins per name.

Store a value with
[`agentproto app secret set <appId> <NAME>`](../verbs/app.md#secret-setrmlist-appid-name):
it goes to the macOS Keychain, to a DPAPI-encrypted file on Windows, and on
Linux to libsecret or, without a Secret Service, to a file only you can read.

- A declared name with no stored value fails the call with an error naming the
  app and the slug; an unavailable store reads as empty.
- Reading `process.env` stays on by default for compatibility, declared or not.
  Those reads are audited as `source: env` and warn once per app and name.
  `AGENTPROTO_APP_SECRETS_ENV_FALLBACK=0` turns every environment read off
  (including a driver wrapper's own).
- Every resolution appends an audit line — app, slug, source and a truncated
  value hash, never the value — to `logs/app-secrets-audit.jsonl`.

An installed app can name any daemon environment variable, which is why those
reads are audited and can be switched off.
