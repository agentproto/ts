---
"@agentproto/harness": patch
---

Send a macOS session that sandboxes its own commands to `page_render`, in one
sentence, instead of handing it a browser path and a flag list.

The guidance such a session was given named the headless shell and the flags of
a screenshot or a PDF, and told the agent to run the command outside its
sandbox. Nothing called Chrome runs there, and the command guard now refuses
the launch with the same instruction, so the prompt and the refusal pointed in
opposite directions: the prompt described a launch the shell rejects.

The `ownSandbox` branch now states the ban (never launch Chrome or any Chrome
app bundle, by name or by path) and sends the session to the daemon tool
`page_render`, with its `source`, `format` and `out` arguments. It names no
binary, no path and no flag, and it presents the tool as a condition the agent
checks against its own tool list — "if it is in your tool list" — with "if it
is not, or it answers `render:unavailable`, say so and stop". The harness
cannot see that session's tool surface, so the instruction never claims a
capability the session may not have.

The branch for a spawn the daemon confines is unchanged: the headless shell it
exports does run inside that profile, so it keeps its path and flags.
