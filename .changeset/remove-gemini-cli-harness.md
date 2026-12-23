---
"@agentproto/cli": major
"@agentproto/runtime": major
"@agentproto/corpus-cli": minor
"@agentproto/harness": patch
"@agentproto/auth": patch
"@agentproto/cli-exec": patch
"@agentproto/catalog-sync": patch
---

Remove the Gemini CLI harness (`gemini`, and the generic `gemini-cli` ACP entry), deprecated in favour of `antigravity`. Starting, restarting, resuming, scheduling or installing either slug now fails with a message that names `antigravity`; nothing is switched silently, and sessions recorded on `gemini` still list and read. Also gone: importing, discovering and re-logging in to a Gemini CLI login, and `corpus distill --engine gemini`. Gemini models, the `google` provider key and the Gemini voice and batch clients are unchanged. `antigravity` signs in with a Google account and takes no API key, so no first-party harness bills the `google` key by default any more.

`@agentproto/corpus-cli` takes a minor: it is still 0.x, where a minor carries breaking changes.
