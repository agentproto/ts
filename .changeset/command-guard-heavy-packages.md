---
"@agentproto/runtime": minor
"@agentproto/cli": minor
---

Command guard: a type check scoped to a heavy package (`pnpm --filter=@agentproto/runtime check-types`, `... exec tsc`) now takes a heavy slot, as it already did when run from the package directory. The list is the `heavy-packages` setting.

`agentproto host health` has a `daemon mem` check (WARN from 3 GB, `--warn-daemon-mem`), and `host guard` alerts its supervisor when the daemon goes over that limit, whatever the host level.
