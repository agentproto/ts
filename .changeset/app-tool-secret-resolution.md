---
"@agentproto/runtime": minor
---

Resolve the secrets an installed app's bundled tool needs from a stored source (the credential store, keychain by default) instead of the daemon environment. A name is resolved only when the app lists it under `requires.secrets` and the driver asks for it through `auth.state.env`. A declared name with no stored value fails the call with an error naming the app and the slug, and each resolution appends an audit line (app, slug, truncated value hash) to `logs/app-secrets-audit.jsonl`. Reading a declared secret from `process.env` is off unless `AGENTPROTO_APP_SECRETS_ENV_FALLBACK=1`.
