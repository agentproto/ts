import { defineToolFamilyDoc } from "./types.js"

/**
 * Sources: `session-tools.ts` (the `branch_gc*` registrations, every tool
 * claim), `git/branch-gc.ts` (page cap, apply summary), `review/worktree.ts`
 * (review worktree root), `tool-profiles.ts` (profile),
 * `docs/cli/verbs/branch.md` (CLI).
 */
export const branchGcToolDoc = defineToolFamilyDoc({
  family: "branch-gc",
  title: "Branch garbage collection, verdicts and restore",
  summary:
    "Plan which local, remote and orphan branches are provably in base, record reviewer verdicts for the rest, delete only the proven ones, and re-create what was deleted.",
  whenToUse: [
    "See which branches of a repo are already merged, squash-merged or patch-merged, and which still carry unique work.",
    "Record why an unmerged branch tip is safe to drop (a reviewer verdict), or read the verdict already stored for a tip.",
    "Undo a branch cleanup: re-create the refs a previous apply deleted from its restore log.",
  ],
  workflow: [
    "Call `branch_gc` with no `apply` (a dry run) and `wait: false`: it returns `jobId`. Poll `branch_gc_status` with it until `status` is `done`, then read `summary` and page the entries (`classes: [\"review\"]` for the ones to look at).",
    "For a `review`-class branch, create a disposable checkout with `branch_gc_review_worktree` (`action: \"add\"`), read the diff there, then record the outcome with `branch_gc_verdict` (keyed by the tip `sha`) and remove the checkout (`action: \"remove\"`).",
    "Only when a human or the task asked for deletion: call `branch_gc` again with `apply: true` and explicit `scopes`. Keep the `restoreLog` path of the reply.",
    "To undo, call `branch_gc_restore` with that `logPath` (start with `dryRun: true`).",
  ],
  cliCommands: [
    {
      verb: "branch",
      command: "agentproto branch gc --scopes local,remote",
      note: "Same classification as a `branch_gc` dry run; add `--apply` to delete. Runs locally, no daemon needed.",
    },
    {
      verb: "branch",
      command: "agentproto branch gc approve <sha> --by <name>",
      note: "Records the human operator approval that `branch_gc_verdict` refuses from an agent session. Needs the running daemon.",
    },
    {
      verb: "branch",
      command: "agentproto branch gc restore <restore-log> --dry-run",
      note: "Same as `branch_gc_restore`.",
    },
    {
      verb: "branch",
      command: "agentproto branch review-queue",
      note: "Lists the branches waiting for a verdict. It has no MCP tool.",
    },
  ],
  seeAlso: ["ap-git-hygiene", "worktree", "maintain"],
  tools: {
    branch_gc: {
      effect: "write",
      examples: [
        {
          label: "Dry run in the background (the safe first call)",
          args: { repoRoot: "/path/to/repo", wait: false },
          outcome:
            "Mutates nothing. Returns `{ jobId, status: \"running\", followUp }`; poll `branch_gc_status` with the `jobId`.",
        },
        {
          label: "Dry run, only the branches that need a decision",
          args: { repoRoot: "/path/to/repo", classes: ["review"], limit: 50 },
          outcome:
            "Blocks until the plan is ready. Returns the compact reply: `summary`, plan metadata, one page of `entries` and `page.nextCursor` when more follow.",
        },
        {
          label: "Read the next page of the same run",
          args: { cursor: "<page.nextCursor from the previous reply>" },
          outcome: "Pages the stored result of that run without re-running the gc.",
        },
        {
          label: "Apply: delete only the reclaim-class local branches",
          args: { repoRoot: "/path/to/repo", scopes: ["local"], apply: true },
          outcome:
            "Re-classifies each ref right before deleting it. Returns `outcomes` (paged), `applySummary` (deleted, skipped, failed per scope) and `restoreLog`.",
        },
      ],
      returns:
        "Dry run: `summary` (counts per kind and class, `distinct` branch names), entries with `class` (`reclaim`, `review`, `hold`), `reclaimReason` or `holdReason`, `lineCoverage.pct`. Apply: `status`, `applySummary`, `restoreLog` and `bundle` (the verified `git bundle` of the unmerged tips an `includeReviewed` apply deleted, `null` when none). A background reply carries `jobId`.",
      pitfalls: [
        "`apply: true` without `scopes` is an error: a plan defaults to all three kinds, an apply never does.",
        "The default is to block until the gc ends; `wait: false`, or a `waitMs` that runs out, returns a `jobId` and the run keeps going.",
        "Defaults: base `origin/main`, `minAgeDays` 3, `minLineCoverage` 95, 100 rows per page, at most 500.",
        "A `cursor` made by `branch_gc` does not work in `branch_gc_status`, and the cursor keeps the `section`, `classes` and `limit` it was made with.",
        "A `review` ref is never deleted unless `includeReviewed: true` and a stored verdict agrees for the same tip sha; below the line-coverage guard it stays `review` with `verdictGuard` in a plan, and an apply reports `refused-guard`, unless an operator approved it.",
      ],
    },
    branch_gc_status: {
      effect: "read",
      examples: [
        {
          label: "Poll a background run",
          args: { jobId: "bgc_0196a1b2c3d4" },
          outcome:
            "While running: status and elapsed time with `followUp.pollAfterMs` (poll about every 30 s). When done: `summary`, `applySummary` for an apply, and `resultPath`.",
        },
        {
          label: "Read the entries to delete",
          args: { jobId: "bgc_0196a1b2c3d4", classes: ["reclaim"], limit: 100 },
          outcome: "Returns one page: `result` plus `page { section, total, returned, nextCursor }`.",
        },
        {
          label: "See why an apply refused or failed some refs",
          args: { jobId: "bgc_0196a1b2c3d4", section: "outcomes", results: ["refused-guard", "failed"] },
          outcome: "Returns the matching outcomes of an apply only.",
        },
      ],
      returns:
        "`status`, `summary`, `applySummary`, `resultPath`, and with a slice parameter `result` and `page.nextCursor`.",
      pitfalls: [
        "After a daemon restart the in-memory job is gone, but the result file on disk is still read; an id with neither is an error.",
        "`section: \"outcomes\"` exists only on an apply result.",
      ],
    },
    branch_gc_verdict: {
      effect: "write",
      examples: [
        {
          label: "Record that an unmerged tip is safe to delete",
          args: {
            repoRoot: "/path/to/repo",
            name: "feat/old-experiment",
            sha: "0123456789abcdef0123456789abcdef01234567",
            triage: { verdict: "superseded", confidence: 0.9, reason: "The same change landed in a squash-merged PR." },
            gate: {
              agree: true,
              verdict: "superseded",
              reason: "Every file of the branch was rewritten by PR #123.",
              evidence: ["PR #123 touched src/a.ts and src/b.ts"],
            },
            landedIn: [{ pr: 123 }],
            reviewer: "review-agent",
          },
          outcome: "Returns `{ recorded: true, record }`. Nothing is deleted.",
        },
        {
          label: "Record that a branch must be kept",
          args: {
            repoRoot: "/path/to/repo",
            name: "feat/wip",
            sha: "89abcdef0123456789abcdef0123456789abcdef",
            triage: { verdict: "salvage", confidence: 0.8, reason: "Holds a parser rewrite that is not in base.", salvage: "src/parser.ts" },
            reviewer: "review-agent",
          },
          outcome: "Stores a verdict without a `gate`; `branch_gc` with `includeReviewed` will not reclaim it.",
        },
      ],
      returns: "`recorded` and the stored `record` (with `recordedAt`).",
      pitfalls: [
        "A verdict belongs to the tip `sha`; if the branch moves, the old verdict is ignored and the new tip needs its own.",
        "`gate.agree: true` must cite evidence (concrete shas or paths); it is what lets `includeReviewed` reclaim an unmerged ref.",
        "The `operator` block is refused when the caller is a session: only a human on the operator surface can record it.",
      ],
      humanGate: {
        when: "when a branch tip is under `branch_gc`'s line-coverage guard and still has to go",
        action:
          "The human runs `agentproto branch gc approve <sha> --by <name>` (operator surface); an agent session cannot record that approval.",
      },
    },
    branch_gc_verdict_get: {
      effect: "read",
      examples: [
        {
          label: "Check whether a tip already has a verdict",
          args: { repoRoot: "/path/to/repo", sha: "0123456789abcdef0123456789abcdef01234567" },
          outcome: "Returns `{ sha, found, missing, record }`; `record` is null when none exists for that exact sha.",
        },
      ],
      returns: "`found`, `missing` and `record` (the stored verdict, or null).",
      pitfalls: ["It needs the full tip sha; a verdict stored for an earlier tip of the same branch is not found."],
    },
    branch_gc_restore: {
      effect: "write",
      examples: [
        {
          label: "Preview what a restore would re-create",
          args: {
            repoRoot: "/path/to/repo",
            logPath: "/path/to/home/.agentproto/branch-gc/repo/restore-2026-01-01T00-00-00.json",
            dryRun: true,
          },
          outcome: "Reports the refs that would be re-created and touches nothing.",
        },
        {
          label: "Restore one tip as a local branch",
          args: {
            repoRoot: "/path/to/repo",
            logPath: "/path/to/home/.agentproto/branch-gc/repo/restore-2026-01-01T00-00-00.json",
            shas: ["0123456"],
            localOnly: true,
          },
          outcome: "Re-creates that tip's remote-kind ref as a local branch instead of pushing it back.",
        },
      ],
      returns: "One outcome per ref with `target` and a result: `restored`, `would-restore` (dry run), `already-present`, `refused-conflict`, `missing-commit`, `invalid-entry` or `failed`.",
      pitfalls: [
        "`repoRoot` must be the repository the log belongs to.",
        "A ref that exists at a different sha is refused, never overwritten.",
        "Without `keepApproval`, the operator approval of each restored tip is dropped, so a later `includeReviewed` run judges it again instead of deleting it again.",
      ],
    },
    branch_gc_review_worktree: {
      effect: "write",
      examples: [
        {
          label: "Check out a tip in a disposable detached worktree",
          args: {
            repoRoot: "/path/to/repo",
            action: "add",
            path: "/path/to/tmp/agentproto-maintain-review/repo-0123456",
            sha: "0123456789abcdef0123456789abcdef01234567",
          },
          outcome: "Creates a detached worktree of `sha` at `path`; a stale one at that path is replaced.",
        },
        {
          label: "Remove the review worktrees when done",
          args: {
            repoRoot: "/path/to/repo",
            action: "remove",
            paths: ["/path/to/tmp/agentproto-maintain-review/repo-0123456"],
          },
          outcome: "Force-removes each path (a missing one is fine) and prunes.",
        },
      ],
      returns: "The created path for `add`, the removed paths for `remove`.",
      pitfalls: [
        "Every path must be a direct child of `<OS tmp dir>/agentproto-maintain-review`; any other path is an error, so a human's worktree can never be removed this way.",
        "`add` needs both `path` and `sha`.",
      ],
    },
  },
})
