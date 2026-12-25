import { defineToolFamilyDoc } from "./types.js"

/**
 * Sources: `maintain-run-tool.ts` (every claim), `tool-profiles.ts` (profile),
 * `docs/cli/verbs/maintain.md` (CLI, workflow steps).
 */
export const maintainToolDoc = defineToolFamilyDoc({
  family: "maintain",
  title: "Repo maintenance runs",
  summary:
    "Start the repo-maintenance workflow over one or many repos: plan worktree and branch cleanup, have reviewers record verdicts, and optionally apply.",
  whenToUse: [
    "Run a review-and-report pass over stale branches and worktrees of several repos at once.",
    "Schedule routine maintenance from a cron or routine (`target.tool: maintain_run`).",
  ],
  workflow: [
    "Call `maintain_run` with `repos` (or `all: true`) and no apply flag: it plans and reviews, deletes nothing.",
    "It returns at once with `runs: [{ repo, runId }]`; poll each `runId` with `workflow_status`.",
    "Read the finished report, including its human decision queue. Apply only when asked: re-run with `applyMerged: true`.",
  ],
  cliCommands: [
    {
      verb: "maintain",
      command: "agentproto maintain --repo /path/to/repo --wait",
      note: "Same workflow from the shell; `--wait` blocks and prints the report. Add `--apply-merged` to delete.",
    },
  ],
  seeAlso: ["ap-git-hygiene", "branch-gc", "worktree"],
  tools: {
    maintain_run: {
      effect: "external",
      examples: [
        {
          label: "Plan and review one repo, delete nothing",
          args: { repos: ["/path/to/repo"], maxReviews: 10 },
          outcome:
            "Returns `{ runs: [{ repo, runId, status }], app, skipped, excluded, supervisorSessionId }` at once; the reviewers run in the background as children of that session.",
        },
        {
          label: "Every managed repo, applying the reclaim-class cleanup",
          args: { all: true, applyMerged: true },
          outcome:
            "One background run per repo; after review it applies `branch_gc` (reclaim-class only) and `worktree_gc`.",
        },
      ],
      returns: "`app` (`installed`, or `kept` with `appNote` when the repo-maintenance app was already installed from another folder: it is not re-pointed), `runs[].runId` for `workflow_status`, `runs[].error` for a repo that did not start, `skipped` and `excluded`, `supervisorSessionId` (the parent of every reviewer: the permanent `repo-maintenance` agent unless you name another) or `supervisorError` (it could not start, reviewers are root sessions).",
      pitfalls: [
        "One of `all` or `repos` is required; without `all`, only the listed repos run (no discovery, no config repos).",
        "`applyReviewed` has effect only with `applyMerged`; it lets agreeing `review`-class branches be deleted, still behind the line-coverage guard. `resolveLeftovers` needs it too: it commits, pushes and opens draft PRs.",
        "A repo that fails to start is reported in its own `error` and the others still run; the call is an error only when no run started.",
        "`maxReviews`, `reviewPreset` and `notify` default to the daemon config's `maintain` section.",
        "Several clones of one `origin` are maintained once (a named repo, else a registered workspace, else the latest fetch); the others come back in `skipped` as `clone-of:<repo>` and are not reviewed. Not available to a session of an app, except the maintenance app shipped with the daemon.",
      ],
    },
  },
})
