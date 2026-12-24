---
"@agentproto/acp": minor
"@agentproto/harness": minor
"@agentproto/runtime": minor
---

A fetch OpenCode makes inside `execute` that is held by a `webfetch` address rule has no address to read, so it opens an ordinary question whose card says the address is not known, for an ask rule and a deny rule alike: never a refusal on an unknown address, and never a right beyond that call.

A session started with `permissionHold` now releases a question that only our line raised. The adapter reports, for each key it wrote, whether the config (files, inline value, agent blocks, read as OpenCode reads them) already asked or held a pattern for it; a question on a key that nothing asked before, with no rule speaking about the call, goes to the mode's usual answer and leaves no card. With any markdown agent file present nothing is released, since its own questions are not read (`adapter.releaseHeldByMarkdownAgents`). In doubt (the key was asked before, `read`, `*`, an `execute`, no name, a config that could not be read) the question stays held. A rule of the session's `hooks.json` that may apply to the call, whatever its action, keeps the question on the held path: a rule is left out only when it surely does not (another tool name, case apart and by family; a command that is read and does not match; arguments that are read and do not match), so a `pathGlob` or `argv` rule, or one written `Bash`, still holds it. The file is read at each request; a file that cannot be read (any error but a missing file), or a folder that is not known, holds. `apply_patch` is released through the same family table the lines are written with as `write`/`edit`.
