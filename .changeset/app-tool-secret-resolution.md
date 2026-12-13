---
"@agentproto/runtime": minor
"@agentproto/app": patch
"@agentproto/driver": patch
---

Resolve the secrets an installed app's bundled tools need from a stored source (the credential store, keychain by default) before the daemon environment, for `app_tool_call`, exposed tools and workflow `tool` steps. A name is read from the store only when the app lists it under `requires.secrets` and the driver asks for it through `auth.state.env`; a caller-supplied secret wins per name. A declared name with no value fails the call with an error naming the app and the slug, and an unavailable store reads as empty. Each resolution appends an audit line (app, slug, source, truncated value hash) to `logs/app-secrets-audit.jsonl`. Reading `process.env` stays on by default for compatibility, declared or not, is audited as `source: env` and warns once per app and name; `AGENTPROTO_APP_SECRETS_ENV_FALLBACK=0` turns every environment read off, including the driver wrapper's own. An installed app can name any daemon environment variable, which is why those reads are audited and can be switched off. A driver loaded from a DRIVER.md now carries its `auth` block on the handle.
