---
"@agentproto/sentinel": minor
"@agentproto/runtime": patch
"@agentproto/cli": patch
"@agentproto/skill-pack-agentproto": patch
---

`sentinel_watch` (MCP and `POST /sentinels`) now refuses a `types` name no provider of the subject can send (`unknown_types`, nothing created, the message lists the real names), refuses a request where none of the types can arrive through the chosen provider (`types_never_sent`), and returns `emits` and `neverSent` on success. Providers declare what they send through the new optional `emittedTypes(subject)`. `agentproto sentinel watch` prints the `neverSent` list as a warning. local-gh's shared poller now also reports failed workflow runs outside a PR, so a repo watch can ask for `github.workflow_run.completed` (one extra `gh run list` per snapshot, only while a live repo-wide watch can receive it; a PR-only feed still costs one `gh` call per snapshot). A `github:` name without an event and action (`github.pull_request`, `github.foo`) is refused.
