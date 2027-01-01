# `agentproto voice`

```text
agentproto voice list [--json]
agentproto voice status [<slug>] [--json]
agentproto voice setup <slug> [--credential-file <path>] [--credential-env <VAR>] [--json]
agentproto voice prefs [--json]
```

Owner-side voice provider setup. Configures voice provider credentials and
shows provider status and voice preferences.

Credentials are stored in the local voice credential store
(`~/.agentproto/voice-creds/<slug>.json`, mode `0600`). They are never passed
as command-line arguments, never printed, and never forwarded to app or agent
subprocess environments.

## Subcommands

| Subcommand | Description |
|------------|-------------|
| `list` | Show known voice providers and their status. |
| `status [<slug>]` | Show status for one provider, or all providers when `<slug>` is omitted. |
| `setup <slug>` | Configure a provider API key (see below). |
| `prefs` | Show voice preferences (`provider`/`model`/`language`/`voice`/defaults) and the preferences file path. |

## `setup`

`setup` reads a provider credential, runs a bounded access check against the
provider, and only then writes it to the local voice credential store. On a
failed check the existing profile is kept (a rotation is not applied).

The credential must **never** be passed as a command-line argument (it would
land in shell history and process listings). Provide it in one of these ways:

| Input | How |
|-------|-----|
| `--credential-file <path>` | Read the key from a file. |
| `--credential-env <VAR>` | Read the key from the named environment variable. |
| *(default)* | Read the key from stdin (pipe). Interactive TTY input is refused; use a file or an env var instead. |

Unknown provider slugs and missing/empty credentials are rejected. `local` runs on-device and does not take an API key.

## Flags

| Flag | Applies to | Description |
|------|------------|-------------|
| `--json` | `list`, `status`, `setup`, `prefs` | Print machine-readable JSON instead of human-readable text. |
| `--credential-file <path>` | `setup` | Read the credential from a file. |
| `--credential-env <VAR>` | `setup` | Read the credential from an environment variable name. |
| `-h`, `--help` | | Usage. |

## Examples

```bash
# List known voice providers and their status
agentproto voice list

# Show status for one provider
agentproto voice status assemblyai

# Configure a provider key from an environment variable
agentproto voice setup openai --credential-env OPENAI_API_KEY

# Configure a provider key from a file
agentproto voice setup groq --credential-file ./groq.key

# Configure a provider key from stdin
printf '%s' "$KEY" | agentproto voice setup assemblyai

# Show voice preferences
agentproto voice prefs
```

## See also

- [`auth.md`](./auth.md) — generic auth profile/credential management
- [`config.md`](./config.md) — daemon configuration
