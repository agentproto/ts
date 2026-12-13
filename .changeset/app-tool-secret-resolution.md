---
"@agentproto/runtime": minor
---

Resolve the secrets an installed app's bundled tools need from a stored source (the credential store, keychain by default) before the daemon environment, for both `app_tool_call` / exposed tools and workflow `tool` steps. A name is resolved only when the app lists it under `requires.secrets` and the driver asks for it through `auth.state.env`. A declared name with no value fails the call with an error naming the app and the slug. Each resolution appends an audit line (app, slug, source, truncated value hash) to `logs/app-secrets-audit.jsonl`. Reading a declared secret from `process.env` stays enabled for compatibility, is audited as `source: env`, warns once per app and slug, and is switched off with `AGENTPROTO_APP_SECRETS_ENV_FALLBACK=0`.
