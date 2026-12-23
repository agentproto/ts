---
"@agentproto/adapter-hermes": patch
"@agentproto/harness": patch
---

Commands run by a guarded hermes session go through the command guard again. Hermes takes its terminal PATH from a login shell, whose startup files put the real tools ahead of the guard's shims: the session's own `config.yaml` now adds a last `terminal.shell_init_files` entry that puts the shims back first, after the operator's list or the profiles hermes reads by default. The session's `gateway` settings are also written as a plain mapping when the operator's config has no `gateway` section, instead of a form hermes loads as a list. `@agentproto/harness` exports `GUARDED_SESSION_ENV`. Commands hermes runs in its background mode do not read that list and are not covered.
