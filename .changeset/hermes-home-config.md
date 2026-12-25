---
"@agentproto/auth": minor
"@agentproto/runtime": minor
"@agentproto/cli": minor
---

Discovering, importing and reading an API key from the Hermes config now looks where Hermes keeps it: `config.yaml` in `$HERMES_HOME` when that variable is set (a leading `~` and variables are expanded, as Hermes does), and in `%LOCALAPPDATA%\hermes` on Windows. Before, only `~/.hermes/config.yaml` was read. `@agentproto/auth` exports `hermesHomeDir`.

`agentproto auth profile import … --replace-copy` can now be run again when the old copy could not be removed: the error says that the profile is already linked, `agentproto doctor` keeps listing it, and the next run finishes. A credential that the key store refuses to delete is now an error; before, the failure was silent. `auth profile rm` then keeps the profile, so it can be run again.

For a Hermes key, `planCredentialImport` returns `copy` next to `link`, deprecated and with the same content, so callers written before the link keep working.
