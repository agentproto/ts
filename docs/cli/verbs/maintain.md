# `agentproto maintain`

```text
agentproto maintain [--repo <dir>]... [--all] [--apply-merged] [--apply-reviewed] [--resolve-leftovers] [--max-draft-prs <n>] [--review-preset <name>] [--review-model-small <id>] [--review-model-large <id>] [--review-profile <name>] [--max-reviews <n>] [--worktrees-root <dir>]... [--wait] [--json]
```

Convenience shortcut over `agentproto workflow run-file` for the built-in
[`repo-maintenance` app](../../../packages/apps/repo-maintenance/README.md)'s
`maintain` workflow. **Needs a running daemon** (`agentproto serve`) — unlike
[`branch gc`](./branch.md) and [`worktree gc`](./worktree.md), the workflow's
review step spawns real agent sessions.

One run:

1. Plans `worktree_gc`, `branch_gc`, and `sandbox_checkpoint_gc` (dry run —
   nothing is touched; the checkpoint plan classifies the stale
   `agentproto-checkpoint/*` refs a dead sandbox left on the remote as
   safe / keep / unknown).
2. Fans a reviewer agent out over the unmerged branch candidates with no
   stored verdict yet — at most `maxReviews` (`--max-reviews`, default 40)
   per run, newest
   tip first, so daily runs walk a large backlog — one turn per unique tip
   sha: a small model when the candidate's residual is 3 files or fewer, a
   large model otherwise. Each turn records a verdict via
   `branch_gc_verdict` — recording a verdict never deletes anything. A turn
   that ends without a stored verdict gets one same-session re-prompt, then
   one large-model retry. A reviewer model role's configured `profile` and
   `route` ride the spawn too (`access.profileRef` / `route`), so an
   `opencode-go/...` reviewer can bill a named profile instead of ambient
   auth.
   Branches held only because they're checked out in a linked worktree
   join the queue too, when that worktree is idle (no live session), clean,
   has no open PR, and its tip is at least 3 days old. Otherwise
   `worktree gc` and `branch gc` would each hold them forever. The report
   lists each such worktree's verdict, plus the `agentproto worktree rm`
   command when the reviewer agreed nothing of value is lost. Removal stays
   manual. The workflow input `reviewHeldWorktrees: false` turns this off.
3. Re-plans `branch_gc` to confirm every candidate got a verdict, and
   reports any gap, the verdict tally, and a next action for every `salvage` verdict: `pr-candidate` (fresh verdict: proposed PR title and clean/conflict merge status against base) or `stale-salvage` (older than `salvageStaleDays`, default 14). A salvage tip is re-reviewed once when base gained more than `salvageRereviewMoved` (default 100) commits since its verdict. Report only: no PR is opened, nothing is deleted.
4. With `--apply-merged`: applies `branch_gc` (reclaim-class only by
   default), `worktree_gc`, and `sandbox_checkpoint_gc` (stale checkpoint
   refs; the engine re-plans and re-classifies every ref immediately before
   deleting it). Adding `--apply-reviewed` runs the branch apply
   with `includeReviewed: true`, so a `review`-class branch whose stored
   verdict agreed for the same tip is reclaimed too. `branch_gc` still
   enforces its deterministic line-coverage guard (default 95%): an approval
   below it is refused (`refused-guard`) unless the
   [verified-pr pass](./branch.md#verified-pr-pass) proves it (a superseded
   verdict whose cited PR the forge confirms merged into base, with every
   uncovered file explained by that PR, a changeset, a later move on base or
   the dep-bump per-file rules), or the
   [dep-bump pass](./branch.md#dep-bump-pass) does (every added line is a
   lockfile, changeset, dependency spec, `version` or `packageManager` pin
   base already has at least as new), or the
   [history-covered pass](./branch.md#history-covered-pass) does (every line
   missing from base's tip was once added to the same path in base's history,
   and nothing base still has is deleted).
   Tips that pass are listed in "Auto-passed by verified-pr" (branch, PR, why,
   for example `uncovered files: 1 touched by #2143, 1 manifest-proven`),
   "Auto-passed by dep-bump" (branch, lines checked) and "Auto-passed by
   history-covered" (branch, lines found, base commits);
   `--require-operator-below-guard` turns all three passes off. The rest are listed in the report's "Human decision queue",
   each row ending with the reason the pass refused it. That queue is never
   capped: every refused tip is listed
   once (a branch and its remote twin share one line, with the ref kinds and
   the sha), lowest coverage first, each row with its line coverage, stored
   verdict, PR state (by head branch name from the forge's bulk PR lists,
   `unknown` only when the forge gave no answer) and the reviewer's one-line
   reason. Below the rows is ONE `agentproto branch gc approve <sha>...
   --by <your name>` command covering every queued tip, one sha per line
   with the flags last, so deleting a line drops that tip
   (see [`branch gc approve`](./branch.md#gc-approve)). Other lists in the report stop at 20 names and say where the
   full list is in the run output. Without `--apply-reviewed`,
   a `review`-class branch is never reclaimed.
5. Reports a markdown summary.

Verdicts are recorded with `branch_gc_verdict`. A reviewer verdict under the
line-coverage guard is refused by `branch_gc`; an operator approval for the
same tip sha (`agentproto branch gc approve`, which copies the stored verdict
and adds an `operator: { by, note? }` block) is
the human exit from that queue and lets `includeReviewed` reclaim it despite
the guard (the plan shows `verdictGuard: bypassed by operator <by>`). The
maintain workflow applies with `includeReviewed: $input.applyReviewed` —
false unless `--apply-reviewed` is passed (with `--apply-merged`), so by
default it records and reports verdicts but never deletes a `review`-class
branch.

| Flag | Default | Description |
|------|---------|-------------|
| `--repo <dir>` | cwd | Any dir inside the repo. **Repeatable** — pass multiple `--repo` flags to target specific repos. Combined with `--all` to supplement discovered repos. |
| `--all` | `false` | Run once per repo: every registered workspace that is a repo root (`agentproto workspace add`, unless config `maintain.workspaces` is `false`), every main repo that owns a worktree under the worktrees root (unless config `maintain.discover` is `false`), plus config `maintain.repos`, minus config `maintain.exclude`, plus any `--repo` dirs, keeping one checkout per `origin` (see [Clones of one remote](#clones-of-one-remote)). Prints the resolved repo list first (and the excluded and skipped clones); exits `1` if any run fails. See [User config](#user-config-maintain). |
| `--worktrees-root <dir>` | none | With `--all`: also scan this dir for worktrees, in addition to the configured worktrees root. **Repeatable.** A dir holds worktrees directly (`<dir>/<slug>`) or in buckets (`<dir>/<repo>/<slug>`); main checkouts inside it are skipped. Use it for pools outside the root (e.g. a repo's `_worktrees/`), or set them once in config `worktrees.extraRoots`; the flag adds to that list. |
| `--apply-merged` | `false` | Apply (reclaim-class only) after review. When used with `--all`, applies to every repo. |
| `--apply-reviewed` | `false` | With `--apply-merged`, also reclaim `review`-class branches whose stored verdict agreed (`includeReviewed: true`). `branch_gc` refuses approvals below its line-coverage guard (default 95%) unless its verified-pr pass proves them, and reports them; ignored without `--apply-merged`. |
| `--require-operator-below-guard` | `false` | Workflow input `requireOperatorBelowGuard`: turn the verified-pr, dep-bump and history-covered passes off, so below the guard only an operator approval reclaims. |
| `--resolve-leftovers` | `false` | With `--apply-merged`, settle work left by stopped sessions, once quiet long enough: 1 h after its last session was marked completed, 6 h after it was stopped, 24 h if it may resume or its parent is still open, 48 h when no session is known. The repo's `gc.minIdleHours` replaces these when set. Uncommitted changes and detached commits are committed on a branch, locally, for the next run's review; a `salvage` tip is pushed, opened as a draft PR and its worktree removed, branch kept. Never pushes a possible secret, nor unpushed work to a public repo. Doubtful cases are untouched and listed under "Needs your answer". Workflow input `resolveLeftovers`. |
| `--max-draft-prs <n>` | `5` | With `--resolve-leftovers`, most draft PRs opened per repo and run (workflow input `maxDraftPrs`); the rest wait for the next run. |
| `--review-preset <name>` | config `maintain.reviewPreset`, else daemon `modelRolePreset` | Reviewer model set for this run: `opus`, `sonnet`, `haiku`, `go-free`, `free-sonnet` (see [`modelRolePreset`](../reference/config-schema.md#modelrolepreset-string)). Each reviewer spawns on the adapter its model needs, so `go-free` runs on opencode. |
| `--review-model-small <id>`, `--review-model-large <id>` | none | Reviewer model for the small-residual / large-residual (and retry) reviewer this run. Passed as the workflow's `reviewModelSmall` / `reviewModelLarge`, the `input` layer of the model roles: it wins over a repo's `agentproto.json` `models` pin, the daemon config `models` and `--review-preset`. See [Reviewer models](#reviewer-models-presets-and-repo-pins). |
| `--review-profile <name>` | none | Named auth profile the reviewers given by `--review-model-small` / `--review-model-large` bill (`reviewProfileSmall` / `reviewProfileLarge`). Alone (no model flag) it exits `2`. |
| `--max-reviews <n>` | config `maintain.maxReviews`, else workflow `maxReviews` (`40`) | Cap how many unmerged branches this run sends to a reviewer (newest tip first). Must be a positive integer, else exit `2` before any daemon contact. Branches with a stored verdict are never re-reviewed, so repeated runs walk the backlog. |
| `--wait` | `false` | Block until each run ends, then print its markdown report. Exit `0` when all done, `1` when any failed or was cancelled. |
| `--json` | `false` | Print the raw `workflow_run_file` reply (with `--wait`: the finished run records, one per repo). |

## Reviewer models: presets and repo pins

The reviewer models are the `review.small` and `review.large` model roles,
resolved per run with this precedence, highest first: `input` (the run's
`reviewModelSmall` / `reviewModelLarge`) > `workspace` (the repo's
`agentproto.json` `models`) > `daemon` (`~/.agentproto/config.json` `models`)
> `preset` (`--review-preset`, `maintain.reviewPreset`, else the daemon's
`modelRolePreset`) > built-in default.

So a repo that pins `review.small` in its own `agentproto.json` keeps that
model even when you ask for `--review-preset sonnet`. That is no longer
silent:

- the CLI prints one line per masked role before starting the run (role,
  model kept, source, the preset's model);
- `maintain_run` returns `presetShadowed: [{ role, preset, presetModel,
  model, source }]` on that repo's entry;
- the run's report opens with a "Reviewer preset `sonnet` masked for N
  role(s)" block listing the same.

To force a model past the pin for one run, use `--review-model-small` /
`--review-model-large` (CLI) or `models` (`maintain_run`): that is the
`input` layer, so nothing is masked any more. Only a preset asked for on the
run (flag, `reviewPreset`, or `maintain.reviewPreset`) is reported; the
daemon's own `modelRolePreset` losing to a repo pin is the documented order.

## Concurrency

Every maintain run is started in the workflow runner's `maintain`
concurrency group. At most `maintain.concurrency` (default `2`) execute at
once, across every caller (`agentproto maintain`, `maintain_run`, a
routine). The others are created at once, so their `runId` comes back
immediately, with status `queued`: no step has run, no reviewer is spawned.
They start oldest first as running ones end. `agentproto workflow status`
shows `queued` until then; `workflow_cancel` drops a queued run without
starting it. A daemon restart fails a run that was still queued
(`host-interrupted`, "queued run dropped by daemon restart before it
started"), since the queue lives in memory. The maintain workflow resumes
interrupted runs at the next boot (`resumeOnRestart`), and a resumed or
`workflow_retry`-ed run keeps its run's group (`concurrency` on the run
record): after a restart the resumed maintain runs go through the same cap
instead of all starting at once.

The cap keeps `--all` over many repos from running every git-heavy plan and
reviewer fan-out at the same time, which saturated the daemon's event loop
(other tools timing out) when eleven runs started together.

## Polling

This starts the run and returns immediately (the run executes in the
background) — poll it with:

```bash
agentproto workflow status <runId>
```

Or pass `--wait` to block until it finishes and print the report inline.

## User config: `maintain`

The repo set of `--all` starts from what agentproto already knows about
your repos: every workspace you registered with
[`agentproto workspace add`](./workspace.md) (`~/.agentproto/workspaces.json`).

- **For a repo to be maintained:** `agentproto workspace add <path>` (the
  path must be the repo's root).
- **To take it out:** add it to `maintain.exclude`.

On top of the registry, repos owning a worktree under the worktrees root are
discovered, and the `maintain` section of the user config
`~/.agentproto/config.json` (never committed, each operator writes their own)
adds repos, removes some, and sets the run defaults. The daemon tool `maintain_run` reads the same
section through the same code (`@agentproto/runtime/maintain-repos`), so
`agentproto maintain --all` previews exactly what a `maintain_run {all: true}`
routine covers.

```jsonc
{
  "worktrees": { "extraRoots": ["~/code/_worktrees"] },
  "maintain": {
    "workspaces": true,               // default true: registered workspaces (agentproto workspace add)
    "discover": true,                 // default true: repos owning a worktree under worktrees.root + worktrees.extraRoots
    "repos": ["~/code/my-app"],       // added on top of discovery (any dir inside a repo)
    "exclude": ["~/code/scratch"],    // removed, compared by realpath of the repo root
    "maxReviews": 10,                 // default for --max-reviews
    "reviewPreset": "sonnet",         // default for --review-preset
    "notify": { "provider": "telegram", "address": "<chat id>" },  // report target, no CLI flag
    "concurrency": 2,                 // default 2: maintain runs executing at once, the rest wait queued
    "salvage": { "openDraftPrs": false }  // true: open pushed pr-candidates as draft PRs
  }
}
```

- The `--all` list is `(workspaces ? registered : none) + (discover ?
  discovered : none) + repos - exclude`, then the `--repo` dirs on top (an
  explicit `--repo` is never excluded). Then one checkout per remote is
  kept, see below.
- A registered workspace counts only when it is not app-owned (`ownerApp`,
  the `app-<slug>` workspaces installed apps register) and its path is a git
  repo's toplevel (`git rev-parse --show-toplevel`, realpath); a non-git path
  or a subdir of a repo is ignored.
  Every entry is normalised to the realpath of its main repo root, so a
  worktree, a subdir and the repo itself name one repo.
- `--worktrees-root` dirs are scanned even with `discover: false`.
- `maxReviews`, `reviewPreset` and `notify` apply to every run, `--all` or
  not, when the matching flag is absent; a flag always wins. `notify` has no
  flag: remove it from the config to run silently.
- `salvage.openDraftPrs` (default `false`) is read by the workflow itself:
  `true` opens each pushed `pr-candidate` salvage tip with no open PR as a
  draft PR. Off, the report's "Salvage follow-up" prints one `gh pr create`
  command per candidate instead.
- Every report with an agreed verdict under the line-coverage guard ends in
  an operator approval script (bundle first, then one
  `agentproto branch gc approve <sha>` per tip), also written to
  `~/.agentproto/branch-gc/<repo>/approve-<date>.sh`. Run it yourself with
  `BY=<your name> sh <file>`: an agent session is refused (HTTP 403).
- An invalid `maintain` section exits `2` before any daemon contact. A
  `maintain.repos` entry outside a git repo is skipped with a warning.

Full field reference: [config schema](../reference/config-schema.md#maintain-object).

### Clones of one remote

Discovery finds every main checkout that owns a worktree, including other
clones of a repo you already maintain (a working clone an agent keeps under
its own data dir, an old copy elsewhere on disk). Their remote-tracking refs
are only as fresh as their last fetch: reviewing from a clone fetched weeks
ago queues branches already merged or deleted, and an apply would push
branch deletions decided from that stale view. So the resolved set keeps
**one checkout per `origin`**:

- `origin` is compared as `host/owner/repo`, lowercased, without scheme,
  user, port or `.git`: `git@github.com:o/r.git`,
  `https://github.com/o/r.git` and `ssh://git@github.com:22/o/r` are one
  remote. An SSH alias resolves to its `HostName` (`ssh -G`, no connection),
  and a host shaped `<domain>-<label>` (the `github.com-work` convention)
  folds to `<domain>`.
- The checkout kept is, in order: one you named (`--repo`, the tool's
  `repos`, `maintain.repos`), then a registered workspace, then the one whose
  last fetch (`FETCH_HEAD` mtime) is the most recent. A tie keeps the first
  in list order.
- The others are not reviewed. They are listed in `skipped` as
  `{ path, source: "clone", reason: "clone-of:<kept repo>", origin }`, and
  the CLI prints them after the repo list.
- `maintain.exclude` applies first, so an excluded checkout never becomes
  the kept one.
- A repo without `origin`, or whose `origin` is a local path or `file://`
  URL, is never grouped (same as before).

## From the daemon: `maintain_run`

The daemon tool `maintain_run` runs the same workflow over several repos
without the CLI, for MCP callers and routines
(`target.tool: maintain_run`):

| Input | Meaning |
|-------|---------|
| `all` | The `--all` repo set: registered workspaces + discovered repos + `maintain.repos` - `maintain.exclude`, one checkout per `origin`. |
| `repos` | Explicit repos (any dir inside each). With `all`, added on top. One of `all`/`repos` is required. |
| `applyMerged`, `applyReviewed`, `requireOperatorBelowGuard` | As the CLI flags. |
| `resolveLeftovers`, `maxDraftPrs` | As `--resolve-leftovers` and `--max-draft-prs`. |
| `maxReviews`, `reviewPreset`, `notify` | Default to `maintain.*` in the config. |
| `models` | Reviewer model per role for this run: `{ "review.small"?: <model> \| { model, profile? }, "review.large"?: ... }`. The `input` layer: wins over a repo's `agentproto.json` pin, the daemon config `models` and `reviewPreset`. |
| `supervisorSessionId` | Session the reviewer sessions nest under. Default: the app's permanent `repo-maintenance` agent, started when it is not live. |

It installs the repo-maintenance app (an install refused as a worktree
re-point keeps the installed copy), creates one background run per repo and
returns at once with `{ runs: [{ repo, runId, status, presetShadowed? }],
app, skipped, excluded, concurrency }` (`skipped` includes the
[clones](#clones-of-one-remote) left out). `status` is `running`, or `queued`
for the runs over `maintain.concurrency` (see [Concurrency](#concurrency)).
`presetShadowed` is set when a pin masks the requested `reviewPreset` (see
[Reviewer models](#reviewer-models-presets-and-repo-pins)). A repo whose run
fails to start carries an `error` and the others still start; the call is an
error only when no run started. The reply names the `supervisorSessionId` used.
When the maintenance agent cannot start, the runs still do, their reviewers are
root sessions and `supervisorError` says why.

## Examples

```bash
# Plan + review only, nothing deleted
agentproto maintain --repo ~/code/my-app

# Plan + review, then apply reclaim-class branch/worktree gc
agentproto maintain --repo ~/code/my-app --apply-merged

# Also apply agreed reviewed branches (line-coverage guard still applies)
agentproto maintain --repo ~/code/my-app --apply-merged --apply-reviewed

# Run for every repo that owns worktrees under the worktrees root
agentproto maintain --all --apply-merged

# Block until done and print the report
agentproto maintain --repo ~/code/my-app --wait

# Force Sonnet reviewers past a repo's agentproto.json pin
agentproto maintain --all --review-model-small claude-sonnet-5-5 --review-model-large claude-sonnet-5-5
```

## Scheduling it

`packages/apps/repo-maintenance/routines/` ships two AIP-41 `ROUTINE.md`
templates, both `enabled: false`, both calling `maintain_run` with
`all: true`: `repo-maintenance-daily` (`applyMerged: true`, reclaim-class
only) and `repo-maintenance-weekly` (`applyMerged: true` +
`applyReviewed: true`). They hold no path and no chat id: configure the
`maintain` section above, copy a routine into a workspace's `.routines/`,
set `enabled: true` and reload routines. See that directory's README.
