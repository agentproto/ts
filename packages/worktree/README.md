# @agentproto/worktree

AIP-14 TOOL contracts + a builtin AIP-30 PROVIDER for provisioning, gating,
and cleaning up a git worktree — the primitive a `@agentproto/workflow-runtime`
`AgentStep` binds its `cwd` to for a "launch an agent in a worktree" workflow.

## Tools

- **`worktree.provision`** — `git worktree add` a new worktree for `repoRoot`
  at `<repoRoot>/../_worktrees/<slug>` on branch `wt/<slug>`, cut from `base`
  (default `origin/main`). Before `depsCmd` runs: `linkPaths` are symlinked in,
  `writeFiles` are written, and `cloneGlobs` (e.g. `node_modules`) are cloned
  in — copy-on-write where the filesystem supports it, else a plain copy,
  never a symlink. Then `depsCmd` runs, then `copyGlobs` (e.g. gitignored
  local secrets) are copied from `repoRoot` into the worktree at the same
  relative path. Finally runs the base tree's `agentproto.json` **setup**
  hooks (unless `runSetup: false`). Returns `{ cwd, branch }`.
- **`worktree.run-gate`** — run a caller-provided command inside a directory
  and report pass/fail from its exit code.
- **`worktree.cleanup`** — stop the worktree's supervised services, run the
  base tree's **teardown** hooks (failures logged, never blocking), then
  `git worktree remove` (+ optional `git branch -D`).
- **`worktree.run-script`** — run a declared `scripts.<name>` command once
  inside a worktree, with the `AGENTPROTO_*` env injected.
- **`worktree.start-service` / `worktree.stop-service` / `worktree.list-services`**
  — start/stop/list the declared `type: "service"` scripts as supervised
  long-running children with allocated ports and a `*.localhost` proxy route.

The gate/provision/cleanup trio is agnostic: no hardcoded package manager, env
layout, or gate command — everything is an input.

## Session env file

Every worktree gets one env file OUTSIDE its working tree, in the worktree's
own git dir: `<git-dir>/agentproto/session.env` (`git rev-parse
--absolute-git-dir`; for a linked worktree that is `<main>/.git/worktrees/<name>`).
It is never committed, and dies with `git worktree remove`/`prune`.

`worktree.provision` creates the file empty before the setup hooks run and
hands every hook its path in `AGENTPROTO_SESSION_ENV_FILE`. A hook appends
lines to it, like GitHub Actions' `$GITHUB_ENV`. Every local session the
daemon then spawns with a cwd inside that worktree (any harness: claude-code,
codex, opencode, ...) gets the parsed vars merged into its child env.

Format: one var per line, `KEY=VALUE` or `export KEY=VALUE`; blank lines and
`#` comments ignored; VALUE keeps everything after the first `=` with ONE pair
of matching surrounding quotes stripped; later lines win. Reserved keys are
dropped: any `AGENTPROTO_*`, plus `PATH`, `HOME`, `NODE_OPTIONS`.

Precedence in a spawned session's env, lowest first: the ambient
`process.env`, then this file, then the caller's explicit `env`, then the
daemon's identity vars (`AGENTPROTO_SESSION_ID`, `AGENTPROTO_WORKSPACE_SLUG`),
which always win.

The motivating case, two lines:

```sh
echo 'pnpm_config_enable_global_virtual_store=true' >> "$AGENTPROTO_SESSION_ENV_FILE"
echo 'pnpm_config_virtual_store_dir=/path/to/store/links' >> "$AGENTPROTO_SESSION_ENV_FILE"
```

## `agentproto.json` — per-repo worktree lifecycle

Drop an `agentproto.json` at the repo root to declare how a fresh worktree is
set up, torn down, and what dev services it runs:

```json
{
  "worktree": {
    "setup": ["pnpm install", "cp \"$AGENTPROTO_SOURCE_CHECKOUT_PATH/.env\" .env"],
    "teardown": "rm -rf .cache",
    "depsCmd": "pnpm install --prefer-offline",
    "linkPaths": ["node_modules"]
  },
  "scripts": {
    "test": { "command": "pnpm test" },
    "web":  { "command": "pnpm dev --port $AGENTPROTO_PORT", "type": "service", "port": 3000 },
    "api":  { "command": "pnpm api --port $AGENTPROTO_PORT", "type": "service" }
  }
}
```

- **`worktree.setup` / `worktree.teardown`** — a single (multiline) shell
  string or an array of commands, run sequentially with the worktree as cwd.
  On the blocking provisioning path, a failing setup command **fails
  provisioning** with its captured output. With background daemon preparation
  (`agent_start({ worktree })` / `sourcesFirst`), the worktree and session
  start once sources are ready and the setup failure is reported on
  `worktreePreparation` instead of failing provisioning: `state.message` names
  the failing phase, `deps` stays `ready` once clone/deps/copy finished, and
  `typescript` is marked `failed` as the catch-all follow-up capability. A
  failing teardown command is
  logged but never blocks cleanup. Hooks run WITHOUT a TTY, so their env is
  explicitly non-interactive: `CI=true` and
  `npm_config_confirm_modules_purge=false` are set unless the environment
  already defines them (so `pnpm`/`npm` never abort on a confirmation prompt).
- **`worktree.depsCmd` / `worktree.linkPaths`** — declarative defaults for
  `worktree.provision`'s own `depsCmd`/`linkPaths` inputs (see above): a
  caller that provisions a worktree WITHOUT passing those inputs explicitly —
  e.g. `agentproto worktree new`, or a spawn-time worktree from
  `agent_start.worktree` — still gets them applied, sourced from here. An
  explicit tool input always wins over this default. Same `runSetup` gate,
  same trust model as `setup`/`teardown` — see the Security section below.
- **`scripts.<name>`** — `{ command, type?: "service", port? }`. Plain scripts
  run once (`worktree.run-script`); `type: "service"` scripts are supervised
  long-running processes (`worktree.start-service`).

### Security: config is read from the committed base tree

`agentproto.json` is **always** read via `git show <base>:agentproto.json` —
the committed tree of the base ref (default `origin/main`), never a worktree's
working tree. A feature branch or an agent editing files inside a worktree
therefore **cannot inject** setup/teardown hooks or service commands that run
on the host; only what a reviewer merged into the base branch executes.

## `<repoRoot>/.agentproto/worktree.json` — local, per-machine worktree defaults

`agentproto.json` is committed and shared by everyone who clones the repo, so
it can't hold anything host-specific — a pnpm store path, whether to clone
`node_modules` at all. `.agentproto/worktree.json` fills that gap: a LOCAL,
gitignored, host-owned file (same idea as `.agentproto/allowed-commands.json`)
that one machine can drop to declare its own worktree defaults, without
committing them:

```json
{
  "cloneGlobs": ["node_modules"],
  "linkPaths": ["../sibling-repo"],
  "copyGlobs": ["envs/**/.env.local"],
  "writeFiles": [
    { "path": "pnpm-workspace.yaml", "content": "\nvirtualStoreDir: /abs/path/.pnpm-vstores/{slug}\n", "mode": "append" }
  ],
  "depsCmd": "pnpm install --prefer-offline"
}
```

- **`cloneGlobs`** — glob patterns (relative to `repoRoot`) of gitignored
  dirs/files cloned into the worktree BEFORE `depsCmd` runs. Copy-on-write
  where the filesystem supports it (macOS APFS `cp -c`/clonefile, Linux `cp
  --reflink=auto`), falling back to a plain copy — never a symlink, so
  `depsCmd` can mutate the clone (e.g. `pnpm install` repairing it) without
  touching the source checkout. A directory match is cloned as a whole unit
  (e.g. `node_modules` costs one `readdir`, not a walk of everything inside
  it); `**` is not supported — name each path segment explicitly.
- **`writeFiles`' `path`/`content`** may use a literal `{slug}` placeholder,
  substituted with the worktree's own slug — e.g. pointing pnpm's
  `virtualStoreDir` at a distinct, collision-free directory per worktree
  (mirrors the real use case this shipped for: `demo-app`'s
  `infra/cli/src/commands/wt.ts` `defaultWriteFiles`).
- **`copyGlobs` / `linkPaths` / `depsCmd`** — same shape and semantics as the
  matching `worktree.provision` inputs / `agentproto.json` fields above.

**Disk usage: where worktrees and the pnpm store live.** Worktrees of a
dependency-heavy repo take gigabytes each. `worktrees.root` defaults to
`~/.agentproto/worktrees` (the system disk); change it with
`agentproto config set worktrees.root <dir>` or `AGENTPROTO_WORKTREES_ROOT`.
`agentproto worktree new` warns when the root is on the system disk and that
disk is short on space (under 50 GiB or 10% free).

pnpm can only hardlink or clone packages inside one volume; across volumes it
silently copies every package into every worktree. Setup hooks therefore run
with `npm_config_store_dir` pointing at one store per worktrees pool
(`<pool>/.pnpm-store`, same volume as the worktrees by construction;
this replaces a `store-dir` from pnpm's global config for those hooks; override with `AGENTPROTO_WORKTREES_PNPM_STORE_DIR`) and
`npm_config_package_import_method=clone-or-copy` (clone where the filesystem
supports it, copy only as a last resort). This applies to the setup hook's own
process; a manual `pnpm install` in a plain shell needs the same two
variables (or `storeDir` / `packageImportMethod` in `pnpm-workspace.yaml`).

Removing a worktree (`worktree rm`, `gc`, `worktree.cleanup`) also deletes its
own out-of-tree virtual store when its `pnpm-workspace.yaml` `virtualStoreDir`
(or `.npmrc` `virtual-store-dir`) names a directory outside the worktree that
carries the worktree's own name, then runs `pnpm store prune` on the pool's
shared store in the background, when `AGENTPROTO_WORKTREES_PNPM_STORE_PRUNE=1`
is set. The prune is opt-in: with clone or copy imports pnpm cannot see which
packages are still used, so a prune can drop most of the store (the next
install fetches again), and it can race with an install in another worktree.
The virtual store is only deleted when it is a real directory outside the
worktree, named like the worktree, that looks like a pnpm virtual store and
holds no `.git`.

**Precedence** (highest wins): an explicit `worktree.provision` tool input >
this local file > `agentproto.json`'s committed `worktree.depsCmd`/
`worktree.linkPaths` (`copyGlobs`/`cloneGlobs`/`writeFiles` have no committed
equivalent, so for those the chain stops at this file). Same `runSetup` gate
as the committed config.

**Security model**: unlike `agentproto.json`, this file is read straight off
disk (never `git show`) from `repoRoot` — the SOURCE checkout, never the
freshly created worktree, which starts with no copy of it (the directory is
gitignored repo-wide). There is nothing here for the committed-config
guarantee to defend against: a branch can't smuggle this file in, because it
can never be committed at all. The trust model is simply "whoever owns this
machine's filesystem" — same as `allowed-commands.json`.

Path-traversal guard: a `cloneGlobs` pattern that could resolve outside
`repoRoot` (a leading `/`, or any `..` segment) is rejected before any
filesystem access.

### Environment

Every hook, script, and service receives:

| Variable | Meaning |
| --- | --- |
| `AGENTPROTO_SOURCE_CHECKOUT_PATH` | Absolute path to the original repo checkout |
| `AGENTPROTO_WORKTREE_PATH` | Absolute path to the worktree directory |
| `AGENTPROTO_BRANCH_NAME` | The worktree's branch name |

Each **service** additionally receives its own `AGENTPROTO_PORT` and
`AGENTPROTO_URL` (its proxy URL), plus peer-discovery vars for every sibling
service in the same worktree: `AGENTPROTO_SERVICE_<NAME>_PORT` and
`AGENTPROTO_SERVICE_<NAME>_URL` (name upper-cased, non-alphanumerics → `_`).

### Services, ports, and the reverse proxy

- **Port allocation** — a service uses its declared `port` when free, else an
  OS-assigned ephemeral port. Ports are reserved up front for every declared
  service so peer discovery is complete.
- **Reverse proxy** — `ProxyTable` + `createProxyServer`/`startProxy` route
  `http://<script>--<branch-slug>--<repo-slug>.localhost:<proxy-port>` to a
  service's local port, with WebSocket upgrade passthrough. On the repo's
  default branch the branch label is dropped:
  `http://<script>--<repo-slug>.localhost:<proxy-port>`. Slugging lowercases,
  maps non-alphanumerics to `-`, collapses repeats, and trims. `*.localhost`
  resolves to `127.0.0.1` on modern systems, so no DNS setup is needed.

### `agentproto worktree` CLI

```
agentproto worktree ls      [--repo <dir>] [--json]
agentproto worktree archive <path> [--base <ref>] [--keep-branch] [--json]
```

`ls` lists the repo's git worktrees; `archive` stops a worktree's services,
runs its teardown hooks, and removes it (deleting the branch unless
`--keep-branch`).

## Provisioning concurrency (daemon-wide queue)

`worktree.provision` runs its heavy phases (`cloneGlobs`, `depsCmd`,
`copyGlobs`, `setup` hooks) through `provisionScheduler`, a process-wide FIFO
queue with a cap (default 2; `0` = unlimited). One slot covers the whole heavy
segment of one provisioning, so a single spawn never interleaves with itself.
`git worktree add` and the cheap prep (`linkPaths`, `writeFiles`) run before
the queue and are never throttled.

```ts
import { provisionScheduler, parseProvisionLimits, runWithProvisionContext } from "@agentproto/worktree"

provisionScheduler.configure(parseProvisionLimits(config.worktrees))

await runWithProvisionContext(
  { callerKey: parentSessionId, signal, onProgress: p => log(p) },
  () => runTool({ tool: provisionWorktreeTool, candidates, input }),
)
```

- **Fairness.** FIFO, with the caller holding the fewest running slots going
  first, so one orchestrator's burst cannot starve another caller.
- **Cancellation.** Aborting `signal` drops a queued entry, or kills a running
  phase's whole process group (SIGTERM, then SIGKILL after 5s), and rejects
  with `ProvisionCancelledError`. A cancelled provisioning removes its
  half-made worktree and branch; a plain failure keeps the worktree.
- **Progress.** `onProgress` receives `queued` (with `position`), `started`,
  `phase` and `done` (`ok`, `failed` or `cancelled`).
- **Config.** `worktrees.provisionConcurrency`,
  `worktrees.provisionConcurrencyByRepo`, `worktrees.provisionLoadFactor` in
  `~/.agentproto/config.json`; env `AGENTPROTO_WORKTREES_PROVISION_CONCURRENCY`
  wins. See the CLI docs for the full table.
- **Scope.** The queue is per process. The daemon owns the shared one;
  `agentproto worktree new` has its own instance.

## `worktreeAgentWorkflow`

This package also exports the `RuntimeWorkflow` def that chains the three
tools above around an `AgentStep`: provision → agent (`cwd` bound to the
provisioned worktree) → gate → on pass, human approval → cleanup. On gate
failure the worktree is left in place for inspection.

## `worktree-agent` CLI

A `bin` runs that workflow end-to-end against a real agentproto daemon (the
coding agent is a real, supervisable `agent_start` session — not a bare
subprocess):

```
worktree-agent run \
  --repo <abs repo root> --slug <id> --task "<prompt>" --gate "<check cmd>" \
  [--base origin/main] [--harness claude-code] [--deps-cmd "pnpm install --prefer-offline"] \
  [--copy-glob <glob>]... [--no-cleanup] [--yes]
```

It connects to the daemon's MCP endpoint (`http://127.0.0.1:18790/mcp`, or
`AGENTPROTO_MCP_URL`) and fails loudly if it can't reach one. The approval
step reads a y/n answer from `/dev/tty`; `--yes` auto-approves, and a
non-interactive run (no TTY) defaults to NOT approving — the worktree is left
in place rather than silently cleaned up.

## `worktree-gc` routine (AIP-41, opt-in)

`routines/worktree-gc/ROUTINE.md` is a reference AIP-41 routine that reaps
merged worktrees on a schedule, so a long-running workspace doesn't accumulate
stale `_worktrees/*` trees and dead `wt/*` branches. It fires the `worktree_gc`
tool (the daemon's MCP/HTTP surface over `planGc` / `applyGc` in `src/gc.ts`)
with `apply: true`, `salvageDirty: false`, `wait: true` on a daily cron (`0 4 * * *`, UTC).
`wait: true` makes the cron run block for the real outcomes; without it a big
repo outlasts the tool's 25 s default `waitMs`, the run records a bare jobId
as success, and a failed apply never reaches `on_failure`.

**It ships disabled (`enabled: false`)** — it registers but never fires until
you turn it on. To activate it in a workspace:

1. Copy `routines/worktree-gc/` to the workspace's routine library at
   `<workspace>/.routines/worktree-gc/ROUTINE.md` (the path
   `@agentproto/routine`'s `routineSpec.pathOf` expects).
2. Set `enabled: true` in the frontmatter. To pin a specific repo, add
   `repoRoot: <abs path>` or `workspaceSlug: <slug>` to `target.inputs`;
   otherwise the daemon resolves the repo from the **active workspace**.
3. Reload routines so the daemon registers the schedule.

The safety invariants are enforced by the engine and cannot be weakened by the
routine: reclaim is **merge-gated** (integration ∈ {merged, fresh} **and** the
tree is clean) **except** for a narrow dep-bump exemption: a clean `unpushed`
worktree whose commits are all mechanical dependency bumps (`chore(deps)` /
`fix(deps)` subjects and a diff touching only lockfiles + `package.json`) is
also promoted to `reclaim`. An **open** PR or live-session worktree is always
**held**, and a **dirty** integrated worktree is only ever archived — never
discarded — and only when `salvageDirty` is `true`.

Every kept worktree says why, in the plan and in the apply outcomes
(`heldBecause`): `live-session-cwd` or `live-session`, `canary-branch`,
`locked`, `recent-activity`, `uncommitted-changes`, `ignored-files`, `open-pr`,
`commits-beyond-merged-pr`, `pr-closed-unmerged`, `unmerged-commits`,
`detached-head`, `classify-failed` or `unknown`. To keep a worktree on purpose,
run `git worktree lock --reason "<why>" <path>`: gc holds it as `locked`, with
your reason, until `git worktree unlock <path>`.

## Worktree gc rules (layered)

`agentproto worktree gc`, the `worktree_gc` tool and `POST /worktrees/gc` resolve their rules from three layers, merged in order:

1. built-in defaults (`DEFAULT_GC_IGNORED_ARTIFACTS`);
2. host-level `$AGENTPROTO_HOME/gc-rules.json` (default `~/.agentproto/gc-rules.json`);
3. the workspace's `worktree.gc` in `agentproto.json` (read from the committed base ref).

```json
{ "worktree": { "gc": {
  "ignoredArtifacts": [".pnpm-vstores", "envs/**/.env.local"],
  "minIdleHours": 48,
  "mergedIdleHours": 2
} } }
```

- `ignoredArtifacts` is additive across layers; set `replaceIgnoredArtifacts: true` to start from that layer's list instead. Entries are basenames (`dist`, `*.log`) or relative path globs (`*` within a segment, `**` across segments).
- Machine-local files (`.env*`, `*.local.json`) are never lost, even when declared here: before a removal, each one that differs from the main checkout's copy is saved to `~/.agentproto/worktree-salvage/<repo>/local-files/` (private, one file per distinct content, `index.jsonl` says where each came from). If the backup fails, the worktree stays. `node_modules` and tool caches are not searched.
- `minIdleHours` (last layer wins): a worktree is only removed once its last commit and its tracked/untracked files are all older than this. The git index, `.git` and anything a fetch touches never count.
- `mergedIdleHours` (only with `minIdleHours`): a shorter window for a finished worktree, meaning its PR is merged, its tree is clean and the daemon knows of no session in it. Unpushed commits, uncommitted files and open PRs still wait for `minIdleHours`, then stay held. It never lengthens the wait, and a higher layer that sets `minIdleHours` or `activeMinutes` alone clears it.
- `activeMinutes` is the legacy index-mtime guard; an explicit per-call value overrides the layered idle window. Explicit per-call `ignoredArtifacts` replace the layers.
