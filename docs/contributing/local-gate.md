# The local gate (`pnpm gate`)

**You normally do not need this page.** Builds and broad test runs are CI's
job: `.github/workflows/ci.yml` runs the full build, type-check and test suite
on every PR, scoped with `--affected`, and that includes changes to shared
tooling (`turbo.json`, root `package.json`, `vitest.shared.ts`,
`pnpm-lock.yaml`). Before pushing, an agent runs only the targeted checks listed
in item 1 of [`AGENTS.md`](../../AGENTS.md). Run the wide local gate only when a
human explicitly asks for it. This page records how it works and how to read it
when that happens.

## What `pnpm gate` does

`pnpm gate` runs `scripts/gate.mjs`, declared as `scripts.gate` in
`agentproto.json`. It:

- takes a machine-wide lock (`~/.agentproto/gate.lock`, `AGENTPROTO_GATE_SLOTS`
  slots, default 1); it waits in the foreground up to 8 min, then exits 75
  (just re-run it);
- refuses to start while the host-guard CRIT marker is armed (exit 69) or the
  load average is above 1.5x the core count (exit 73);
- then runs CI's `node scripts/agentflow/docs.mjs --check` and
  `turbo run build check-types test --affected` under `nice -n 10` with
  `--concurrency=2` and the shared turbo cache. `--affected` is the same scope
  CI uses for PRs, so this gate loses no coverage relative to it.

**`pnpm gate --full`** is the exception: same lock and docs check, no
`--affected`. The bare `pnpm test` + `pnpm check-types` pair is **not**
equivalent: it skips `build` and is unserialised, so prefer `pnpm gate --full`
when a full local run is genuinely requested. `agentproto.json` still declares
`scripts.test` as `pnpm test` (`package.json:19`) for completion policies that
call it; don't invent your own bar.

## Read the exit code, not the output

`pnpm gate | tail -30` reports **`tail`'s** exit status, not the gate's: a
pipeline exits with its LAST command's status, so a red gate reads as exit 0
and you will report a passing gate that failed. `${PIPESTATUS[0]}` does not
rescue it either: that's bash, and these sessions usually run zsh, where it's
`$pipestatus[1]` and the bash spelling silently expands to empty. Redirect and
check `$?` directly. The gate also prints `GATE_EXIT=<n>` as its last line,
equal to its real exit code; anything non-zero is red, 75 means "lock busy,
re-run":

```sh
pnpm gate > /tmp/gate.log 2>&1; echo "GATE_EXIT=$?"   # then grep the log
```

Same trap for a backgrounded run: the harness reports the exit code of the
whole compound command, so end it with the real status (`echo "EXIT=$?"`)
rather than trusting the completion notification.

## Type errors are part of the gate

`check-types` (`tsc --noEmit`) runs as its own step of CI's `typecheck` job,
one of the pieces behind the `Build + test` status
(`.github/workflows/ci.yml`). Vitest transpiles without type-checking, so a
type error in a **test file** sails through `pnpm test` and only fails in CI
(this bit an executor: a mistyped `vi.spyOn` mock passed the local gate and
reddened CI). `pnpm gate` runs `check-types` and `test` together for the
affected subgraph. With `pnpm gate --full` (or the bare commands) run both,
each read by its own real exit code:

```sh
pnpm check-types > /tmp/ct.log   2>&1; echo "CT_EXIT=$?"
pnpm test        > /tmp/gate.log 2>&1; echo "TEST_EXIT=$?"
```

Add `pnpm lint` too if the package defines it.

## Concurrency caps

**Test ceiling.** `pnpm test` at the repo root runs
`pnpm -r --workspace-concurrency=2 test`, which invokes vitest in every
package. Only ~17 packages have a vitest config that reads
`VITEST_MAX_WORKERS` (via `vitest.shared.ts`); the other ~150 have no config
and fall back to vitest's default (`availableParallelism() - 1`, i.e. ~11
workers on a 12-core machine). So the cap is **only effective when the env vars
are present**: `VITEST_MAX_FORKS` / `VITEST_MAX_THREADS` (read by vitest
itself, so they cover every package), `TURBO_CONCURRENCY` and
`npm_config_workspace_concurrency`. On a maintainer machine they are typically
exported from `~/.zshenv`; in a shell or sandbox without them, a full run
spawns ~11 workers per package. Check with
`env | grep -E 'VITEST|TURBO_CONCURRENCY|workspace_concurrency'` before a full
run.

**Variable.** Set `VITEST_MAX_WORKERS` in the CI job's environment to adjust
the cap of the configured packages. Omit it to let vitest compute
`Math.floor(os.availableParallelism() / 4)` automatically per CI machine.

**Iteration.** Prefer `pnpm --filter @agentproto/<pkg> test` over `pnpm test`
to avoid saturating the machine with 24+ concurrent vitest processes. A single
package's tests run fast and isolate issues.

**`check-types` is the heavier, uncapped half; scope it the same way.**
`pnpm -r check-types` fans out one `tsc --noEmit` per package with **no**
worker cap (unlike `test`, which each package bounds via
`VITEST_MAX_WORKERS`), and `turbo.json` declares `check-types` with
`outputs: []`, so it produces nothing cacheable to gate the fan-out. On a small
sandbox box (e2b/computer microVMs are ~4 vCPU) this oversubscribes instantly:
a live 4-core e2b box was measured pinning 313% CPU on just two `tsc` workers.
So prefer `pnpm --filter @agentproto/<pkg> check-types` over the repo-wide run,
and never run the full `pnpm check-types` on a box smaller than your code's
blast radius. Provisioned worktrees inject `TURBO_CONCURRENCY` and
`npm_config_workspace_concurrency` (capped at `2` by default, override via
`AGENTPROTO_WORKTREES_TURBO_CONCURRENCY`) into the **setup hooks only** (the
`pnpm install` / `pnpm build` they run); this does NOT reach commands you run
later in your own shell. For those, pass `--workspace-concurrency=2` to
`pnpm -r` (or export `npm_config_workspace_concurrency` / `TURBO_CONCURRENCY`
yourself); pnpm ignores `TURBO_CONCURRENCY`. An operator exporting
`TURBO_CONCURRENCY` (or `TURBO_CACHE_DIR`) is respected. Raise the cap only on
boxes with enough cores to use it.

## Never end your turn to "wait" for backgrounded work

Backgrounding the gate (`pnpm test &`, a detached Terminal/PTY) and then
yielding so you can "check back later" is a dead end, not a pause: a stopped
agent-cli session has no timer and no completion hook of its own, and
`policy_attach` can't rescue you either. A lone watched session's `exited`
event cancels a completion policy instead of completing it
(`packages/runtime/src/orchestration/supervisor.ts:1376-1417`), so attaching one to yourself
before yielding doesn't wake you back up. The session sits there indefinitely,
looking alive in `session_list` but never re-prompted, until a human happens
to notice. Run the gate in the foreground and block on its real exit code
instead. If a gate is genuinely too long for one turn, that's a job for
whoever is supervising you to gate on your turn-end from the outside, not for
you to background-and-hope.

## A fresh worktree needs `pnpm install` AND `pnpm build`

Packages import each other's built `dist/`, so an unbuilt worktree fails in
packages you never touched (`Failed to resolve entry for package
"@agentproto/…"`, `Cannot find package 'zod'`). That is your worktree, not the
code. `pnpm install --filter <pkg>...` installs only one subgraph and leaves
the rest of the monorepo unrunnable, so a full gate needs a full install.
Before blaming a failure in a package your diff doesn't touch, re-run it on
`main`: if it passes there, the fault is your tree.

`agentproto worktree new` does both for you: `worktree.setup` in
`agentproto.json` runs the install *and* the build, so a worktree it
provisions arrives gate-ready. The setup hook's workspace-wide build runs
under the command guard with the broad policy set to `queue`: even in `active`
mode it waits for a slot like any heavy command and is never refused. A
worktree made by bare `git worktree add` still needs both by hand.

## The build cache is shared across provisioned worktrees

`TURBO_CACHE_DIR` only needs a manual export for a worktree made by bare
`git worktree add`. `pnpm build` runs through turbo, whose filesystem cache
otherwise lives in each worktree's own `.turbo/`, so every worktree would
rebuild all ~103 tasks from cold (~53s) even when another worktree already
built the identical inputs. `runSetup` (`packages/worktree/src/lifecycle.ts`)
closes that for you: it points every `worktree.setup` hook's env at one shared
directory (`resolveWorktreesTurboCacheDir`, `packages/worktree/src/env.ts`:
`AGENTPROTO_WORKTREES_TURBO_CACHE_DIR` override > an already-exported
`TURBO_CACHE_DIR` > `~/.agentproto/turbo-cache`), so the `pnpm build` the setup
hook runs restores from cache instead of paying that cost, and
`agentproto worktree new`'s non-JSON output prints the resolved path so you can
`export TURBO_CACHE_DIR=...` the same value for builds you run manually, later,
in a plain shell (that injection covers only the setup run itself; a fresh
shell has no memory of it). CI shares the same artifacts over the remote cache
(`TURBO_API`/`TURBO_TEAM`/`TURBO_TOKEN`, see `.github/workflows/ci.yml`);
`TURBO_CACHE_DIR` is the local, offline, zero-credential equivalent, and for a
bare `git worktree add` worktree (no `worktree.setup` run at all), still export
it yourself.
