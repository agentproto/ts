# `agentproto github`

```text
agentproto github connect <profile> --app-id <id> --installation-id <id> --owner <login> --key-file <path>
agentproto github list
agentproto github verify <profile>
agentproto github remove <profile>
```

Manage GitHub App installation profiles on this host. A profile records the
App id, installation id and account owner, and keeps the App's RSA private key
in the OS keychain — the metadata file under
`~/.agentproto/github-app-profiles/` (`$AGENTPROTO_HOME` when set) holds no
secret.

Every subcommand prints JSON. Missing or invalid arguments exit `2`; profile,
keychain and GitHub API failures print a generic error and exit `1`, without
echoing the key or other credential input.

## `connect <profile>`

```bash
agentproto github connect my-app --app-id 12345 --installation-id 67890 \
  --owner acme --key-file ~/Downloads/my-app.pem
```

Reads the RSA private key from `--key-file`, stores it in the OS keychain
(service `agentproto.github.app`, under the profile reference) and writes the
profile as `enabled: true`. The profile reference may contain letters, digits,
`_` and `-`; the owner is the GitHub account login the installation belongs to.

| Flag | Description |
|------|-------------|
| `--app-id <id>` | GitHub App id (positive integer). |
| `--installation-id <id>` | Installation id of the App on the owner account (positive integer). |
| `--owner <login>` | GitHub account login owning the installation. |
| `--key-file <path>` | Path to the App's RSA private key in PEM form. |

Refuses to overwrite an existing profile. If the key cannot be put in the
keychain, a disabled record is left behind so `remove` can clean it up.

## `list`

Lists all stored profiles, sorted by reference. Disabled records (left by a
failed `connect`) appear with `enabled: false`.

## `verify <profile>`

Authenticates to GitHub as the App, fetches the installation and checks that
its id, App id and account login match the profile and that it is not
suspended. Prints the verified profile as JSON; fails if the profile is
missing, disabled, its key is unavailable, or GitHub rejects the check.

## `remove <profile>`

Deletes the keychain entry and the profile metadata file. Prints
`{"removed":true}` if the profile existed, `{"removed":false}` otherwise.

## See also

- [`sandbox.md`](./sandbox.md) — sandboxes that can use host GitHub grants
