---
"@agentproto/runtime": minor
---

Command guard: fewer unjustified refusals, visible bypasses, a fuller journal.

- The host-guard marker no longer holds a command: only the load and memory the shim measures itself do. The marker's verdict is still journaled.
- A refusal exits 75 ("busy, not run", as in `pnpm gate`) instead of 1. Internal guard failures on an install keep 1.
- A command an agent session runs itself waits at most 90 s (`AGENTPROTO_COMMAND_GUARD_TOP_WAIT`, set in session env only). Its inner tasks and installs keep the 480 s max wait.
- `AGENTPROTO_COMMAND_GUARD_ALLOW=<reason>` now takes a normal slot when one is free, else one of 4 separate overflow slots.
- The journal records the caller, cwd, parent pid, `--filter` values, saturation codes and kernel memory pressure level, targeted commands (`pass`), the start of a wait (`waiting`), and the end of every judged command with its duration (`finished`).
- When `ps` fails during the ancestor lookup, the command passes instead of waiting on a slot its own parent may hold.
