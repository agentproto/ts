import { defineToolFamilyDoc } from "./types.js"

/**
 * Sources: `session-tools.ts` (`worktree_status`, `worktree_gc`,
 * `worktree_gc_status` registrations, every tool claim), `tool-profiles.ts`
 * (profiles), `docs/cli/verbs/worktree.md` (CLI).
 */
export const worktreeToolDoc = defineToolFamilyDoc({
  family: "worktree",
  title: "Git worktree status and cleanup",
  summary:
    "List a repo's linked worktrees with their PR and session linkage, plan which are safe to remove, and remove the proven ones.",
  whenToUse: [
    "See which worktrees exist, which have an open PR, which are dirty or still in use by a session.",
    "Find worktrees that are merged and idle so their disk and branches can be reclaimed.",
    "Archive or remove worktrees after checking the plan, never blind.",
  ],
  workflow: [
    "Call `worktree_status` (add `openOnly: true` to see work in progress) to read each worktree's `class`, `dirty`, `pr` and `liveness`.",
    "Call `worktree_gc` as a dry run, with `wait: false` if the repo is large: read each entry's `class` (`reclaim`, `salvage`, `hold`).",
    "If it returned a `jobId`, poll `worktree_gc_status` until `done`.",
    "Only when removal was asked for, call `worktree_gc` with `apply: true`, passing the dry run's `plan` as `expectedPlan` so only what you looked at is touched.",
  ],
  cliCommands: [
    {
      verb: "worktree",
      command: "agentproto worktree ls --status",
      note: "Same view as `worktree_status`, run locally.",
    },
    {
      verb: "worktree",
      command: "agentproto worktree gc",
      note: "Dry run by default, like `worktree_gc`; add `--apply` (and `--salvage-dirty`) to act.",
    },
    {
      verb: "worktree",
      command: "agentproto worktree new <slug>",
      note: "Creates a worktree under the worktrees root and runs the repo's setup. It has no MCP tool.",
    },
    {
      verb: "worktree",
      command: "agentproto worktree rm <path>",
      note: "Removes one worktree; refuses a dirty one unless told to discard. It has no MCP tool.",
    },
  ],
  seeAlso: ["ap-git-hygiene", "branch-gc", "maintain"],
  tools: {
    worktree_status: {
      effect: "read",
      examples: [
        {
          label: "Worktrees of a repo whose PR is still open",
          args: { repoRoot: "/path/to/repo", openOnly: true },
          outcome:
            "Returns `worktrees`, each compact: `path`, `branch`, `class`, `reclaimable`, `dirty`, `changes`, `base` (ahead and behind), `pr`, `liveness`.",
        },
        {
          label: "The worktree one session runs in, with its session roster",
          args: { sessionId: "sess_0196a1b2", full: true },
          outcome: "Reads only that session's worktree; `full: true` adds `sessions[]`.",
        },
      ],
      returns: "`worktrees[]` with `path`, `class`, `dirty`, `shallowSource`, `pr` (state, number, url) and `liveness`.",
      pitfalls: [
        "A session reference wins over `repoRoot` and `workspaceSlug`; a session that has no worktree returns an empty list.",
        "It is an error when the daemon was started without a worktree status lister.",
      ],
    },
    worktree_gc: {
      effect: "write",
      examples: [
        {
          label: "Dry run (the default): read the plan, change nothing",
          args: { repoRoot: "/path/to/repo", wait: false },
          outcome: "Returns `{ jobId, status: \"running\", followUp }`; poll `worktree_gc_status`.",
        },
        {
          label: "Apply exactly the plan you reviewed",
          args: {
            repoRoot: "/path/to/repo",
            apply: true,
            expectedPlan: [
              {
                path: "/path/to/worktrees/repo/old-task",
                branch: "wt/old-task",
                head: "0123456789abcdef0123456789abcdef01234567",
                class: "reclaim",
              },
            ],
          },
          outcome:
            "Re-checks each entry (branch, HEAD, git index, live sessions) right before touching it; an entry that changed is `skipped-stale`.",
        },
        {
          label: "Settle reviewed work left in an idle worktree: push, draft PR, remove the worktree",
          args: {
            repoRoot: "/path/to/repo",
            apply: true,
            leftovers: [
              {
                action: "publish",
                branch: "wt/old-task",
                sha: "0123456789abcdef0123456789abcdef01234567",
                path: "/path/to/worktrees/repo/old-task",
                title: "feat: keep the retry queue",
              },
            ],
            maxNewPrs: 5,
          },
          outcome:
            "Only the leftovers are handled. Each comes back in `leftovers` as `parked`, `published`, `needs-human` or `skipped`, with the reason.",
        },
      ],
      returns:
        "The plan (entries with `class` and reason) or, for an apply, the per-entry outcomes; a background reply carries `jobId`.",
      pitfalls: [
        "A `hold` worktree (open PR, live session, installed app's directory, git index written in the last 60 minutes) is never touched, with or without flags.",
        "Gitignored entries no `ignoredArtifacts` pattern explains count as dirt: the worktree salvages (archived, then removed only when `salvageDirty` is also true) or holds — never reclaimed as clean. An explicit `ignoredArtifacts` list REPLACES the default one (node_modules, dist, caches — pass the defaults plus yours to extend); `[]` treats every ignored entry as dirt. A nested git repository under a pattern (e.g. an ignored projects/agentproto/* clone) is still inspected: a local commit not on a remote, a human edit, a stash or precious ignored data inside it counts as dirt, while provisioning-generated turbo.json cache-off edits are ignored.",
        "This call waits 25 seconds (`waitMs`) and then falls back to a background job; the run continues either way.",
        "`expectedPlan` entries are copied from a dry run, not written; `reviewedPaths` removes a `hold` worktree but keeps its branch, only when clean, idle, with no open PR and an agreeing stored verdict.",
        "`onlyBranches` narrows the run to the worktrees on those branches (`[]` matches none); every guard above still applies. With the `worktrees.gcOnPrEnd` setting (off by default) the daemon makes such a run itself when a watched PR is merged or closed.",
      ],
    },
    worktree_gc_status: {
      effect: "read",
      examples: [
        {
          label: "Poll a background worktree gc",
          args: { jobId: "wgc_0196a1b2c3d4" },
          outcome:
            "While running: status, elapsed time, `progress` (`done`/`total` worktrees planned, `current` the last one) and `followUp.pollAfterMs`. When done: the result `worktree_gc` returns inline, also saved at `resultPath`.",
        },
      ],
      returns: "`status`, then the plan or outcomes and `resultPath` once done; the error when failed.",
      pitfalls: ["The id comes from `worktree_gc` (`wgc_` prefix); a `branch_gc` job id is not accepted here."],
    },
  },
})
