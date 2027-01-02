import { addReviewWorktree, ownerRepoOfReviewWorktree, removeReviewWorktrees } from "../review/worktree.js"
import { protectedPathSpellings, refuseSecretRead } from "../access/protected-files.js"
import { z } from "zod"
import { effectiveCallerSessionId } from "../sessions/owner.js"
import { readSandboxLedger } from "../sandbox/ledger.js"
import { liveSessionBoxIds, runSandboxOrphanGcPass } from "../sandbox/orphan-gc.js"
import type { SandboxGcProviderHandle } from "../sandbox/gc.js"
import { collectSandboxInventory } from "../sandbox/inventory.js"
import { DEFAULT_SANDBOX_GC_PROVIDER_SLUGS, makeSandboxCredsStore, makeSandboxResolver } from "../sandbox/adapters.js"
import { resolveWorktreeQueryRoot, sessionWorktreeScope, type WorktreeStatusView } from "../git/status.js"
import { livingSessionCwds, parseExpectedPlan } from "../git/gc.js"
import { worktreeGcJobs, worktreeGcBackgroundView } from "../git/gc-jobs.js"
import { timedOutWaiting } from "../automation/background-jobs.js"
import { BRANCH_GC_PAGE_MAX, branchGcReply, decodeBranchGcCursor, withBranchGcApplySummary, type BranchGcReplyInput, type BranchGcResultSliceInput, type BranchGcRunInput } from "../git/branch-gc.js"
import { withSandboxCheckpointGcApplySummary, type SandboxCheckpointGcRunInput } from "../sandbox/checkpoint-gc.js"
import { sessionRefSchema } from "../sessions/ref.js"
import type { SessionToolsContext } from "./context.js"
import { BACKGROUND_DEFAULT_WAIT_MS, backgroundStatusResult, branchGcBackgroundView, branchGcDoneView, branchGcJobs, compactWorktreeStatus, mcpBool, mcpNumber, resolveSessionDesc, sandboxCheckpointGcBackgroundView, sandboxCheckpointGcDoneView, sandboxCheckpointGcJobs, sessionRefQuery } from "./helpers.js"

/** Registers this family's tools (moved verbatim out of the former single registrar; order is preserved by the caller). */
export function registerWorktreeGcTools(ctx: SessionToolsContext): void {
  const { server, opts, registry, callerScope, callerSessionId, listWorktreeStatuses, runWorktreeGc, runBranchGc, runSandboxCheckpointGcSweep, recordBranchGcVerdict, readBranchGcVerdict, restoreBranchGc, registerPaginatedListTool } = ctx
  // ── worktree_status ─────────────────────────────────────────────
  // Read-only view of the repo's linked worktrees + their live PR
  // integration + the sessions that opened them. The heavy join is
  // delegated to an injected `listWorktreeStatuses` port so the runtime
  // stays free of `@agentproto/worktree`. Migrated onto the AIP contract
  // layer (session_list's pattern): entries are COMPACT by default (the
  // per-session roster stays behind `full: true`).

  const worktreeStatusSchema = z.object({
    repoRoot: z
      .string()
      .optional()
      .describe(
        "Absolute path to the git repo root whose worktrees to list. " +
          "Wins over `workspaceSlug` when both are set."
      ),
    workspaceSlug: z
      .string()
      .optional()
      .describe(
        "Workspace slug from `agentproto workspace list`. Resolves the " +
          "repo root via the active workspace when omitted."
      ),
    openOnly: mcpBool
      .optional()
      .describe(
        "When true, only return worktrees whose `pr.state` is `open`. " +
          "Default false."
      ),
    ...sessionRefSchema(z),
  })
  registerPaginatedListTool<z.infer<typeof worktreeStatusSchema>, WorktreeStatusView>({
    id: "worktree_status",
    description:
      "List the linked git worktrees for a repo and their live PR/session " +
      "linkage. Each entry includes path, branch, class, reclaimability, " +
      "dirty flag, ahead/behind vs the base branch, PR state/number/url, " +
      "the sessions whose cwd sits in the worktree, and liveness. Use this " +
      "to power a 'PRs in progress + linked sub-agents' panel. Pass " +
      "`openOnly: true` to surface only worktrees whose PR is still open, " +
      "or `sessionId`/`idOrName`/`slug` to read just the one worktree a " +
      "session runs in. " +
      "COMPACT BY DEFAULT: each entry carries path/branch/class/reclaimable/" +
      "dirty/changes/base/pr/liveness/shallowSource; pass `full: true` to also get the " +
      "per-session roster (`sessions[]`).",
    schema: worktreeStatusSchema,
    body: async input => {
      if (!listWorktreeStatuses) {
        throw new Error(
          "worktree_status is not enabled — the daemon was started without " +
            "a worktree status lister. The host must wire `listWorktreeStatuses` " +
            "in createGateway.",
        )
      }

      if (input.sessionId !== undefined || input.idOrName !== undefined || input.slug !== undefined) {
        const desc = resolveSessionDesc(registry, input)
        if (!desc) throw new Error(`worktree_status: no session "${sessionRefQuery(input)}"`)
        const scope = sessionWorktreeScope(desc)
        if (!scope) return []
        return listWorktreeStatuses(scope.repoRoot, { paths: [scope.worktreePath] })
      }

      const resolved = await resolveWorktreeQueryRoot({
        repoRoot: input.repoRoot,
        workspaceSlug: input.workspaceSlug,
      })
      if (!resolved.ok) {
        throw new Error(resolved.error)
      }

      let worktrees = await listWorktreeStatuses(resolved.repoRoot)
      if (input.openOnly) {
        worktrees = worktrees.filter(w => w.pr?.state === "open")
      }
      return worktrees
    },
    project: compactWorktreeStatus,
    keyOf: w => w.path,
    itemKey: "worktrees",
  })

  // ── worktree_gc ──────────────────────────────────────────────────
  // The transport surface over the `gc` engine (`planGc` / `applyGc` in
  // `@agentproto/worktree`). All classification + safety logic lives in the
  // engine and is untouched here: `reclaim` fires when the branch is
  // integrated AND the tree is clean — or dirty only with dirt a fresh proof
  // shows carries no work (restored before the non-force remove); an OPEN PR
  // is always `hold` and never touched, and any other dirty-but-integrated
  // worktree is only ever archived with `salvageDirty`. This tool defaults to
  // a DRY RUN — `apply` is false unless explicitly set — and delegates every
  // fact and mutation to the injected `runWorktreeGc` port.

  server.tool(
    "worktree_gc",
    "Garbage-collect the linked git worktrees for a repo. DEFAULTS TO A DRY " +
      "RUN: with `apply` false (the default) it returns the plan — each " +
      "worktree classified as `reclaim` (merged/fresh + clean, or an " +
      "integrated idle tree whose dirt provably carries no work → safe to " +
      "remove), `salvage` (integrated but dirty beyond that), or `hold` " +
      "(open PR, live sessions, a recently-touched git index, or anything " +
      "unresolved) — " +
      "and mutates nothing. Pass " +
      "`apply: true` to execute: `reclaim` entries are removed and their " +
      "branch deleted, and `salvage` entries are archived first (only when " +
      "`salvageDirty` is also true), never silently discarded. `hold` " +
      "entries are never touched. Each entry is re-classified from scratch " +
      "immediately before it is touched, so a plan that has gone stale is " +
      "refused rather than acted on. A plan with forge lookups (or an apply " +
      "over many worktrees) can take minutes: this call waits up to 25 s " +
      "(`waitMs`), then returns `{ jobId, status: \"running\", followUp }` — " +
      "poll `worktree_gc_status` with that jobId. The run keeps going in the " +
      "background either way.",
    {
      repoRoot: z
        .string()
        .optional()
        .describe(
          "Absolute path to the git repo root whose worktrees to gc. " +
            "Wins over `workspaceSlug` when both are set."
        ),
      workspaceSlug: z
        .string()
        .optional()
        .describe(
          "Workspace slug from `agentproto workspace list`. Resolves the " +
            "repo root via the active workspace when omitted."
        ),
      apply: mcpBool
        .optional()
        .describe(
          "When true, EXECUTE the plan (reclaim/salvage). Default false — a " +
            "dry run that returns the plan and mutates nothing."
        ),
      salvageDirty: mcpBool
        .optional()
        .describe(
          "When true, archive (snapshot-then-remove) every `salvage`-class " +
            "worktree during `apply`. Default false — salvage entries are " +
            "left untouched. Ignored on a dry run."
        ),
      includeDetached: mcpBool
        .optional()
        .describe(
          "Accepted for compatibility; it no longer widens anything. A clean, " +
            "idle detached worktree is reclaimed only when its HEAD is proven " +
            "in base (ancestor, squash, patch, or a merged PR's head), with or " +
            "without this flag; otherwise it is held."
        ),
      noisePaths: z
        .array(z.string())
        .optional()
        .describe(
          "Worktree-relative paths whose dirt is known noise (a worktree dirty " +
            "ONLY on these counts as clean). Default `.opencode/package-lock.json`; " +
            "pass [] to disable."
        ),
      ignoredArtifacts: z
        .array(z.string())
        .optional()
        .describe(
          "Basenames (and `*.ext` globs) of gitignored entries that are " +
            "reconstructible build artifacts (node_modules, dist, caches). A " +
            "worktree holding ignored entries matching NO pattern counts as " +
            "dirty — it salvages (or holds), never reclaims, so an ignored " +
            "data directory cannot be deleted with a worktree git reads as " +
            "clean. Default: the engine's built-in list; an explicit list " +
            "REPLACES it (pass the defaults plus yours to extend); `[]` " +
            "treats EVERY ignored entry as dirt. An ignored directory that is " +
            "a nested git repository is still inspected for unpushed commits, " +
            "uncommitted changes, stashes and precious ignored data; only " +
            "generated turbo.json cache-off edits count as provisioning noise."
        ),
      activeMinutes: mcpNumber
        .optional()
        .describe(
          "Recency window, in minutes, for the recent-activity guard: a " +
            "worktree whose own git index was written within it holds with " +
            "reason `recent-activity` instead of reclaiming/salvaging (plan " +
            "time and again immediately before apply touches anything). " +
            "Default 60. Pass 0 to disable the guard."
        ),
      expectedPlan: z
        .array(z.record(z.string(), z.unknown()))
        .optional()
        .describe(
          "The `plan` array of an earlier dry run. With `apply: true`, THIS plan " +
            "is applied instead of planning afresh, and every entry is " +
            "re-checked (branch, HEAD, git index, live sessions) against it " +
            "right before it is touched: an entry that changed since is " +
            "skipped as `skipped-stale` with the reason. Omit to plan and apply in one call."
        ),
      reviewedPaths: z
        .array(z.string())
        .optional()
        .describe(
          "Reviewed tier, with `apply: true`: `hold`-class worktrees at these paths are " +
            "removed WORKTREE ONLY (`removed-keep-branch`, the branch is kept for " +
            "`branch_gc`'s reviewed rung and line-coverage guard) when, re-checked right " +
            "before the removal, they are unchanged since the plan, clean, idle, with no " +
            "open PR, and the branch verdict store holds an agreeing verdict for the exact " +
            "tip. Otherwise `skipped-stale` with the reason."
        ),
      onlyBranches: z
        .array(z.string().min(1))
        .optional()
        .describe(
          "Restrict the run to the worktrees checked out on one of these branches: " +
            "every other worktree of the repo is left out of the plan and untouched. " +
            "`[]` matches nothing. Omit for every worktree. Not read with `leftovers`."
        ),
      leftovers: z
        .array(
          z.discriminatedUnion("action", [
            z.object({ action: z.literal("park"), path: z.string().min(1), sha: z.string().min(7) }),
            z.object({
              action: z.literal("publish"),
              branch: z.string().min(1),
              sha: z.string().min(7),
              path: z.string().min(1).optional(),
              title: z.string().min(1),
              body: z.string().optional(),
            }),
          ])
        )
        .optional()
        .describe(
          "Settle these idle leftovers and nothing else (no reclaim, no " +
            "salvage). `park` commits an idle worktree's uncommitted changes on its own branch, " +
            "locally (a detached one gets a `leftover/*` branch). `publish` pushes a tip whose " +
            "stored verdict is `salvage`, opens a DRAFT PR and removes the worktree, keeping the " +
            "branch. Each is re-checked first (same tip, quiet for the configured window, else 1 to 48 h depending on how its last session ended, " +
            "no live session, no secret, never an unpushed tip to a public repo). Results are in " +
            "`leftovers`: `parked`, `published`, `needs-human` or `skipped`, with the reason. Without " +
            "`apply`, only the checks run (`would-park`, `would-publish`)."
        ),
      maxNewPrs: mcpNumber
        .optional()
        .describe("With `leftovers`: most PRs this call may open. Default: no limit."),
      wait: mcpBool
        .optional()
        .describe(
          "false ⇒ return a jobId immediately; poll `worktree_gc_status`. " +
            "true ⇒ block until the gc finishes (no background fallback). " +
            "Default: wait up to `waitMs`, then fall back to background."
        ),
      waitMs: mcpNumber
        .optional()
        .describe(
          "Block at most this many milliseconds, then fall back to background. " +
            "Default 25000."
        ),
    },
    async input => {
      if (!runWorktreeGc) {
        return {
          content: [
            {
              type: "text",
              text:
                "worktree_gc is not enabled — the daemon was started without " +
                "a worktree gc runner. The host must wire `runWorktreeGc` " +
                "in createGateway.",
            },
          ],
          isError: true,
        }
      }

      const resolved = await resolveWorktreeQueryRoot({
        repoRoot: input.repoRoot,
        workspaceSlug: input.workspaceSlug,
      })
      if (!resolved.ok) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({ error: resolved.error }),
            },
          ],
          isError: true,
        }
      }

      try {
        const expectedPlan = parseExpectedPlan(input.expectedPlan)
        const { job, promise } = worktreeGcJobs.start(report =>
          runWorktreeGc({
            repoRoot: resolved.repoRoot,
            apply: input.apply === true,
            salvageDirty: input.salvageDirty === true,
            includeDetached: input.includeDetached === true,
            // The daemon's own live in-memory registry, not a disk re-read —
            // see `livingSessionCwds`'s doc.
            // and a worktree that holds the access records or the configuration.
            protectedPaths: [...livingSessionCwds(registry), ...protectedPathSpellings()],
            ...(input.noisePaths ? { noisePaths: input.noisePaths } : {}),
            ...(input.ignoredArtifacts ? { ignoredArtifacts: input.ignoredArtifacts } : {}),
            ...(typeof input.activeMinutes === "number" ? { activeMinutes: input.activeMinutes } : {}),
            ...(expectedPlan ? { expectedPlan } : {}),
            ...(input.reviewedPaths?.length ? { reviewedPaths: input.reviewedPaths } : {}),
            ...(input.onlyBranches ? { onlyBranches: input.onlyBranches } : {}),
            ...(input.leftovers ? { leftovers: input.leftovers } : {}),
            ...(typeof input.maxNewPrs === "number" ? { maxNewPrs: input.maxNewPrs } : {}),
            onProgress: (done, total, path) => report({ done, total, current: path }),
          })
        )
        if (input.wait === false) {
          return { content: [{ type: "text", text: JSON.stringify(worktreeGcBackgroundView(job)) }] }
        }
        const waitMs = input.wait === true ? undefined : (input.waitMs ?? BACKGROUND_DEFAULT_WAIT_MS)
        if (waitMs !== undefined && (await timedOutWaiting(promise, waitMs))) {
          return { content: [{ type: "text", text: JSON.stringify(worktreeGcBackgroundView(job)) }] }
        }
        const result = await promise
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(result),
            },
          ],
        }
      } catch (err) {
        return {
          content: [
            {
              type: "text",
              text: `worktree_gc failed: ${err instanceof Error ? err.message : String(err)}`,
            },
          ],
          isError: true,
        }
      }
    },
  )

  server.tool(
    "worktree_gc_status",
    "Poll a worktree_gc run that fell back to the background (`wait: false`, " +
      "or it outlasted `waitMs`). While running: status + elapsed time and " +
      "`followUp.pollAfterMs`. When done: the same result `worktree_gc` " +
      "returns inline (plan or outcomes), also saved at `resultPath`. When " +
      "failed: the error.",
    {
      jobId: z.string().describe("Job id returned by `worktree_gc` (`wgc_…`)."),
    },
    async input => backgroundStatusResult("worktree_gc", worktreeGcJobs, input.jobId),
  )

  const branchGcKind = z.enum(["local", "remote", "orphan"])
  server.tool(
    "branch_gc",
    "Garbage-collect a repo's branches. DEFAULTS TO A DRY RUN: returns a plan " +
      "classifying every local branch, base-remote branch and orphan tracking " +
      "ref (refs/remotes/<ns>/* of a removed remote) as `reclaim` (work " +
      "provably in base: the head commit of a merged PR, merged, " +
      "squash-merged, patch-merged or content-merged; or an orphan ref whose " +
      "tip is a `refs/pull/<N>/head` of the base remote, `forge-mirror`), " +
      "`review` (unmerged, old enough, not protected — carries coverage, the " +
      "files not provably in base and `lineCoverage` (share of added lines " +
      "already in base) for a reviewer), or " +
      "`hold` (base/protected, checked out in a worktree or its remote twin, " +
      "open PR head, PR check unavailable, or younger than `minAgeDays`). " +
      "`apply: true` (requires explicit `scopes`) deletes only `reclaim` " +
      "entries, re-classifying each right before deleting it, and returns " +
      "the path of a restore log (sha + re-create command per deleted ref) " +
      "plus a top-level `status` and an `applySummary` (deleted / skipped / " +
      "failed counts per scope, and the restore log path). " +
      "A plan can take minutes on a big repo: as an MCP caller, pass " +
      "`wait: false` (or `waitMs: 40000`) and poll `branch_gc_status` with " +
      "the returned jobId instead of blocking. A `wait: false` (or `waitMs` " +
      "timed-out) response returns a jobId plus a `followUp` block naming the " +
      "poll tool and cadence — poll `branch_gc_status` with that jobId. " +
      "The finished reply is COMPACT by default: the summary (ref counts per " +
      "kind plus `distinct` branch-name counts), the plan metadata and one " +
      "page of entries (name, kind, sha, class, status, reclaimReason / " +
      "mergedPr / mergedPrMatch / holdReason / lineCoverage.pct / verdictGuard / headPr " +
      "when set), default 100 rows with `page.nextCursor`; pass it back as " +
      "`cursor` to read the next page of the SAME run (no re-run; the cursor " +
      "keeps the `section`, `classes`, `limit` and `full` it was created with). An " +
      "apply pages its outcomes by default (the large plan entries stay on " +
      "disk; pass `section: \"entries\"` to page those instead) and keeps the " +
      "restore log and `applySummary`. `fields` keeps only the named keys of " +
      "each full entry, `classes` filters entries, `full: true` returns whole " +
      "rows (alone: the whole unpaged result).",
    {
      repoRoot: z.string().optional().describe("Absolute path to the git repo. Wins over `workspaceSlug`."),
      workspaceSlug: z
        .string()
        .optional()
        .describe("Workspace slug from `agentproto workspace list`. The active workspace when omitted."),
      base: z
        .string()
        .optional()
        .describe("Base ref the work must be in. Default: the remote's default branch (`origin/HEAD`, else `origin/main` or `origin/master` when they exist); a repo with none fails with `no base`."),
      scopes: z
        .array(branchGcKind)
        .optional()
        .describe("Ref kinds to consider: local, remote, orphan. Default all three for a plan; REQUIRED for apply."),
      minAgeDays: mcpNumber
        .optional()
        .describe("Unmerged refs younger than this many days are held. Default 3."),
      includeReviewed: mcpBool
        .optional()
        .describe(
          "When true, a `review` ref whose stored verdict (branch_gc_verdict) has gate.agree=true for the SAME tip sha becomes `reclaim` (`reviewed`) — unless its line coverage is under `minLineCoverage`, then it stays `review` with `verdictGuard` (apply reports `refused-guard`). Below the guard, the `verified-pr` pass still reclaims a superseded verdict whose cited PR the forge confirms merged into base and that explains every uncovered file (`verifiedPr` on the entry and outcome; `verifiedPrRefusal` says why it did not). Default false.",
        ),
      requireOperatorBelowGuard: mcpBool
        .optional()
        .describe("Turn the `verified-pr` pass off: below `minLineCoverage` only an operator approval reclaims. Default false."),
      minLineCoverage: mcpNumber
        .optional()
        .describe("Percent (0-100) of a tip's added lines that must already be in base for `includeReviewed` to honour an agreeing verdict. Default 95."),
      anchor: z.string().optional().describe("Explicit anchor commit for a re-rooted base. Auto-detected when omitted."),
      fetch: mcpBool
        .optional()
        .describe("`false` skips `git fetch --prune` of the base remote (plan and apply), e.g. offline: every `remote` ref is then held (`stale-remote-refs`) unless FETCH_HEAD shows that remote was fetched within `maxFetchAgeHours`. A failed fetch always holds them. Default true."),
      maxFetchAgeHours: mcpNumber
        .optional()
        .describe("With `fetch: false`: every `remote` ref is held (`stale-remote-refs`) when the base remote's last fetch (FETCH_HEAD) is older than this many hours. Default 24."),
      apply: mcpBool.optional().describe("When true, EXECUTE the plan for `scopes`. Default false — a dry run."),
      wait: mcpBool
        .optional()
        .describe("Block until the gc finishes (default true — today's behaviour). false ⇒ return a jobId immediately; poll `branch_gc_status`."),
      waitMs: mcpNumber
        .optional()
        .describe("Block at most this many milliseconds, then fall back to background: returns `{ jobId, status: \"running\" }` to poll with `branch_gc_status`. Only meaningful with the default `wait: true`."),
      full: mcpBool
        .optional()
        .describe("Whole rows instead of the compact projection. Alone (no `fields`/`classes`/`section`/`limit`/`cursor`): the whole unpaged result. Default false."),
      fields: z.array(z.string()).optional().describe("Entries only: keep only these keys of each full entry (e.g. [\"name\", \"sha\", \"residualFiles\"])."),
      classes: z
        .array(z.enum(["reclaim", "review", "hold"]))
        .optional()
        .describe("Entries only: keep only entries of these classes (e.g. [\"review\"]). Counts in `summary` are unaffected."),
      section: z
        .enum(["entries", "outcomes"])
        .optional()
        .describe("Which list to page: plan `entries` or apply `outcomes`. Default `entries` for a plan, `outcomes` for an apply."),
      limit: mcpNumber.optional().describe(`Rows per page. Default 100, max ${BRANCH_GC_PAGE_MAX}.`),
      cursor: z
        .string()
        .optional()
        .describe("`page.nextCursor` from a previous reply: returns the next page of THAT run and slice without re-running the gc. The cursor's `section`/`classes`/`limit` win over any passed here, and a cursor made with `full: true` keeps whole rows; `fields` still shapes entries."),
    },
    async input => {
      const reply: BranchGcReplyInput = {
        ...(input.full !== undefined ? { full: input.full } : {}),
        ...(input.fields ? { fields: input.fields } : {}),
        ...(input.classes ? { classes: input.classes } : {}),
        ...(input.limit !== undefined ? { limit: input.limit } : {}),
        ...(input.section ? { section: input.section } : {}),
      }
      if (input.cursor !== undefined) {
        // Page an earlier run from its stored result, in memory or on disk.
        try {
          const { jobId, offset, section, classes, limit, full } = decodeBranchGcCursor(input.cursor)
          const job = branchGcJobs.get(jobId)
          const stored = job?.result ?? (await branchGcJobs.readResultFile(jobId))
          if (!stored) {
            return {
              content: [{ type: "text", text: `branch_gc: the run behind this cursor ('${jobId}') is gone; call branch_gc again without \`cursor\`.` }],
              isError: true,
            }
          }
          const page: BranchGcReplyInput = {
            ...reply,
            offset,
            ...(section !== undefined ? { section } : {}),
            ...(classes !== undefined ? { classes } : {}),
            ...(limit !== undefined ? { limit } : {}),
            ...(full ? { full } : {}),
          }
          return { content: [{ type: "text", text: JSON.stringify(branchGcReply(stored, page, jobId)) }] }
        } catch (err) {
          return { content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }], isError: true }
        }
      }
      if (!runBranchGc) {
        return {
          content: [
            {
              type: "text",
              text:
                "branch_gc is not enabled — the daemon was started without a " +
                "branch gc runner. The host must wire `runBranchGc` in createGateway.",
            },
          ],
          isError: true,
        }
      }
      const resolved = await resolveWorktreeQueryRoot({
        repoRoot: input.repoRoot,
        workspaceSlug: input.workspaceSlug,
      })
      if (!resolved.ok) {
        return { content: [{ type: "text", text: JSON.stringify({ error: resolved.error }) }], isError: true }
      }
      if (input.apply === true && !input.scopes?.length) {
        return {
          content: [{ type: "text", text: "branch_gc: `apply: true` requires explicit `scopes` (any of local, remote, orphan)." }],
          isError: true,
        }
      }
      try {
        const runInput: BranchGcRunInput = {
          repoRoot: resolved.repoRoot,
          apply: input.apply === true,
          includeReviewed: input.includeReviewed === true,
          ...(input.base ? { base: input.base } : {}),
          ...(input.scopes?.length ? { scopes: input.scopes } : {}),
          ...(input.minAgeDays !== undefined ? { minAgeDays: input.minAgeDays } : {}),
          ...(input.minLineCoverage !== undefined ? { minLineCoverage: input.minLineCoverage } : {}),
          ...(input.requireOperatorBelowGuard === true ? { requireOperatorBelowGuard: true } : {}),
          ...(input.anchor ? { anchor: input.anchor } : {}),
          ...(input.maxFetchAgeHours !== undefined ? { maxFetchAgeHours: input.maxFetchAgeHours } : {}),
          ...(input.fetch === false ? { fetch: false } : {}),
        }
        const { job, promise } = branchGcJobs.start(async () => withBranchGcApplySummary(await runBranchGc(runInput)))
        if (input.wait === false) {
          return { content: [{ type: "text", text: JSON.stringify(branchGcBackgroundView(job)) }] }
        }
        if (input.waitMs !== undefined && (await timedOutWaiting(promise, input.waitMs))) {
          return { content: [{ type: "text", text: JSON.stringify(branchGcBackgroundView(job)) }] }
        }
        const result = await promise
        return { content: [{ type: "text", text: JSON.stringify(branchGcReply(result, reply, job.id)) }] }
      } catch (err) {
        return {
          content: [{ type: "text", text: `branch_gc failed: ${err instanceof Error ? err.message : String(err)}` }],
          isError: true,
        }
      }
    },
  )

  server.tool(
    "branch_gc_status",
    "Poll a branch_gc run started with `wait: false` (or one that fell back to " +
      "the background via `waitMs`). While running: status + elapsed time. When " +
      "done: the plan's own summary (plus, for an apply, `applySummary` — " +
      "deleted/skipped/failed per scope and the restore log path) and the path " +
      "of the full result saved on disk (`resultPath`). The full result is " +
      "too big to return whole, so `full: true` (or any of `section`, " +
      "`classes`, `scopes`, `results`, `limit`, `cursor`) returns ONE filtered " +
      "page of it: `result` (summary + plan metadata + the selected list) and " +
      "`page { section, total, returned, nextCursor }` — default 100 rows, " +
      "pass `nextCursor` back as `cursor` for the next page. Use " +
      "`classes: [\"reclaim\"]` to see only what an apply would delete. " +
      "While running the view carries `followUp.pollAfterMs` (poll every " +
      "30 s). When failed: the error.",
    {
      jobId: z.string().describe("Job id returned by `branch_gc` (`bgc_…`)."),
      full: mcpBool.optional().describe("Include a filtered/paged slice of the full result (see description). Implied by any other slice param. Default false."),
      section: z
        .enum(["entries", "outcomes"])
        .optional()
        .describe("Which list to return: plan `entries` or apply `outcomes`. Default `entries` for a plan, `outcomes` for an apply."),
      classes: z
        .array(z.enum(["reclaim", "review", "hold"]))
        .optional()
        .describe("Entries only: keep these classes (e.g. [\"reclaim\"])."),
      scopes: z.array(branchGcKind).optional().describe("Keep these ref kinds (local, remote, orphan)."),
      results: z
        .array(
          z.enum(["deleted", "held", "skipped-review", "refused-guard", "aborted-moved", "aborted-vanished", "aborted-reclassified", "failed"]),
        )
        .optional()
        .describe("Outcomes only: keep these outcome results."),
      limit: mcpNumber.optional().describe(`Rows per page. Default 100, max ${BRANCH_GC_PAGE_MAX}.`),
      cursor: z
        .string()
        .optional()
        .describe("`page.nextCursor` from the previous `branch_gc_status` page (not a `branch_gc` cursor: the two formats are not interchangeable)."),
    },
    async input => {
      const wantsSlice =
        input.full === true ||
        input.section !== undefined ||
        input.classes !== undefined ||
        input.scopes !== undefined ||
        input.results !== undefined ||
        input.limit !== undefined ||
        input.cursor !== undefined
      const slice: BranchGcResultSliceInput | undefined = wantsSlice
        ? {
            ...(input.section ? { section: input.section } : {}),
            ...(input.classes ? { classes: input.classes } : {}),
            ...(input.scopes ? { scopes: input.scopes } : {}),
            ...(input.results ? { results: input.results } : {}),
            ...(input.limit !== undefined ? { limit: input.limit } : {}),
            ...(input.cursor !== undefined ? { cursor: input.cursor } : {}),
          }
        : undefined
      const doneView = (...args: Parameters<typeof branchGcDoneView>): { content: Array<{ type: "text"; text: string }>; isError?: boolean } => {
        try {
          return { content: [{ type: "text", text: JSON.stringify(branchGcDoneView(...args)) }] }
        } catch (err) {
          return { content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }], isError: true }
        }
      }
      const job = branchGcJobs.get(input.jobId)
      if (!job) {
        // The map is per-process: an id from a prior daemon lifetime (or one
        // whose map entry was already evicted) is not in it — but the job's
        // full result is still on disk. Fall back to the result file before
        // declaring the job lost.
        const parsed = await branchGcJobs.readResultFile(input.jobId)
        if (!parsed) {
          return {
            content: [
              {
                type: "text",
                text: `branch_gc job '${input.jobId}' not found (no running job and no result file at ${branchGcJobs.resultPathFor(input.jobId)})`,
              },
            ],
            isError: true,
          }
        }
        return doneView(input.jobId, branchGcJobs.resultPathFor(input.jobId), parsed, slice)
      }
      if (job.status !== "done") {
        return { content: [{ type: "text", text: JSON.stringify(branchGcJobs.progressView(job)) }] }
      }
      return doneView(job.id, job.resultPath, job.result!, slice, job.endedAt)
    },
  )

  server.tool(
    "sandbox_checkpoint_gc",
    "Garbage-collect stale `agentproto-checkpoint/*` refs on a repo's remote " +
      "(the uncommitted-work snapshots a dead sandbox left behind). DEFAULTS " +
      "TO A DRY RUN and classifies every ref against its work branch: `safe` " +
      "(the work it rescued is provably elsewhere — the work branch's PR is " +
      "merged/closed, or the snapshot's content is verbatim in the work " +
      "branch/base, or the parent merged plus the snapshot was clean, or " +
      "squash-/patch-merged), `keep` (no proof — possibly the only copy of " +
      "that work), or `unknown` (objects not fetched / no adjudication base). " +
      "`apply: true` deletes only `safe` refs, RE-PLANNING and " +
      "re-classifying every ref immediately before deleting it, and returns " +
      "`applySummary` (deleted/skipped/failed) plus the full result saved to " +
      "`resultPath`. A sweep can outlast an MCP caller's timeout: pass " +
      "`wait: false` (or `waitMs`) and poll `sandbox_checkpoint_gc_status` " +
      "with the returned jobId.",
    {
      repoRoot: z.string().optional().describe("Absolute path to the git repo. Wins over `workspaceSlug`."),
      workspaceSlug: z
        .string()
        .optional()
        .describe("Workspace slug from `agentproto workspace list`. The active workspace when omitted."),
      remote: z.string().optional().describe("Remote to sweep. Default `origin`."),
      base: z.string().optional().describe("Content adjudication base. Default the repo's detected default branch as `origin/<default>`."),
      apply: mcpBool.optional().describe("When true, EXECUTE the fresh plan and delete `safe` refs. Default false — a dry run."),
      wait: mcpBool
        .optional()
        .describe("Block until the sweep finishes (default true). false ⇒ return a jobId immediately; poll `sandbox_checkpoint_gc_status`."),
      waitMs: mcpNumber
        .optional()
        .describe("Block at most this many milliseconds, then fall back to background: returns `{ jobId, status: \"running\" }` to poll with `sandbox_checkpoint_gc_status`. Only meaningful with the default `wait: true`."),
    },
    async input => {
      if (!runSandboxCheckpointGcSweep) {
        return {
          content: [
            {
              type: "text",
              text:
                "sandbox_checkpoint_gc is not enabled — the daemon was started " +
                "without a sandbox checkpoint gc runner. The host must wire " +
                "`runSandboxCheckpointGcSweep` in createGateway.",
            },
          ],
          isError: true,
        }
      }
      const resolved = await resolveWorktreeQueryRoot({
        repoRoot: input.repoRoot,
        workspaceSlug: input.workspaceSlug,
      })
      if (!resolved.ok) {
        return { content: [{ type: "text", text: JSON.stringify({ error: resolved.error }) }], isError: true }
      }
      try {
        const runInput: SandboxCheckpointGcRunInput = {
          repoRoot: resolved.repoRoot,
          apply: input.apply === true,
          ...(input.base ? { base: input.base } : {}),
          ...(input.remote ? { remote: input.remote } : {}),
        }
        const { job, promise } = sandboxCheckpointGcJobs.start(async () =>
          withSandboxCheckpointGcApplySummary(await runSandboxCheckpointGcSweep(runInput)),
        )
        if (input.wait === false) {
          return { content: [{ type: "text", text: JSON.stringify(sandboxCheckpointGcBackgroundView(job)) }] }
        }
        if (input.waitMs !== undefined && (await timedOutWaiting(promise, input.waitMs))) {
          return { content: [{ type: "text", text: JSON.stringify(sandboxCheckpointGcBackgroundView(job)) }] }
        }
        const result = await promise
        return { content: [{ type: "text", text: JSON.stringify(result) }] }
      } catch (err) {
        return {
          content: [{ type: "text", text: `sandbox_checkpoint_gc failed: ${err instanceof Error ? err.message : String(err)}` }],
          isError: true,
        }
      }
    },
  )

  server.tool(
    "sandbox_checkpoint_gc_status",
    "Poll a sandbox_checkpoint_gc run started with `wait: false` (or one that " +
      "fell back to the background via `waitMs`). While running: status + " +
      "elapsed time. When done: the plan's `summary` (safe/keep/unknown " +
      "counts; plus `applySummary` deleted/skipped/failed on an apply) and the " +
      "path of the full result saved on disk (`resultPath`). While running " +
      "the view carries `followUp.pollAfterMs` (poll every 30 s). When failed: " +
      "the error.",
    {
      jobId: z.string().describe("Job id returned by `sandbox_checkpoint_gc` (`scg_…`)."),
    },
    async input => {
      const job = sandboxCheckpointGcJobs.get(input.jobId)
      if (!job) {
        // A job from a prior daemon lifetime is not in the map, but its full
        // result is still on disk — fall back to the file before declaring it lost.
        const parsed = await sandboxCheckpointGcJobs.readResultFile(input.jobId)
        if (!parsed) {
          return {
            content: [
              {
                type: "text",
                text: `sandbox_checkpoint_gc job '${input.jobId}' not found (no running job and no result file at ${sandboxCheckpointGcJobs.resultPathFor(input.jobId)})`,
              },
            ],
            isError: true,
          }
        }
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                sandboxCheckpointGcDoneView(
                  input.jobId,
                  sandboxCheckpointGcJobs.resultPathFor(input.jobId),
                  parsed,
                ),
              ),
            },
          ],
        }
      }
      if (job.status !== "done") {
        return { content: [{ type: "text", text: JSON.stringify(sandboxCheckpointGcJobs.progressView(job)) }] }
      }
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(sandboxCheckpointGcDoneView(job.id, job.resultPath, job.result!, job.endedAt)),
          },
        ],
      }
    },
  )

  server.tool(
    "sandbox_list",
    "List the boxes every concrete sandbox provider still holds, tagged " +
      "with their provider and optionally joined with usage windows. " +
      "Deduplicates on provider + id and merges duplicate rows. Each " +
      "provider is read independently: one that is unavailable, cannot " +
      "enumerate its boxes, or throws is reported in `notScanned`/`errors` " +
      "and never fails the call or hides another provider's rows. `totals` " +
      "sums active/vcpu/gib seconds and EUR cost; a window with no cost " +
      "model is excluded and sets `totals.costPartial`. Defaults to every " +
      "concrete provider (`auto` is never listed) and, with no `from`/`to`, " +
      "to the last 24 hours of usage.",
    {
      providers: z
        .array(z.string())
        .optional()
        .describe("Provider slugs to list. Defaults to every concrete provider."),
      includeUsage: mcpBool
        .optional()
        .describe("Also read usage windows from each provider that has a usage ledger. Default false."),
      from: z.string().optional().describe("Usage window start (ISO-8601). Defaults to 24h before `to`."),
      to: z.string().optional().describe("Usage window end (ISO-8601). Defaults to now."),
    },
    async input => {
      try {
        const resolveProvider =
          opts.resolveSandboxProvider ??
          makeSandboxResolver(makeSandboxCredsStore())
        const result = await collectSandboxInventory({
          ...(input.providers && input.providers.length > 0 ? { providers: input.providers } : {}),
          resolveProvider,
          includeUsage: input.includeUsage === true,
          ...(input.from !== undefined ? { from: input.from } : {}),
          ...(input.to !== undefined ? { to: input.to } : {}),
        })
        return { content: [{ type: "text", text: JSON.stringify(result) }] }
      } catch (err) {
        return {
          content: [
            { type: "text", text: `sandbox_list failed: ${err instanceof Error ? err.message : String(err)}` },
          ],
          isError: true,
        }
      }
    },
  )

  server.tool(
    "sandbox_gc",
    "Reap ORPHAN sandbox boxes: boxes a PROVIDER's control plane still " +
      "holds (and still charges RAM for) that the daemon's sandbox registry " +
      "never knew and that no LIVE session references. The computer " +
      "controller is the case that matters: a stale box keeps its memory " +
      "(and its session slots) pinned on the host, and every later launch " +
      "then fails with \"host capacity\". A box held by a live session is " +
      "NEVER a candidate, and neither is a box that is younger than the " +
      "15-minute grace window or that the provider still counts a session " +
      "on (`includeAttached` lifts that last check). DEFAULTS TO A DRY " +
      "RUN: it lists the orphan boxes " +
      "with their state, age (when known) and the RAM they hold (when the " +
      "provider reports it). `apply: true` deletes them on the provider, " +
      "forced, because a stale provider-side session slot would otherwise " +
      "make the provider refuse the destroy. One provider failing (a " +
      "controller that is down) is reported as `providerErrors` and never " +
      "stops the sweep of the others. By default only `computer` is swept: " +
      "its controller scopes boxes to this daemon's tenant. `e2b` is on a " +
      "shared account and its provider writes no daemon marker at boot, so " +
      "it is NEVER swept (even when named explicitly) and is reported in " +
      "`notScanned`: every other daemon's, machine's or CI's box would " +
      "otherwise look like an orphan here.",
    {
      apply: mcpBool
        .optional()
        .describe("When true, DELETE the orphan boxes on their provider (forced). Default false - a dry run."),
      includeAttached: mcpBool
        .optional()
        .describe(
          "When true, ALSO propose the boxes the provider still counts an " +
            "attached session on (the default is to leave them alone: they may be in use).",
        ),
      providers: z
        .array(z.string())
        .optional()
        .describe(
          "Provider slugs to sweep. Defaults to `computer` only (its " +
            "controller scopes boxes to this daemon's tenant). `e2b` is " +
            "refused with a `notScanned` reason because it writes no daemon " +
            "marker and its account is shared.",
        ),
    },
    async input => {
      try {
        const resolveProvider =
          opts.resolveSandboxProvider ??
          makeSandboxResolver(makeSandboxCredsStore())
        const liveSessions = registry
          .list({ includeArchived: false })
          .map(s => ({
            id: s.id,
            status: s.status,
            ...(s.sandboxId !== undefined ? { sandboxId: s.sandboxId } : {}),
          }))
        const pass = await runSandboxOrphanGcPass({
          resolveProvider: async slug => {
            const handle = await resolveProvider(slug)
            if (!handle) return null
            return handle as unknown as SandboxGcProviderHandle
          },
          providerSlugs:
            input.providers && input.providers.length > 0
              ? input.providers
              : DEFAULT_SANDBOX_GC_PROVIDER_SLUGS,
          registryBoxIds: new Set(readSandboxLedger().map(e => e.sandboxId)),
          liveBoxIds: liveSessionBoxIds(liveSessions),
          includeAttached: input.includeAttached === true,
          apply: input.apply === true,
        })
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                applied: input.apply === true,
                candidates: pass.candidates,
                providerErrors: pass.providerErrors,
                scanned: pass.scanned,
                notScanned: pass.notScanned,
                deleted: pass.deleted,
                failed: pass.failed,
              }),
            },
          ],
        }
      } catch (err) {
        return {
          content: [
            { type: "text", text: `sandbox_gc failed: ${err instanceof Error ? err.message : String(err)}` },
          ],
          isError: true,
        }
      }
    },
  )

  const branchVerdictEnum = z.enum(["obsolete", "superseded", "salvage", "in-progress", "unclear"])
  server.tool(
    "branch_gc_verdict",
    "Record one reviewer verdict for a branch tip, keyed by repo + tip sha " +
      "(a verdict for a tip that later moves is ignored). `gate.agree: true` " +
      "is what lets `branch_gc` with `includeReviewed` reclaim an unmerged " +
      "ref, and it must cite evidence. An `operator` block records a human " +
      "approval that bypasses `branch_gc`'s line-coverage guard for this " +
      "exact tip (recorded with `recordedAt`); it is accepted only on the " +
      "operator surface, never from an agent session. This tool only stores " +
      "verdicts; it never deletes anything.",
    {
      repoRoot: z.string().optional().describe("Absolute path to the git repo. Wins over `workspaceSlug`."),
      workspaceSlug: z.string().optional().describe("Workspace slug. The active workspace when omitted."),
      name: z.string().describe("Branch name the verdict is about (informational; the key is the sha)."),
      sha: z.string().describe("Full tip sha that was reviewed."),
      triage: z.object({
        verdict: branchVerdictEnum,
        confidence: mcpNumber.describe("0..1"),
        reason: z.string(),
        salvage: z.string().optional().describe("What is worth keeping, if anything."),
        prTitle: z.string().optional().describe("salvage only: the PR title you propose for the work worth keeping (max 120 chars, imperative, no trailing period)."),
      }),
      gate: z
        .object({
          agree: mcpBool.describe("true only if deleting the branch loses nothing of value"),
          verdict: branchVerdictEnum,
          reason: z.string(),
          evidence: z.array(z.string()).describe("Concrete shas/paths. Required non-empty when agree is true."),
        })
        .optional(),
      landedIn: z
        .array(
          z.object({
            pr: mcpNumber.describe("PR number that landed this tip's work."),
            commit: z.string().optional().describe("The commit on base it landed as (hex sha, 7+ chars)."),
          }),
        )
        .optional()
        .describe(
          "Superseded verdicts only: the merged PR(s) that landed this tip's work. `branch_gc`'s verified-pr pass checks them with the forge and lets the tip past the line-coverage guard when every uncovered file is explained.",
        ),
      reviewer: z.string().describe("Who reviewed, e.g. `claude-sonnet reviewer`."),
      operator: z
        .object({
          by: z.string().describe("Who approved deletion of this exact tip. Must differ from `reviewer`."),
          note: z.string().optional().describe("Why the operator approved despite the guard."),
        })
        .optional()
        .describe("Human operator approval: lets `includeReviewed` reclaim even when the line-coverage guard refuses. Stored with `recordedAt`."),
    },
    async input => {
      if (!recordBranchGcVerdict) {
        return {
          content: [
            {
              type: "text",
              text:
                "branch_gc_verdict is not enabled — the host must wire `recordBranchGcVerdict` in createGateway.",
            },
          ],
          isError: true,
        }
      }
      const resolved = await resolveWorktreeQueryRoot({
        repoRoot: input.repoRoot,
        workspaceSlug: input.workspaceSlug,
      })
      if (!resolved.ok) {
        return { content: [{ type: "text", text: JSON.stringify({ error: resolved.error }) }], isError: true }
      }
      try {
        const { repoRoot: _r, workspaceSlug: _w, operator, ...verdict } = input
        // Operator approval is a different trust boundary from the review. A
        // session is identified here by the daemon-verified caller identity
        // (`?callerSessionId=` or a scoped mount's owner), never by a tool
        // argument, so an automated reviewer cannot self-certify the guard
        // override. The operator root MCP surface arrives with no caller and
        // may set it; `POST /branches/gc/verdict` refuses it (no identity).
        if (operator && effectiveCallerSessionId(callerScope, callerSessionId) !== undefined) {
          return {
            content: [
              {
                type: "text",
                text: "branch_gc_verdict failed: operator approval must be recorded through the operator surface, not by a session",
              },
            ],
            isError: true,
          }
        }
        // A reviewer names its review worktree; the verdict keys on the repo.
        const repoRoot = await ownerRepoOfReviewWorktree(resolved.repoRoot)
        const record = await recordBranchGcVerdict({ repoRoot, verdict: { ...verdict, ...(operator ? { operator } : {}) } })
        return { content: [{ type: "text", text: JSON.stringify({ recorded: true, record }) }] }
      } catch (err) {
        return {
          content: [{ type: "text", text: `branch_gc_verdict failed: ${err instanceof Error ? err.message : String(err)}` }],
          isError: true,
        }
      }
    },
  )

  server.tool(
    "branch_gc_verdict_get",
    "Read the stored reviewer verdict (branch_gc_verdict) for one branch tip, " +
      "keyed by repo + tip sha. Returns `{ sha, found, missing, record }` — " +
      "`record` is null when no verdict exists for that exact sha. Read-only.",
    {
      repoRoot: z.string().optional().describe("Absolute path to the git repo. Wins over `workspaceSlug`."),
      workspaceSlug: z.string().optional().describe("Workspace slug. The active workspace when omitted."),
      sha: z.string().describe("Full tip sha to look up."),
    },
    async input => {
      if (!readBranchGcVerdict) {
        return {
          content: [
            {
              type: "text",
              text: "branch_gc_verdict_get is not enabled — the host must wire `readBranchGcVerdict` in createGateway.",
            },
          ],
          isError: true,
        }
      }
      const resolved = await resolveWorktreeQueryRoot({ repoRoot: input.repoRoot, workspaceSlug: input.workspaceSlug })
      if (!resolved.ok) {
        return { content: [{ type: "text", text: JSON.stringify({ error: resolved.error }) }], isError: true }
      }
      try {
        const repoRoot = await ownerRepoOfReviewWorktree(resolved.repoRoot)
        const record = await readBranchGcVerdict({ repoRoot, sha: input.sha })
        // `missing` is the plain-truthy mirror of `!found`, so a workflow
        // `branch` step's bare-ref `when` can test it directly.
        return {
          content: [
            { type: "text", text: JSON.stringify({ sha: input.sha, found: record !== null, missing: record === null, record }) },
          ],
        }
      } catch (err) {
        return {
          content: [{ type: "text", text: `branch_gc_verdict_get failed: ${err instanceof Error ? err.message : String(err)}` }],
          isError: true,
        }
      }
    },
  )

  server.tool(
    "branch_gc_restore",
    "Re-create refs a `branch_gc` apply deleted, from its restore log " +
      "(`restoreLog` of the apply, `~/.agentproto/branch-gc/<repo>/restore-*.json`) into " +
      "the repo named by `repoRoot`/`workspaceSlug`, which must be the log's own repo. " +
      "Commands are rebuilt from the log's validated fields, never run from it: " +
      "local refs with `git branch`, remote refs pushed back to their remote " +
      "(or, `localOnly`, as a local branch), orphan refs with update-ref. A ref " +
      "that exists at another sha is refused, never overwritten. By default the " +
      "operator approval of each restored tip's stored verdict is dropped, so the " +
      "next `includeReviewed` run re-judges it instead of deleting it again.",
    {
      repoRoot: z.string().optional().describe("Absolute path to the git repo the log belongs to. Wins over `workspaceSlug`."),
      workspaceSlug: z.string().optional().describe("Workspace slug. The active workspace when both are omitted."),
      logPath: z.string().describe("Absolute path of the restore log."),
      shas: z.array(z.string()).optional().describe("Only these tips (full sha or a 7+ char prefix). Default every entry."),
      localOnly: mcpBool.optional().describe("Re-create remote-kind refs as local branches instead of pushing them back. Default false."),
      dryRun: mcpBool.optional().describe("Report what would be re-created; touch nothing. Default false."),
      keepApproval: mcpBool.optional().describe("Keep the operator approval on restored tips. Default false."),
    },
    async input => {
      if (!restoreBranchGc) {
        return {
          content: [{ type: "text", text: "branch_gc_restore is not enabled: the host must wire `restoreBranchGc` in createGateway." }],
          isError: true,
        }
      }
      const resolved = await resolveWorktreeQueryRoot({ repoRoot: input.repoRoot, workspaceSlug: input.workspaceSlug })
      if (!resolved.ok) {
        return { content: [{ type: "text", text: JSON.stringify({ error: resolved.error }) }], isError: true }
      }
      try {
        refuseSecretRead(input.logPath)
        const result = await restoreBranchGc({
          logPath: input.logPath,
          repoRoot: resolved.repoRoot,
          ...(input.shas?.length ? { shas: input.shas } : {}),
          ...(input.localOnly === true ? { localOnly: true } : {}),
          ...(input.dryRun === true ? { dryRun: true } : {}),
          ...(input.keepApproval === true ? { keepApproval: true } : {}),
        })
        return { content: [{ type: "text", text: JSON.stringify(result) }] }
      } catch (err) {
        return {
          content: [{ type: "text", text: `branch_gc_restore failed: ${err instanceof Error ? err.message : String(err)}` }],
          isError: true,
        }
      }
    },
  )

  server.tool(
    "branch_gc_review_worktree",
    "Create or remove disposable DETACHED review worktrees for branch review " +
      "(the maintain workflow gives every reviewer its own, so nothing a " +
      "reviewer does can touch the live checkout). `add` checks out `sha` at " +
      "`path`; `remove` force-removes every path in `paths` (missing ones are " +
      "fine) and prunes. Every path must be a direct child of the review root " +
      "under the OS tmp dir — this tool can never remove the repo itself or a " +
      "human's worktree.",
    {
      repoRoot: z.string().optional().describe("Absolute path to the git repo. Wins over `workspaceSlug`."),
      workspaceSlug: z.string().optional().describe("Workspace slug. The active workspace when omitted."),
      action: z.enum(["add", "remove"]),
      path: z.string().optional().describe("`add`: where to create the worktree."),
      sha: z.string().optional().describe("`add`: the commit to check out (detached)."),
      paths: z.array(z.string()).optional().describe("`remove`: worktrees to remove."),
    },
    async input => {
      const resolved = await resolveWorktreeQueryRoot({ repoRoot: input.repoRoot, workspaceSlug: input.workspaceSlug })
      if (!resolved.ok) {
        return { content: [{ type: "text", text: JSON.stringify({ error: resolved.error }) }], isError: true }
      }
      try {
        if (input.action === "add") {
          if (!input.path || !input.sha) throw new Error("`add` needs `path` and `sha`")
          const out = await addReviewWorktree({ repoRoot: resolved.repoRoot, path: input.path, sha: input.sha })
          return { content: [{ type: "text", text: JSON.stringify(out) }] }
        }
        const out = await removeReviewWorktrees({ repoRoot: resolved.repoRoot, paths: input.paths ?? [] })
        return { content: [{ type: "text", text: JSON.stringify(out) }] }
      } catch (err) {
        return {
          content: [{ type: "text", text: `branch_gc_review_worktree failed: ${err instanceof Error ? err.message : String(err)}` }],
          isError: true,
        }
      }
    },
  )

}
