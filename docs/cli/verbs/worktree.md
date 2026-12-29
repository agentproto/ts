# `agentproto worktree`

```text
agentproto worktree ls      [--repo <dir>] [--status] [--json]
agentproto worktree new     <slug> [--repo <dir>] [--base <ref>] [--branch <name>]
                                   [--root <dir>] [--no-setup] [--json]
agentproto worktree rm      <path> [--repo <dir>] [--base <ref>] [--keep-branch] [--force]
                                   [--discard-untracked] [--discard-modified] [--json]
agentproto worktree archive <path> [--repo <dir>] [--base <ref>] [--keep-branch] [--force] [--json]
agentproto worktree gc      [--repo <dir>] [--apply] [--salvage-dirty]
                                   [--include-detached] [--noise <path,...>]
                                   [--active-minutes <n>] [--json]
agentproto worktree wait    --for deps|typescript [--timeout-ms <ms>]
```

Create, inspect, and tear down git worktrees. A pure local shell over
`@agentproto/worktree` — no daemon required.

`new` provisions under a single `worktrees.root` so worktrees stop sprawling
across hand-picked parents. `rm`, `archive`, and `gc` are deliberately
root-agnostic on the other side: they take an explicit `<path>` and derive
everything from that path's own git metadata, so they can also tear down
worktrees `new` didn't create.

## `worktrees.root`

Resolved with the same precedence as every other knob (flag > env > config >
default):

| Source | |
|--------|--|
| `--root <dir>` | flag on `new` |
| `AGENTPROTO_WORKTREES_ROOT` | env |
| `worktrees.root` | `~/.agentproto/config.json` |
| `~/.agentproto/worktrees` | default |

## Subverbs

### `ls`

Lists the repo's worktrees. The plain form parses `git worktree list
--porcelain` — a fast local path, no forge round-trip.

| Flag | Default | Description |
|------|---------|-------------|
| `--repo <dir>` | cwd | Any dir inside the repo; the main repo root is derived from it. |
| `--status` | `false` | Run the status engine per entry — adds tree/integration/liveness axes, provenance, and a reclaim/salvage/hold class. Needs `gh`/`GITHUB_TOKEN` (memoised in `~/.agentproto/worktree-verdicts.json`). |
| `--json` | `false` | Emit the entries as JSON. |

With `--status`, each entry also carries `shallowSource` (`true` when the source
checkout is a shallow clone) and the table's `SOURCE` column prints `shallow`
or `full`.

### `new <slug>`

Creates a worktree at `<worktrees.root>/<repoName>/<slug>` and writes a
creation-provenance marker into its private gitdir.

| Flag | Default | Description |
|------|---------|-------------|
| `--repo <dir>` | cwd | Repo to cut the worktree from. |
| `--base <ref>` | `origin/main` | Ref the branch is cut from. |
| `--branch <name>` | `wt/<slug>` | Branch to create. |
| `--root <dir>` | *(see above)* | Override `worktrees.root` for this run. |
| `--no-setup` | `false` | Skip the repo's declarative lifecycle entirely — `agentproto.json`'s setup hooks and `worktree.depsCmd`/`worktree.linkPaths` defaults, and the local, gitignored `<repo>/.agentproto/worktree.json`'s `sourcesFirst`/`depsCmd`/`linkPaths`/`copyGlobs`/`cloneGlobs`/`writeFiles` defaults. |
| `--json` | `false` | Emit the provisioned descriptor as JSON. |

### `rm <path>`

The honest plain-destructive verb. Stops the worktree's services, runs its
committed teardown hooks, then removes it — and **refuses a dirty tree** unless
the flag matching the class of change present authorizes it.

| Flag | Default | Description |
|------|---------|-------------|
| `--repo <dir>` | *(from `<path>`)* | Repo that owns the worktree. |
| `--base <ref>` | `origin/main` | Ref whose committed teardown hooks run. |
| `--keep-branch` | `false` | Always keep the branch. Without it the branch is deleted only when its tip is proven merged into base (the [`branch gc`](./branch.md) ladder); an unmerged branch is kept and the output says so. |
| `--force` | `false` | Delete the branch even when it is not proven merged. |
| `--discard-untracked` | `false` | Authorize discarding unignored untracked files. |
| `--discard-modified` | `false` | Authorize discarding modified tracked files. |
| `--json` | `false` | Emit `{"removed":path,"branch":str\|null}` as JSON. |

### `archive <path>`

Salvage-then-remove. Snapshots the worktree's uncommitted state to
`~/.agentproto/worktree-salvage/` (a `changes.patch`, a copy of every untracked
file, and a `MANIFEST.json`) **before** running the same removal as `rm` with
both discard flags granted — so nothing still on disk is lost. If the salvage
step fails, nothing is removed.

The snapshot covers **uncommitted** state only. Committed work lives on the
branch, which `archive` keeps unless its tip is proven merged into base (or
`--force` is given). The decision, with its reason and the number of commits
present on no remote, is printed and recorded in `MANIFEST.json` as
`branchDecision` (written before the removal runs, so it is the intended
outcome). A detached HEAD has no branch to keep; only its `tipSha` is recorded.

| Flag | Default | Description |
|------|---------|-------------|
| `--repo <dir>` | *(from `<path>`)* | Repo that owns the worktree. |
| `--base <ref>` | `origin/main` | Ref whose committed teardown hooks run. |
| `--keep-branch` | `false` | Always keep the branch (see above for the default). |
| `--force` | `false` | Delete the branch even when it is not proven merged. |
| `--json` | `false` | Emit `{"archived":path,"branch":…,"salvageDir":path,"branchDecision":…}` as JSON. |

### `gc`

Classifies every linked worktree, then prints the plan. **Dry run by default —
nothing is touched without `--apply`.**

| Class | Definition | `--apply` does |
|-------|-----------|----------------|
| `reclaim` | `(merged or fresh) + clean + idle`, **or** a clean `unpushed` worktree whose only commits are mechanical dependency bumps (`chore(deps)` / `fix(deps)` subjects and the diff touches only lockfiles + `package.json`), **or** a clean, idle worktree whose branch content is provably in base by the [`branch gc`](./branch.md) ladder (squash-, patch- or content-merged — never for an open PR or an offline forge), **or** an integrated, idle worktree whose dirty paths provably carry no work (reason `dirty-no-work`: an emptied checkout, only turbo's managed `AGENTS.md` block, or changes byte-identical to base) | Removes it (plain, non-force `git worktree remove` — refuses if the tree turned dirty since the plan was made) and deletes its branch. For `dirty-no-work`, restores exactly the proven paths first (`git checkout HEAD --` / unlink). |
| `salvage` | merged + dirty, where the dirt is not provably work-free, and not written to in the last 15 minutes | Nothing, unless `--salvage-dirty` — then archives it (snapshot, then remove). |
| `hold` | everything else, including a fresh or merged branch with uncommitted work that is not provably work-free, and any worktree whose own git index was written within the last `--active-minutes` (recent activity — someone is working in it) | **Never touched**, with or without flags. |

| Flag | Default | Description |
|------|---------|-------------|
| `--repo <dir>` | cwd | Repo to sweep. |
| `--apply` | `false` | Execute the plan instead of printing it. |
| `--salvage-dirty` | `false` | Also archive salvage-class worktrees. |
| `--include-detached` | `false` | Accepted for compatibility; no longer widens anything. A clean, idle detached worktree is reclaimed by default, but only when its HEAD is proven in base (ancestor, squash, patch, or the head of a merged PR); otherwise it holds. |
| `--noise <path,...>` | `.opencode/package-lock.json` | Worktree-relative paths whose dirt is known noise: a worktree dirty only on these counts as clean, and removal restores them before a plain non-force remove. `--noise ""` disables. |
| `--active-minutes <n>` | `60` | Recent-activity window in minutes: a worktree whose own git index mtime is younger than this holds with reason `recent-activity` instead of reclaiming/salvaging. `0` disables the guard. |
| `--json` | `false` | Emit the plan (or the outcomes, with `--apply`) as JSON. |

Between plan and apply, each entry is re-checked: one that reclassified,
became recently active, or vanished is aborted rather than acted on stale.
Before a removal, machine-local files (`.env*`, `*.local.json`) that differ
from the main checkout are backed up under
`~/.agentproto/worktree-salvage/<repo>/local-files/`; if the backup fails the
worktree is kept.

### `wait`

Blocks until a worktree's background preparation (the phased
[`sourcesFirst`](#phased-provisioning-from-sources-sourcesfirst) recipe or the
regular daemon provisioning that runs after sources are ready) reaches a
capability, for a script that needs that capability before it runs. Run it
**inside** the worktree: it reads the preparation record in that worktree's own
git dir. It needs no daemon.

| Flag | Default | Description |
|------|---------|-------------|
| `--for deps\|typescript` | *(required)* | Capability to wait for. |
| `--timeout-ms <ms>` | `1800000` (30 min) | Give up after this long. |

Exit `0` once the capability is `ready`; `1` when preparation `failed` or was
`cancelled`, when it was interrupted (its owner process is gone), when no
preparation is recorded for the worktree, or on timeout; `2` on a usage error.

```bash
cd ~/.agentproto/worktrees/myrepo/my-feature
agentproto worktree wait --for deps && pnpm test
```

## Examples

```bash
# What's out there, and what shape is it in
agentproto worktree ls
agentproto worktree ls --status

# Cut a worktree for a branch off origin/main
agentproto worktree new my-feature
agentproto worktree new hotfix --base origin/release --branch fix/urgent

# Tear one down (refuses if dirty)
agentproto worktree rm ~/.agentproto/worktrees/myrepo/my-feature

# Keep the uncommitted work, then remove
agentproto worktree archive ~/.agentproto/worktrees/myrepo/my-feature

# Sweep: look first, then act
agentproto worktree gc
agentproto worktree gc --apply --salvage-dirty
```

## Phased provisioning from sources (`sourcesFirst`)

A host can let a worktree's session start as soon as the **source checkout** is
in place, while dependencies and TypeScript outputs prepare in the background.
It is declared in the same local, gitignored `<repo>/.agentproto/worktree.json`
as the other worktree lifecycle defaults:

```json
{
  "sourcesFirst": {
    "adapters": ["claude-code", "codex"],
    "sourcesCmd": "pnpm install --frozen-lockfile --ignore-scripts",
    "depsCmd": "pnpm install --frozen-lockfile",
    "typescriptCmd": "pnpm -r build"
  }
}
```

- `adapters` (required, at least one) lists the adapters whose sessions opt in;
  a spawn from any other adapter provisions the regular way.
- `sourcesCmd` runs before the session starts; once it succeeds the session is
  `running` while `depsCmd` and then `typescriptCmd` run in order in the
  background.
- `replaceSetup: true` runs these phases instead of the repo's committed
  `worktree.setup` hooks. Without it a repo that commits setup hooks keeps the
  regular path, and sources-first is likewise ignored (with a notice in the
  setup output) when `depsCmd` or `cloneGlobs` are also configured.
- The session descriptor carries `worktreePreparation` with `sources`, `deps`
  and `typescript` as `queued` / `running` / `ready` / `failed` / `cancelled`
  (`sources` is `ready` once the session exists); `agentproto worktree wait`
  blocks a dependent command until one is ready.
- Regular daemon provisioning (without `sourcesFirst`) uses the same
  background mechanism: the worktree is returned as soon as its sources are
  ready, and `depsCmd` / `worktree.setup` hooks / clone/copy phases keep
  running under `worktreePreparation`. `deps` flips to `ready` once
  clone/deps/copy are done, before `worktree.setup` hooks run, so `worktree
  wait --for deps` does not block on setup hooks. A dependency-installation
  failure no longer fails provisioning: the session can start, `state.deps`
  becomes `failed`, `state.sources` stays `ready`, and `state.message`
  explains the failure and the next step (push the branch and read CI, or
  retry the install in the worktree). A failing `worktree.setup` hook leaves
  `deps: ready`, marks `typescript: failed` as the catch-all follow-up
  capability (there is no dedicated `setup` field), and names `worktree.setup`
  in `state.message`; clone/copy failures are attributed to their own phase.
  A config declaring only `worktree.setup` still works this way.

Provisioning from a **shallow source checkout** still completes, but warns that
local clones from it get no shared objects and no history, naming the checkout
and the fix (`git -C "<repoRoot>" fetch --unshallow`). The warning goes to
stderr, the provisioning output (`[worktree] …`), and the setup log when one is
configured.

## Spawning an agent straight into a worktree

`agent_start` takes a `worktree` field so a spawn isolates itself without a
separate `worktree new` first: `worktree: true` provisions one (branch
`wt/<slug>` cut from `origin/main`, slug auto-minted from the session label)
and lands the session in it; `worktree: { slug, base }` pins either.
Provisioning (`git worktree add` plus the repo's own setup hooks, which can
run minutes) now returns immediately by default — the session descriptor
comes back right away with status `"starting"`, and the resolved `cwd` is
backfilled once the tree is ready. Poll the session's status: it flips to
`"running"` on success, or `"error"` with a readable `lastError` on failure —
it never sits in `"starting"` forever. Pass `worktree: { async: false }` for
the old blocking contract (wait for the tree before `agent_start` returns);
`wait: true` falls back to that same synchronous path automatically (there's
no first-turn output to block on otherwise), and combining `wait: true` with
an *explicit* `async: true` is rejected outright. It bites only for a **root**
spawn whose cwd is inside a git repo — a spawn made through an orchestrator
inherits its parent's tree, and a cwd outside any repo spawns plain.

The daemon can force the behaviour with `worktrees.isolation` in
`~/.agentproto/config.json` (or `AGENTPROTO_WORKTREES_ISOLATION`): `always`
isolates every root spawn, `never` turns it off (and rejects an explicit
`worktree`), `on-request` (default) honours the field. The provisioned tree is
**not** auto-removed on session exit — it holds the agent's work; reclaim it
with `rm` / `archive` / `gc` above.

### Provisioning concurrency

The heavy part of provisioning (`depsCmd`, `cloneGlobs`/`copyGlobs`, and the
`worktree.setup` hooks) is throttled by a daemon-wide scheduler, so a burst of
`agent_start({worktree})` spawns can no longer run five `pnpm install`s against
one store at once. At most `worktrees.provisionConcurrency` (default `2`, `0` =
unlimited; env `AGENTPROTO_WORKTREES_PROVISION_CONCURRENCY`) heavy segments run
at a time; the rest queue FIFO, fair across callers (a parent that already
holds a slot goes behind one that holds none). `git worktree add` and other
cheap steps are never queued, and a provisioning with no heavy phase skips the
queue entirely. See [config-schema](../reference/config-schema.md#worktrees-object)
for `provisionConcurrencyByRepo` and the optional `provisionLoadFactor` load
guard. If a guarded command waits for command-guard admission, provisioning
releases its scheduler slot for the wait and re-acquires one before the guarded
command actually runs, so a saturated host does not turn the queue into
head-of-line blocking.

While a spawn waits, `agentproto sessions` shows `starting queued #2`, and
`agent_sessions_list` / `session_list` carry
`provisioning: { state: "queued" | "running", position, phase, startedAt }`.
The daemon also emits `session:provisioning` events (`queued`, `started`,
`phase`, `done`).

Killing a `starting` session cancels its provisioning: a queued entry is
dropped, and a running install has its whole process tree terminated (SIGTERM
to the process group, SIGKILL after a grace period), so no orphaned `pnpm`
survives. A cancelled provisioning removes the half-made worktree and branch;
a provisioning that merely fails keeps its worktree for inspection, as before.

### Boot timeouts and setup output

A hung or very slow `worktree.setup` / `depsCmd` can no longer leave a session
in `starting` forever with nothing to read. Once the spawn holds its slot (queue
wait does not count), two bounds apply to the heavy segment:

- **Stall**: no output for `stallTimeoutMs` (default `120000`, 2 min). Output
  from the hook resets the clock, so a 13-minute install that keeps printing
  is fine.
- **Hard cap**: `maxMs` (default `1800000`, 30 min) for the whole segment,
  output or not.

When a bound trips, the hook's whole process tree is killed (SIGTERM to the
process group, SIGKILL after a grace period) and the session ends in `error`
with a reason naming the phase, the elapsed time and the last 20 output lines
(also in `lastError`). The worktree is kept for inspection, like any failed
setup. `0` disables a bound. Set them per spawn with
`agent_start({ worktree: { slug, stallTimeoutMs, maxMs } })`, or daemon-wide
with `worktrees.provisionStallTimeoutMs` / `worktrees.provisionMaxMs` (env
`AGENTPROTO_WORKTREES_PROVISION_STALL_TIMEOUT_MS` /
`AGENTPROTO_WORKTREES_PROVISION_MAX_MS`); per-spawn beats env beats config
beats the default.

While provisioning runs, the hook's stdout/stderr is streamed into the
starting session's output (`agent_output`, lines prefixed `[setup]` /
`[deps]`, with `── provisioning: phase X ──` banners), and `daemon.log` gets
a `[worktree]` line for each start, phase change and failure.

Two limits: the queue lives in the daemon, so `agentproto worktree new` (its
own short-lived process) throttles only against itself, not against the
daemon's spawns; and the synchronous `agent_start` path (`worktree: { async:
false }` or `wait: true`) is throttled and emits events but has no session row
yet, so it shows no `provisioning` field and cannot be cancelled mid-provision.

## See also

- [`workspace.md`](./workspace.md) — registering workspaces the daemon binds sessions to
- [`sessions.md`](./sessions.md) — `--cwd` a session into a worktree
- [`reference/config-schema.md`](../reference/config-schema.md#worktrees-object) — the `worktrees.isolation` policy knob
