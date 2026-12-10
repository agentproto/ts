---
"@agentproto/runtime": minor
---

Add a command guard: `pnpm`, `npm` and `yarn` PATH shims (next to the `gh` shim) that refuse heavy commands (install, full build, tsc, check-types, gate, unscoped test) with exit 1 and a short "push your branch and read the CI" message when the host is saturated (an unexpired WARN/CRIT marker in `host-guard/state.json`, or load above 1.5 per core). Three modes: `off`, `observe` (the shipped default: journal only) and `active`, resolved from `AGENTPROTO_COMMAND_GUARD`, then `<home>/command-guard/mode`. Every decision is journaled to `<home>/command-guard/journal.jsonl`. The shim env is injected through one function (`withCommandGuardEnv`) used by spawn, restart, lazy resume, judge, inbound-watcher and workflow-step sessions. Also fixes a comment in `scripts/host-guard.mjs` that broke the script when launched from a crontab.
