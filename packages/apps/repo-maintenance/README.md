# Repo Maintenance

A built-in agentproto app on top of `@agentproto/worktree`'s `branch_gc` /
`branch_gc_verdict` / `worktree_gc` tools. It ships as a hand-authored
bundled app (`.agentproto/APP.md` + `agents/` + `workflows/`) rather than a
`defineApp()`/`.emit()`-generated one, because the `maintain` workflow's
`review` map step needs a real run-time function to pick the reviewer's
model per candidate — see `workflows/maintain/entry.mjs`'s docblock for why
that requires the `entry:` loader path.

## The maintenance agent

`maintain_run` nests every reviewer session under one permanent session, the
`@agentproto/repo-maintenance-agent` (label `repo-maintenance`), and starts it
when it is not live. Opening it in a session list shows the whole pass, whoever
started it. It runs on the `review.large` model role, so its model and account
are set in the daemon config, never here. Asked directly, it can start a pass
and report on it. Its instructions forbid removing anything itself;
like the reviewers, it keeps its harness's native tools, so that is a rule, not a
technical block.

## What it does

The `maintain` workflow, one run:

1. `worktree_gc` + `branch_gc` + `sandbox_checkpoint_gc` plan (dry run —
   nothing is touched; the checkpoint plan classifies the stale
   `agentproto-checkpoint/*` refs a dead sandbox left on the remote as
   safe / keep / unknown).
2. Fans the `@agentproto/repo-maintenance-reviewer` agent out over the
   unmerged branch candidates with no stored verdict yet — at most
   `maxReviews` (default 40) per run, newest tip first, then the larger
   residual; the rest wait for the next run (one turn per unique tip sha,
   parallelism 4, each reviewer in its own disposable detached worktree
   under the OS tmp dir, never the live checkout): sonnet when the
   candidate's residual is 3 files or fewer, opus otherwise — by default;
   the models are the `review.small` / `review.large` **model roles** (an
   explicit `reviewModelSmall`/`reviewModelLarge` input wins, then the repo's
   `agentproto.json` `models`, then the daemon config `models`, then the
   built-in default — see `@agentproto/runtime`'s `model-roles.ts`; inspect
   with the `model_roles` tool, change with `config_set models.review.small`).
   A role's configured `profile` and `route` ride the reviewer spawn too
   (`access.profileRef` / `route`), so e.g. an `opencode-go/...` reviewer can
   bill a named profile instead of ambient auth. Three spawn
   failures in a row stop the fan-out (the engine's circuit breaker) and
   the report lists every distinct failure reason. Each turn records a verdict via `branch_gc_verdict` —
   recording a verdict never deletes anything. A turn that ends without a
   stored verdict for its tip (checked via `branch_gc_verdict_get`) gets
   one re-prompt in the same session, then one retry on the large model.
3. Re-plans `branch_gc` to confirm every candidate got a verdict, and
   reports any gap, the verdict tally, and a next action for every `salvage` verdict: `pr-candidate` (fresh verdict: proposed PR title and clean/conflict merge status against base) or `stale-salvage` (older than `salvageStaleDays`, default 14). A salvage tip is re-reviewed once when base gained more than `salvageRereviewMoved` (default 100) commits since its verdict. Report only: no PR is opened, nothing is deleted.
4. If `applyMerged` is true: `worktree_gc` applies first (`salvageDirty:
   false`) — removing a merged worktree frees its branch — then `branch_gc`
   applies, then `sandbox_checkpoint_gc` deletes the stale checkpoint refs
   classified safe (the engine re-plans and re-classifies every ref
   immediately before deleting it, so a stale plan never deletes changed
   work). By default `includeReviewed` is false, so only reclaim-class refs
   (merged / squash-merged / patch-merged / content-merged) are touched. With
   `applyReviewed: true` (only meaningful together with `applyMerged: true`)
   it also reclaims `review`-class branches whose stored verdict agreed for
   the same tip — subject to `branch_gc`'s deterministic line-coverage guard
   (default 95%), which refuses an approval below the threshold, and passes
   `worktree_gc` the reviewed held worktrees whose verdict agreed
   (`reviewedPaths`): each is removed worktree only, branch kept, after an
   apply-time re-check (same tip and index, clean, idle, no open PR, agreeing
   stored verdict), so `branch_gc` then judges that branch behind the same
   guard. Without `applyReviewed` the report prints
   `agentproto worktree rm <path> --keep-branch` for them instead. Without
   `applyMerged` the checkpoint apply is another dry-run plan.
   With `resolveLeftovers: true` a step before these settles what stopped
   sessions left, once quiet for 1 to 48 h depending on how the last session
   ended: uncommitted changes are committed locally for
   the next review, `salvage` tips become draft PRs (`maxDraftPrs`, default 5
   per run) and lose their worktree. See "Leftovers" in the `maintain`
   workflow's `WORKFLOW.md` for what it refuses.
5. Reports a markdown summary, and (only when `notify` is set AND there's a
   reclaimable ref or a review candidate) sends it through the daemon's
   provider-agnostic outbound primitive, `transmit_message` (`bind: false`,
   so it needs no session). The `notify` input is
   `{ provider?, alias?, address?, source? }`: `provider` defaults to
   `telegram` (only `telegram` and `agentpush` are implemented), `alias`
   names the imported MCP alias (agentpush) or bot-token alias (telegram),
   `address` is the recipient chat id / `contact_ref`, and `source` is
   agentpush's channel (required for agentpush, ignored by telegram). The
   legacy `channel` field still works: `channel: telegram|agentpush` names
   the provider, any other value is the agentpush channel. No `bash`
   allowlist or `AGENTPUSH_API_KEY` is involved. A provider that is not
   configured on the daemon does not fail the run: the report ends with
   `notify skipped: <reason>`. The report lists the reviewed branches
   reclaimed and any approvals the line-coverage guard refused.

## Applying agreed verdicts

Recording a verdict via `branch_gc_verdict` is a report, not a license to
delete. The opt-in `applyReviewed: true` is the gate: with `applyMerged: true`
it runs `branch_gc` with `includeReviewed: true`, so a `review`-class branch
whose stored verdict agreed (`gate.agree: true` for that exact tip) can be
reclaimed. This is safe because `branch_gc` re-classifies every ref
immediately before touching it and enforces `lineCoverageGuard`: an agreeing
verdict under the minimum line coverage (95% by default) is refused
(`refused-guard`) and stays a `review` branch, unless `branch_gc`'s
verified-pr pass proves it with no LLM involved: triage and gate both say
`superseded`, the verdict cites a PR (`landedIn: [{ pr, commit? }]`, which the
reviewer prompt asks for, else `#N` in the gate's reason/evidence), the forge
confirms that PR merged into base, and every file with uncovered added lines
was touched by it, is a consumed `.changeset/*.md`, or is a path base deleted
or moved after that PR merged. "Touched" is file-level: a verdict citing a PR
that edited the same files passes even if the branch's own lines never landed,
so the check trusts the citation to be the PR that landed the work (it still
has to be a real PR merged into base). No forge, or one unexplained file, keeps the refusal. Those
tips are listed in their own "Auto-passed by verified-pr" section (branch, PR,
why), and the outcome and restore log carry `guard: "verified-pr"` with the
proof. `requireOperatorBelowGuard: true` turns the pass off. The report lists
the remaining refusals as a separate "Human decision queue": one row per tip
with its sha, coverage percentage, stored verdict, PR state, the reviewer's
one-line reason and the reason the verified-pr pass refused it - the
reviewer's `gate.agree` remains its honest safety judgement, not a statement
that the guard's policy threshold should be applied by the reviewer. The
default is false; the weekly routine template enables it, while daily never
applies.

### Operator approvals

`branch_gc_verdict` accepts an optional `operator: { by, note? }` block. A
reviewer verdict whose tip falls under `branch_gc`'s line-coverage guard
(default 95%) is refused and stays in `review` — that refused list is the
human queue. Recording an operator approval for the **same tip sha**
(`gate.agree: true` plus the `operator` block, stored with `recordedAt`) is
the human exit: `branch_gc` with `includeReviewed: true` then reclaims it
despite the guard, and the plan entry shows
`verdictGuard: "bypassed by operator <by>..."` with who approved. Apply still
writes the restore log before deleting. To undo a deletion through the system, run
`agentproto branch gc restore <restore-log> [--sha <sha>...] [--local-only]`
(or the `branch_gc_restore` MCP tool): it re-creates the refs and drops the
operator approval of each restored tip, so the next run re-judges it through
the guard and the verified-pr pass instead of deleting it again. These verdicts are shared with any
other `includeReviewed`-enabled run (for example the weekly routine); this
workflow's own apply step runs `includeReviewed: $input.applyReviewed`, so it
stays false unless the run opts in with `applyReviewed: true`.

Verdict recording is safe under concurrency: an in-process mutex plus an OS
lock file serialise writers, the file is re-read under the lock, and each
write lands with an atomic rename, so the parallelism-4 review fan-out cannot
lose a verdict. Readers revalidate against the file's mtime/size, so a
long-lived store also observes writes made elsewhere.

The operator records them with `agentproto branch gc approve <sha>... --by <name>`
(the report prints one such command listing every queued tip, a sha per line,
so a tip the operator does not approve is one deleted line): it copies the stored
verdict, so nobody retypes it, and refuses a tip with no agreeing verdict or
one that moved since the review. The approval is accepted only from the
operator: that command's `POST /branches/gc/approve` demands the daemon's
per-boot bearer and refuses any request carrying a session identity, and the
operator MCP surface is the other way in. `branch_gc_verdict` refuses an `operator` block when the daemon-verified caller
is an agent session (including a scoped mount's owner), `POST
/branches/gc/verdict` refuses it because that route carries no caller identity,
and `operator.by` must name someone other than the verdict's `reviewer`. The
reviewer agent therefore cannot self-certify the override it is guarded
against. An operator block without `gate.agree: true` is not an approval.

## Installing

```bash
agentproto app install packages/apps/repo-maintenance
```

(or wherever this directory lands once installed from an npm-published
`@agentproto/apps` — see that package's README for the general install
story.) Then run it once ad-hoc:

```bash
agentproto maintain --repo <path>              # dry run: plan + review
agentproto maintain --repo <path> --apply-merged
agentproto maintain --all                      # every repo that owns a
                                               # worktree under the
                                               # worktrees root, one
                                               # workflow run per repo
```

or via the daemon directly:

```bash
agentproto workflow run-file \
  packages/apps/repo-maintenance/.agentproto/workflows/maintain/WORKFLOW.md \
  --input-json '{"repoRoot": "<path>", "applyMerged": false}'
```

## Routines

`routines/repo-maintenance-daily` (`applyMerged: true`: reclaim-class only)
and `routines/repo-maintenance-weekly` (`applyMerged: true` +
`applyReviewed: true`) are AIP-41 `ROUTINE.md` templates, shipped
`enabled: false`. Both target the daemon tool `maintain_run` with
`all: true`, which starts one `maintain` run per repo the daemon's user
config names and returns at once with the run ids. The templates hold no
path and no chat id. The repo set is the workspaces registered with
`agentproto workspace add <path>` (repo roots, not app-owned) plus the repos
owning a worktree under the worktrees root; `maintain.exclude` takes one out.
Extra repos and the run defaults live in the `maintain` section of
`~/.agentproto/config.json`, which each operator edits for themselves:

```jsonc
{
  "maintain": {
    "workspaces": true,               // registered workspaces (agentproto workspace add), default true
    "discover": true,                 // repos owning a worktree under worktrees.root + worktrees.extraRoots (default true)
    "repos": ["~/code/my-app"],       // added on top of discovery
    "exclude": ["~/code/scratch"],    // left out
    "maxReviews": 10,                 // optional run default
    "reviewPreset": "sonnet",         // optional run default
    "notify": { "provider": "telegram", "address": "<your chat id>" }  // optional run default
  }
}
```

`agentproto maintain --all` resolves the same list and prints it first, so
it doubles as a preview of what the routines will cover. To enable one,
copy its directory into a workspace's `.routines/`, set `enabled: true`,
and reload routines. Enable the daily one first and watch it run clean a
few times before enabling weekly: only weekly reclaims review-class
branches on an agreed verdict.
