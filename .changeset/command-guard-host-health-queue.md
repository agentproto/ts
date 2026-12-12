---
"@agentproto/runtime": minor
"@agentproto/worktree": minor
"@agentproto/cli": patch
---

Command guard: heavy local commands now queue on host health and machine-wide slots instead of only being refused.

- Host health in the shim: besides the host guard marker and the 1-minute load, memory exhaustion (swap and available RAM both past `HOST_MEM_PRESSURE_LIMITS`, the limits `agentproto host health` grades `mem pressure` CRIT on) counts as saturated. The shim measures it itself with the parsers `host_load` uses (`hostMemoryParsers`), and fails open.
- Queue: in `active` mode a heavy command on a saturated host, or with every slot taken, waits (one stderr line naming the reason and the holders), re-checking health, up to the max wait, then exits 1. N slots machine-wide through the same crash-safe lock `pnpm gate` uses (`machine-slots.mjs`). Settings: `AGENTPROTO_COMMAND_GUARD_SLOTS` / file `slots` (default 2), `AGENTPROTO_COMMAND_GUARD_MAX_WAIT` / file `max-wait` (seconds, default 480). The journal records the slot, wait seconds, swap and RAM.
- Coverage: shims for `npx`, `turbo`, `tsup`, `tsc` and `vitest` besides `pnpm`, `npm`, `yarn`, including `npx` / `pnpm exec` / `pnpm dlx` forms. Scoped work stays light. A command under an admitted one passes without a slot, by env marker or by an ancestor that holds a slot (turbo strict env).
- Worktree `depsCmd` and `setup` hooks launched by the daemon run with the command guard PATH and the session id (`commandGuardHookEnv`; new `env` on the provision request and the provision context).
- Fix: the shim never picks a `*/.agentproto/heavy-gate/bin` entry as the real binary (that shim hands back to the guard, so the two exec each other forever). In tests, `ensureCommandGuardShims` refuses to write outside a temp dir.
