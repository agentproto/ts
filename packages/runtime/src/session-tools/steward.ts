import { z } from "zod"
import type { SessionDescriptor } from "../sessions/types.js"
import { collectSubtree } from "../agent-tools.js"
import { OUTCOME_SUMMARY_MAX, readLastAssistantTextSync, trimOutcomeText } from "../lifecycle/outcome.js"
import { outcomeDetailShape } from "../lifecycle/outcome-detail-schema.js"
import { processTreeRss } from "../host/process-memory.js"
import { planSessionWrapup, type SessionWrapupClass, type SessionWrapupSignals } from "../lifecycle/wrapup.js"
import { buildSessionEvidence, readLastMessageTimesSync, readRecentToolCallRecordsSync, readRecentTurnsSync, summarizeToolCalls } from "../sessions/evidence.js"
import { judgeSessionWithJev, resolveJevApiKey, resolveJevConfig } from "../jev-client.js"
import { sessionWorktreeScope, type WorktreeStatusView } from "../git/status.js"
import { timedOutWaiting } from "../automation/background-jobs.js"
import { sessionRefSchema } from "../sessions/ref.js"
import { publicSessionDescriptor } from "../sessions/descriptor-public.js"
import type { SessionToolsContext } from "./context.js"
import { BACKGROUND_DEFAULT_WAIT_MS, STEWARD_RULES_JUDGE, backgroundStatusResult, mcpBool, mcpNumber, pickOutcomeDetail, resolveSessionDesc, sessionGcBackgroundView, sessionGcJobs, sessionRefQuery, sessionWrapupApplyBackgroundView, sessionWrapupApplyJobs, sessionWrapupBackgroundView, sessionWrapupJobs, type SessionGcResult, type SessionWrapupApplyResult, type SessionWrapupPlanResult } from "./helpers.js"

/** Registers this family's tools (moved verbatim out of the former single registrar; order is preserved by the caller). */
export function registerStewardTools(ctx: SessionToolsContext): void {
  const { server, registry, callerScope, callerSessionId, listWorktreeStatuses } = ctx
  // ── session_gc — bulk housekeeping over terminal sessions ─────
  server.tool(
    "session_gc",
    "Bulk garbage-collect TERMINAL-status sessions (exited/killed/error) so " +
      "the list stops accumulating dead rows. Default ARCHIVES them (reversible " +
      "— hidden from the default view, still readable + importable). `forget:true` " +
      "instead DROPS each descriptor to reclaim `~/.agentproto/sessions.json` " +
      "space; the harness native conversation on disk survives and stays " +
      "importable. NEVER touches a live (running/starting) session. " +
      "`olderThanDays` keeps anything more recent. A scoped orchestrator only " +
      "GCs its own subtree. `retention:true` instead runs the ON-DISK retention " +
      "pass: it DELETES terminal session dirs (~/.agentproto/sessions/<id>, " +
      "transcript included — irreversible) past their age — review lanes after " +
      "`reviewMaxAgeDays` (default: daemon.reviewSessionRetentionDays, 7), " +
      "every other session only when `maxAgeDays` (default: " +
      "daemon.sessionRetentionDays, off) is set. Never live, pinned, keepAlive, " +
      "or an ancestor of a live session. `adapterCaches:true` instead reclaims " +
      "the CACHE content of dead sessions' adapter-config dirs " +
      "(~/.agentproto/adapter-config/<id>: pnpm store, opencode snapshot/" +
      "tool-output/log) once the lineage is quiet for `maxAgeDays` (default: " +
      "daemon.adapterCacheRetentionDays, 1); what a resume reads is kept. " +
      "Pair with `dryRun:true` to preview; returns counts + ids. On a large " +
      "registry pass `wait:false` (or `waitMs`) to get a `jobId` back at once " +
      "and poll `session_gc_status` instead of holding the MCP call open.",
    {
      olderThanDays: z
        .number()
        .positive()
        .optional()
        .describe(
          "Only GC sessions whose end (or start) is older than this many days. " +
            "Omit to GC every terminal session."
        ),
      forget: z
        .boolean()
        .optional()
        .describe(
          "Drop the descriptor entirely (reclaim disk) instead of archiving. The " +
            "native conversation on disk is untouched. Default false = archive."
        ),
      retention: mcpBool
        .optional()
        .describe(
          "Run the on-disk retention pass instead of archive/forget: DELETE " +
            "terminal session dirs past their age threshold. Irreversible."
        ),
      adapterCaches: mcpBool
        .optional()
        .describe(
          "Reclaim dead sessions' adapter-config cache content (pnpm store, " +
            "opencode snapshot/tool-output/log) instead of archive/forget. " +
            "Resume data is kept."
        ),
      dryRun: mcpBool
        .optional()
        .describe(
          "With `retention:true` or `adapterCaches:true`: report what would be deleted, delete nothing."
        ),
      reviewMaxAgeDays: z
        .number()
        .optional()
        .describe(
          "With `retention:true`: age (days) after which a terminal review-lane " +
            "session dir is deleted. Default: daemon.reviewSessionRetentionDays (7). " +
            "0 disables the review rule."
        ),
      maxAgeDays: z
        .number()
        .optional()
        .describe(
          "With `retention:true`: age (days) after which ANY terminal session " +
            "dir is deleted. Default: daemon.sessionRetentionDays (off). 0 disables. " +
            "With `adapterCaches:true`: quiet days before a dead lineage's caches " +
            "go. Default: daemon.adapterCacheRetentionDays (1)."
        ),
      wait: mcpBool
        .optional()
        .describe(
          "Block until the gc finishes (default true). false => return " +
            "`{ jobId, status: \"running\", followUp }` at once; poll `session_gc_status`."
        ),
      waitMs: z
        .number()
        .int()
        .positive()
        .optional()
        .describe(
          "Block at most this many milliseconds, then fall back to the background " +
            "(`{ jobId, status: \"running\" }`, poll `session_gc_status`). Only with the default `wait: true`."
        ),
    },
    async input => {
      const runGc = async (): Promise<SessionGcResult> => {
        // Yield first: `gcSessions` is synchronous, so without this a
        // `wait:false` caller would only get its jobId after the whole pass.
        await new Promise<void>(resolve => setImmediate(resolve))
        const onlyIds = callerScope
          ? collectSubtree(callerScope.ownerSessionId, registry.list({ includeArchived: true }))
          : undefined
        if (input.adapterCaches) {
          return registry.pruneAdapterConfigCaches({
            ...(input.dryRun ? { dryRun: true } : {}),
            ...(input.maxAgeDays !== undefined ? { maxAgeDays: input.maxAgeDays } : {}),
            ...(onlyIds ? { onlyIds } : {}),
          })
        }
        if (input.retention) {
          return registry.pruneSessionDirs({
            ...(input.dryRun ? { dryRun: true } : {}),
            ...(input.reviewMaxAgeDays !== undefined ? { reviewMaxAgeDays: input.reviewMaxAgeDays } : {}),
            ...(input.maxAgeDays !== undefined ? { maxAgeDays: input.maxAgeDays } : {}),
            ...(onlyIds ? { onlyIds } : {}),
          })
        }
        return registry.gcSessions({
          ...(input.olderThanDays !== undefined ? { olderThanDays: input.olderThanDays } : {}),
          ...(input.forget ? { forget: true } : {}),
          ...(onlyIds ? { onlyIds } : {}),
        })
      }
      try {
        const { job, promise } = sessionGcJobs.start(runGc)
        if (input.wait === false) {
          return { content: [{ type: "text", text: JSON.stringify(sessionGcBackgroundView(job)) }] }
        }
        if (input.waitMs !== undefined && (await timedOutWaiting(promise, input.waitMs))) {
          return { content: [{ type: "text", text: JSON.stringify(sessionGcBackgroundView(job)) }] }
        }
        return { content: [{ type: "text", text: JSON.stringify(await promise) }] }
      } catch (err) {
        return {
          content: [{ type: "text", text: `session_gc failed: ${err instanceof Error ? err.message : String(err)}` }],
          isError: true,
        }
      }
    }
  )

  server.tool(
    "session_gc_status",
    "Poll a session_gc run that went to the background (`wait: false`, or it " +
      "outlasted `waitMs`). While running: status, elapsed time and " +
      "`followUp.pollAfterMs`. When done: the same result `session_gc` returns " +
      "inline, also saved at `resultPath`. When failed: the error.",
    {
      jobId: z.string().describe("Job id returned by `session_gc` (`sgc_…`)."),
    },
    async input => backgroundStatusResult("session_gc", sessionGcJobs, input.jobId),
  )

  // ── session_wrapup_plan / session_wrapup_apply — session steward ─────
  // (FIX-9A part 4). All classification logic lives in `planSessionWrapup`
  // (session-wrapup.ts, pure, zero LLM calls) — this is just the transport
  // + the live-signal gathering the pure planner can't do itself (worktree
  // merge status, a transcript tail read, RSS). FIX-9B adds a judge agent
  // for the ambiguous `judge` class; nothing here ever calls one.

  const WRAPUP_STUCK_STARTING_MS = 10 * 60_000
  const wrapupCallerSessionId = callerSessionId ?? callerScope?.ownerSessionId

  const isWrapupCandidate = (d: SessionDescriptor): boolean =>
    d.kind === "agent-cli" && (d.status === "running" || d.status === "starting")

  const isStuckStarting = (d: SessionDescriptor, nowMs: number): boolean => {
    if (d.status !== "starting" || d.pid !== null) return false
    const tsStr = d.lastActivityAt ?? d.startedAt
    const ts = tsStr ? Date.parse(tsStr) : Number.NaN
    return Number.isFinite(ts) && nowMs - ts >= WRAPUP_STUCK_STARTING_MS
  }

  /** Gather everything `planSessionWrapup` needs but can't compute itself:
   *  worktree merge status (one `listWorktreeStatuses` call per distinct
   *  repo root, batched across every candidate in that repo), parent-ended,
   *  a pending tool call, the stuck-starting check, a transcript tail, and
   *  RSS (one `ps` call for every candidate with a pid, via `processTreeRss`
   *  — Part 1). Returns the full session universe (needed for parent-alive
   *  lookups) with `rssBytes` merged onto the candidates that have it. */
  const gatherWrapupInputs = async (
    nowMs: number,
    gatherScope: { onlyIds?: ReadonlySet<string> } = {},
  ): Promise<{ all: SessionDescriptor[]; sessionsForPlan: SessionDescriptor[]; signals: Map<string, SessionWrapupSignals> }> => {
    const all = registry.list({ includeArchived: true })
    const byId = new Map(all.map(d => [d.id, d]))
    // `onlyIds` (the apply path): gather live signals for just those
    // sessions — no `ps`, no transcript tails, no worktree lookups for
    // anyone else. `all` still carries the full universe, since the pure
    // planner needs it for parent lookups.
    const candidates = all.filter(d => isWrapupCandidate(d) && (!gatherScope.onlyIds || gatherScope.onlyIds.has(d.id)))

    const withPid = gatherScope.onlyIds ? [] : candidates.filter((d): d is SessionDescriptor & { pid: number } => typeof d.pid === "number")
    const rssByPid = withPid.length > 0 ? await processTreeRss(withPid.map(d => d.pid)) : new Map<number, number>()

    const prStateByWorktreePath = new Map<string, string | undefined>()
    if (listWorktreeStatuses) {
      const pathsByRepo = new Map<string, Set<string>>()
      for (const d of candidates) {
        const scope = sessionWorktreeScope(d)
        if (!scope) continue
        const set = pathsByRepo.get(scope.repoRoot) ?? new Set<string>()
        set.add(scope.worktreePath)
        pathsByRepo.set(scope.repoRoot, set)
      }
      // Repos are independent — look them up concurrently (each is a forge
      // round-trip), one call per repo however many sessions live in it.
      await Promise.all(
        [...pathsByRepo].map(async ([repoRoot, paths]) => {
          try {
            const views = await listWorktreeStatuses(repoRoot, { paths: [...paths] })
            for (const v of views) prStateByWorktreePath.set(v.path, v.pr?.state)
          } catch {
            // Best-effort signal only — a lister failure never blocks the plan.
          }
        }),
      )
    }

    const signals = new Map<string, SessionWrapupSignals>()
    const rssById = new Map<string, number>()
    for (const d of candidates) {
      const scope = sessionWorktreeScope(d)
      const worktreePrState = scope ? prStateByWorktreePath.get(scope.worktreePath) : undefined
      const worktreeMerged = worktreePrState === "merged"
      const worktreePrOpen = worktreePrState === "open"
      const parent = d.parentSessionId ? byId.get(d.parentSessionId) : undefined
      const parentEnded =
        d.parentSessionId !== undefined &&
        (parent === undefined || (parent.status !== "running" && parent.status !== "starting"))
      const pendingToolCall = (d.pendingBgTasks ?? 0) > 0 || (d.backgroundTasks?.length ?? 0) > 0
      const lastAssistantTail = d.eventsPath && !gatherScope.onlyIds
        ? trimOutcomeText(readLastAssistantTextSync(d.eventsPath), OUTCOME_SUMMARY_MAX, "tail")
        : undefined
      signals.set(d.id, {
        ...(worktreeMerged ? { worktreeMerged: true } : {}),
        ...(worktreePrOpen ? { worktreePrOpen: true } : {}),
        ...(parentEnded ? { parentEnded: true } : {}),
        ...(lastAssistantTail !== undefined ? { lastAssistantTail } : {}),
        ...(pendingToolCall ? { pendingToolCall: true } : {}),
        ...(isStuckStarting(d, nowMs) ? { stuckStarting: true } : {}),
      })
      if (typeof d.pid === "number") {
        const rss = rssByPid.get(d.pid)
        if (rss !== undefined) rssById.set(d.id, rss)
      }
    }

    const sessionsForPlan = all.map(d => (rssById.has(d.id) ? { ...d, rssBytes: rssById.get(d.id) } : d))
    return { all, sessionsForPlan, signals }
  }

  server.tool(
    "session_wrapup_plan",
    "DRY RUN, mutates nothing — classify every idle agent-cli session for " +
      "the session steward: `close` (safe to auto-close: idle past " +
      "`idleMinutes` AND the session's worktree merged or its parent already " +
      "ended, with no tool call pending, and not `keepAlive`), `stuck` " +
      "(stuck in `status:'starting'` with no pid for 10+ minutes — closing it " +
      "is free, it never ran), `judge` (idle-enough but ambiguous — no merge/" +
      "parent-ended signal, a pending tool call, or a `keepAlive` session " +
      "that would otherwise close, since `keepAlive` can only ever reach " +
      "`judge`, never `close`), or `keep` (not idle long enough yet, still " +
      "`status:'starting'` and not yet stuck, or busy/awaitingInput/awaitingPermission/archived/pinned/has busy " +
      "children/has a live parent/is the caller's own session — NEVER " +
      "eligible for `session_wrapup_apply`; omitted here unless " +
      "`includeKeep` is set). Also reports `rssBytes` (process-tree RSS) per " +
      "entry and summed per class in `totals`. Feed `close`/`stuck` ids " +
      "straight to `session_wrapup_apply`; `judge` ids need a judge's " +
      "verdict first (FIX-9B). Computing worktree merge status can take " +
      "minutes: this call waits up to 25 s (`waitMs`), then returns " +
      "`{ jobId, status: \"running\", followUp }` — poll " +
      "`session_wrapup_status` with that jobId.",
    {
      idleMinutes: z
        .number()
        .int()
        .positive()
        .optional()
        .describe("Idle threshold in minutes a `close` candidate must clear. Default 20."),
      includeKeep: mcpBool
        .optional()
        .describe(
          "Include `keep`-class entries too. Default false — `keep` rows are " +
            "never acted on, so they're omitted to keep the plan focused on " +
            "what the steward might actually do.",
        ),
      wait: mcpBool
        .optional()
        .describe(
          "false ⇒ return a jobId immediately; poll `session_wrapup_status`. " +
            "true ⇒ block until the plan is computed. Default: wait up to " +
            "`waitMs`, then fall back to background.",
        ),
      waitMs: mcpNumber
        .optional()
        .describe("Block at most this many milliseconds, then fall back to background. Default 25000."),
    },
    async input => {
      const computePlan = async (): Promise<SessionWrapupPlanResult> => {
        const nowMs = Date.now()
        const { all, sessionsForPlan, signals } = await gatherWrapupInputs(nowMs)
        const subtree = callerScope ? collectSubtree(callerScope.ownerSessionId, all) : undefined

        let entries = planSessionWrapup({
          sessions: sessionsForPlan,
          nowMs,
          ...(input.idleMinutes !== undefined ? { idleMinutes: input.idleMinutes } : {}),
          signals,
          ...(wrapupCallerSessionId ? { callerSessionId: wrapupCallerSessionId } : {}),
        })

        if (subtree) entries = entries.filter(e => subtree.has(e.sessionId))
        if (!input.includeKeep) entries = entries.filter(e => e.class !== "keep")

        const totals: Partial<Record<SessionWrapupClass, number>> = {}
        for (const e of entries) {
          if (e.rssBytes === undefined) continue
          totals[e.class] = (totals[e.class] ?? 0) + e.rssBytes
        }
        return { entries, totals }
      }

      const { job, promise } = sessionWrapupJobs.start(computePlan)
      if (input.wait === false) {
        return { content: [{ type: "text", text: JSON.stringify(sessionWrapupBackgroundView(job)) }] }
      }
      const waitMs = input.wait === true ? undefined : (input.waitMs ?? BACKGROUND_DEFAULT_WAIT_MS)
      if (waitMs !== undefined && (await timedOutWaiting(promise, waitMs))) {
        return { content: [{ type: "text", text: JSON.stringify(sessionWrapupBackgroundView(job)) }] }
      }
      try {
        return { content: [{ type: "text", text: JSON.stringify(await promise) }] }
      } catch (err) {
        return {
          content: [
            { type: "text", text: `session_wrapup_plan failed: ${err instanceof Error ? err.message : String(err)}` },
          ],
          isError: true,
        }
      }
    },
  )

  server.tool(
    "session_wrapup_status",
    "Poll a session_wrapup_plan or session_wrapup_apply run that fell back to " +
      "the background (`wait: false`, or it outlasted `waitMs`). While running: status + " +
      "elapsed time and `followUp.pollAfterMs`. When done: `result` is the " +
      "same `{ entries, totals }` (plan) or `{ results }` (apply) the tool " +
      "returns inline. When failed: the error.",
    {
      jobId: z.string().describe("Job id returned by `session_wrapup_plan` (`swp_…`) or `session_wrapup_apply` (`swa_…`)."),
    },
    async input =>
      input.jobId.startsWith("swa_")
        ? backgroundStatusResult("session_wrapup_apply", sessionWrapupApplyJobs, input.jobId)
        : backgroundStatusResult("session_wrapup_plan", sessionWrapupJobs, input.jobId),
  )

  server.tool(
    "session_wrapup_apply",
    "Record a verdict on specific sessions — the mutating half of " +
      "`session_wrapup_plan`. Each id is RE-CLASSIFIED from scratch " +
      "immediately before acting (a plan computed moments earlier can be " +
      "stale) and is only acted on if it is STILL `close` or `stuck`. Pass " +
      "`judgedBy` (a judge session id) to also accept a `judge`-class id — " +
      "the judge's verdict is what makes it safe to act on. `keep`-class ids " +
      "are ALWAYS refused, no exception. `verdict: \"done\"` or " +
      "`\"abandoned\"` actually CLOSES the session (tagged " +
      "`endedReason:'steward-completed'`/`'steward-abandoned'`) and leaves it " +
      "resumable (same as the idle reaper) — this never deletes anything. " +
      "`verdict: \"blocked\"` or `\"needs-input\"` is NOT a completion: the " +
      "session is left running untouched and the verdict is recorded as a " +
      "flag (`SessionDescriptor.wrapupFlag`) instead — the per-id result's " +
      "`action` says `closed` vs `flagged`. Also refused (result `ok:false`, " +
      "`error:'refused_stale_or_busy'`) if the session is busy/awaitingInput/" +
      "awaitingPermission or has a background task outstanding at the moment " +
      "of the call, for either kind of action. A scoped orchestrator may only " +
      "act on its own subtree. Returns a per-id result. Only the requested " +
      "sessions are re-checked (never a full plan). If it outlasts 25 s " +
      "(`waitMs`) it returns `{ jobId, status: \"running\", followUp }` — " +
      "poll `session_wrapup_status`; the apply keeps running regardless.",
    {
      sessionIds: z
        .array(z.string().min(1))
        .min(1)
        .describe("Session ids or names, from `session_wrapup_plan`."),
      verdict: z
        .enum(["done", "abandoned", "partial", "failed", "blocked", "needs-input"])
        .describe(
          "What the session's work amounted to. \"done\"/\"abandoned\"/" +
            "\"partial\"/\"failed\" CLOSE the session (`endedReason:" +
            "'steward-completed'`/`'steward-abandoned'` — done only), the " +
            "verdict nuance kept on the outcome; \"blocked\"/\"needs-input\" " +
            "only FLAG it (`SessionDescriptor.wrapupFlag`) — the session " +
            "keeps running.",
        ),
      note: z.string().optional().describe("Free-text note recorded on the outcome or the flag."),
      judgedBy: z
        .string()
        .optional()
        .describe(
          "A judge session id. When set, the outcome's `source` is " +
            "`'judged'` and a `judge`-class session also becomes eligible " +
            "(not just `close`/`stuck`). The literal `'steward-rules'` is the " +
            "workflow's own rule verdict: it also makes a `judge`-class id " +
            "eligible but keeps `source:'declared'`. Omitted ⇒ `source:'declared'`, " +
            "`judgedBy:'steward-rules'`, and only `close`/`stuck` are eligible.",
        ),
      ...outcomeDetailShape,
      wait: mcpBool
        .optional()
        .describe(
          "false ⇒ return a jobId immediately; poll `session_wrapup_status`. " +
            "true ⇒ block until done. Default: wait up to `waitMs`, then " +
            "fall back to background (the apply keeps running).",
        ),
      waitMs: mcpNumber
        .optional()
        .describe("Block at most this many milliseconds, then fall back to background. Default 25000."),
    },
    async input => {
      const computeApply = async (): Promise<SessionWrapupApplyResult> => {
        const nowMs = Date.now()
        // Resolve the requested refs first (in-memory) so signal gathering
        // — the slow part, a forge lookup per worktree — is limited to
        // exactly these sessions, never a plan over the whole registry.
        const requestedIds = new Set<string>()
        for (const ref of input.sessionIds) {
          const desc = registry.findByIdOrName(ref)
          if (desc) requestedIds.add(desc.id)
        }
        const { all, sessionsForPlan, signals } = await gatherWrapupInputs(nowMs, { onlyIds: requestedIds })
        const subtree = callerScope ? collectSubtree(callerScope.ownerSessionId, all) : undefined

        const entries = planSessionWrapup({
          sessions: sessionsForPlan,
          nowMs,
          signals,
          ...(wrapupCallerSessionId ? { callerSessionId: wrapupCallerSessionId } : {}),
        })
        const entryById = new Map(entries.map(e => [e.sessionId, e]))

        // `judgedBy: "steward-rules"` is the workflow's own mechanical verdict
        // (its rule scan classifies a 0-token running session as `stuck`; the
        // daemon plans the same row as `judge`): it makes a `judge`-class id
        // eligible exactly like a judge session id does, but the outcome stays
        // `declared` — no judge ever decided it.
        const source: "judged" | "declared" =
          input.judgedBy && input.judgedBy !== STEWARD_RULES_JUDGE ? "judged" : "declared"
        const judgedBy = input.judgedBy ?? STEWARD_RULES_JUDGE

        const results = input.sessionIds.map(ref => {
          const desc = registry.findByIdOrName(ref)
          if (!desc) return { sessionId: ref, ok: false as const, error: "not_found" }
          if (subtree && !subtree.has(desc.id)) {
            return { sessionId: desc.id, ok: false as const, error: "orchestrator_session_out_of_scope" }
          }
          const entry = entryById.get(desc.id)
          if (!entry) return { sessionId: desc.id, ok: false as const, error: "not_a_candidate" }
          if (entry.class === "keep") {
            return { sessionId: desc.id, ok: false as const, class: entry.class, error: "keep_class_never_touched" }
          }
          if (entry.class === "judge" && !input.judgedBy) {
            return { sessionId: desc.id, ok: false as const, class: entry.class, error: "ambiguous_needs_judge" }
          }
          const action: "closed" | "flagged" =
            (input.verdict === "done" || input.verdict === "abandoned"
              ? "closed"
              : "flagged")
          const applied = registry.closeWithOutcome(desc.id, {
            verdict: input.verdict,
            ...(input.note !== undefined ? { note: input.note } : {}),
            judgedBy,
            source,
            ...pickOutcomeDetail(input),
          })
          return applied
            ? { sessionId: desc.id, ok: true as const, class: entry.class, action }
            : { sessionId: desc.id, ok: false as const, class: entry.class, error: "refused_stale_or_busy" }
        })
        return { results }
      }

      const { job, promise } = sessionWrapupApplyJobs.start(computeApply)
      if (input.wait === false) {
        return { content: [{ type: "text", text: JSON.stringify(sessionWrapupApplyBackgroundView(job)) }] }
      }
      const waitMs = input.wait === true ? undefined : (input.waitMs ?? BACKGROUND_DEFAULT_WAIT_MS)
      if (waitMs !== undefined && (await timedOutWaiting(promise, waitMs))) {
        return { content: [{ type: "text", text: JSON.stringify(sessionWrapupApplyBackgroundView(job)) }] }
      }
      try {
        return { content: [{ type: "text", text: JSON.stringify(await promise) }] }
      } catch (err) {
        return {
          content: [
            { type: "text", text: `session_wrapup_apply failed: ${err instanceof Error ? err.message : String(err)}` },
          ],
          isError: true,
        }
      }
    }
  )

  // ── session_mark_completed — steward combo verb ─────────────────────
  // Set a Level-2 outcome (verdict + summary + judgedBy) AND close in one
  // call — the "combo: set outcome + stop" composition over
  // `registry.closeWithOutcome`, same primitive `session_wrapup_apply`
  // drives, minus the plan/classifier gate: this is the DECLARED path, an
  // operator (or an agent with judgedBy) reaching a verdict directly.
  // `closeWithOutcome` carries its own guards: refuses anything that isn't a
  // live idle agent-cli row, and records blocked/needs-input as a non-closing
  // wrapupFlag — the same liveness contract every steward close obeys.
  // An ALREADY-terminal row is not refused: it goes to `registry.resolveOutcome`,
  // which records the same resolution WITHOUT reviving the row or touching
  // its real cause of death — that is how a sandbox session that died after
  // its work was fully pushed stops reading FAILED forever.
  server.tool(
    "session_mark_completed",
    "Mark a session as completed — records a Level-2 outcome with verdict:'done' " +
      "and tags it as steward-completed. Use when a human (or an agent's judge) " +
      "decides the session's work is done — the declared path: no wrapup " +
      "plan, no classification. Works on BOTH a live session (closed gracefully, " +
      "left lazy-resumable) and one that has ALREADY ended (the resolution is " +
      "recorded on its outcome — never revived, cause of death untouched — so " +
      "list/recap/UI stop showing it as failed). One call fuses what would " +
      "otherwise be `session_wrapup_apply` without a plan: the verdict (with an " +
      "optional summary + who judged it) is written onto the session's Level-2 " +
      "`SessionOutcome`. " +
      "`verdict:'partial'`/'failed'/'abandoned' close as not-completed " +
      "(`endedReason:'steward-abandoned'` on a live row; on an ended row they " +
      "only label the outcome); `'blocked'`/'needs-input' are NOT completions — " +
      "the session stays running and the verdict is recorded as a flag instead, " +
      "so they are refused on an already-terminal session. Refused " +
      "(result ok:false) when the session is missing, not agent-cli, " +
      "mid-turn/awaiting input/permission, or has a background task in flight.",
    {
      ...sessionRefSchema(z),
      verdict: z
        .enum(["done", "abandoned", "partial", "failed", "blocked", "needs-input"])
        .optional()
        .describe(
          "Default 'done'. 'done' closes as completed " +
            "(`endedReason:'steward-completed'`) or, on an already-ended session, " +
            "records the completion (relabelled `operator-completed` on the outcome, " +
            "the real cause of death kept); 'partial'/'failed'/'abandoned' close as " +
            "not-completed (steward-abandoned) with the verdict nuance kept on the " +
            "outcome; 'blocked'/'needs-input' flag instead — a running session only.",
        ),
      summary: z.string().optional().describe("Overrides the outcome's derived summary (trimmed to the same cap as the derived one)."),
      note: z.string().optional().describe("Free-text note explaining the verdict."),
      judgedBy: z
        .string()
        .optional()
        .describe(
          "A judge session id — sets the outcome's source to 'judged'. " +
            "Omitted ⇒ 'declared', judgedBy:'steward-rules'.",
        ),
      ...outcomeDetailShape,
    },
    async input => {
      const desc = resolveSessionDesc(registry, input)
      if (!desc) {
        return { content: [{ type: "text", text: JSON.stringify({ ok: false, error: "not_found", sessionId: sessionRefQuery(input) }) }] }
      }
      if (callerScope) {
        const subtree = collectSubtree(callerScope.ownerSessionId, registry.list({ includeArchived: true }))
        if (!subtree.has(desc.id)) {
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  ok: false,
                  error: "orchestrator_session_out_of_scope",
                  message:
                    `session_mark_completed: session "${desc.id}" is not in your subtree — ` +
                    "a scoped orchestrator can only mark sessions it (transitively) spawned.",
                  sessionId: desc.id,
                }),
              },
            ],
            isError: true,
          }
        }
      }
      const verdict = input.verdict ?? "done"
      const status = registry.get(desc.id)?.status ?? desc.status
      const live = status === "running" || status === "starting"
      // "blocked" / "needs-input" are flags on a session that KEEPS RUNNING —
      // a terminal row has no turn left to wait on, so there is nothing
      // honest to record. Refuse those as the distinct not-live error; every
      // other verdict is a resolution an operator may legitimately declare
      // about a session that already died.
      if (!live && (verdict === "blocked" || verdict === "needs-input")) {
        return {
          content: [{ type: "text", text: JSON.stringify({ ok: false, error: "not_live", status, sessionId: desc.id }) }],
          isError: true,
        }
      }
      const source: "judged" | "declared" = input.judgedBy ? "judged" : "declared"
      const resolution = {
        verdict,
        ...(input.summary !== undefined ? { summary: input.summary } : {}),
        ...(input.note !== undefined ? { note: input.note } : {}),
        judgedBy: input.judgedBy ?? "steward-rules",
        source,
        ...pickOutcomeDetail(input, "user"),
      } satisfies Parameters<typeof registry.closeWithOutcome>[1]
      const applied = live ? registry.closeWithOutcome(desc.id, resolution) : registry.resolveOutcome(desc.id, resolution)
      const out = {
        ok: applied,
        sessionId: desc.id,
        verdict,
        action: verdict === "blocked" || verdict === "needs-input" ? "flagged" : live ? "closed" : "resolved",
        ...(!applied ? { error: live ? "refused_stale_or_busy" : "refused" } : {}),
      }
      return { content: [{ type: "text", text: JSON.stringify(applied ? { ...out, endedReason: registry.get(desc.id)?.endedReason } : out) }] }
    },
  )

  // ── session_evidence — read-only judge input (FIX-9B) ─────────────
  // The session-steward workflow's `evidence` step: one compact object per
  // `judge`-class session for its judge agent. Read-only, cheap, in-process
  // (a bounded transcript tail + at most one worktree lookup). Deliberately
  // separate from the wrapup tools — it classifies nothing and acts on
  // nothing.
  server.tool(
    "session_evidence",
    "READ-ONLY — a compact evidence object for ONE session, as fed to the " +
      "session-steward judge: label, cwd, adapter, status, keepAlive, " +
      "awaitingInput, busy, idle minutes, the last ~10 user/assistant turns " +
      "(trimmed to ~3 KB total, newest kept first), and — for a session in a " +
      "linked worktree — branch, dirty counts, ahead/behind and PR state/number. " +
      "Mutates nothing.",
    {
      ...sessionRefSchema(z),
    },
    async input => {
      const desc = resolveSessionDesc(registry, input)
      if (!desc) {
        return {
          content: [{ type: "text", text: `session_evidence: no session "${sessionRefQuery(input)}"` }],
          isError: true,
        }
      }
      if (callerScope) {
        const subtree = collectSubtree(callerScope.ownerSessionId, registry.list({ includeArchived: true }))
        if (!subtree.has(desc.id)) {
          return {
            content: [{ type: "text", text: JSON.stringify({ error: "orchestrator_session_out_of_scope" }) }],
            isError: true,
          }
        }
      }
      const turns = desc.eventsPath ? readRecentTurnsSync(desc.eventsPath) : []
      const records = desc.eventsPath ? readRecentToolCallRecordsSync(desc.eventsPath) : []
      const times = desc.eventsPath ? readLastMessageTimesSync(desc.eventsPath) : {}
      const lastRecord = records.length > 0 ? records[records.length - 1] : undefined
      const lastToolCall = lastRecord
        ? {
            tool: lastRecord.tool ?? "unknown",
            ...(lastRecord.command ? { command: lastRecord.command } : {}),
            ...(lastRecord.ts ? { ts: lastRecord.ts } : {}),
            ...(lastRecord.isError ? { isError: true } : {}),
          }
        : undefined
      const liveChildren = registry
        .list({ includeArchived: false })
        .filter(s => s.parentSessionId === desc.id && (s.status === "running" || s.status === "starting")).length
      let worktree: WorktreeStatusView | undefined
      const scope = sessionWorktreeScope(desc)
      if (scope && listWorktreeStatuses) {
        try {
          const views = await listWorktreeStatuses(scope.repoRoot, { paths: [scope.worktreePath] })
          worktree = views[0]
        } catch {
          // Best-effort — evidence without the worktree view is still evidence.
        }
      }
      const prState = worktree?.pr?.state ?? null
      const evidence = buildSessionEvidence({
        desc,
        turns,
        ...(worktree ? { worktree } : {}),
        nowMs: Date.now(),
        ...(records.length > 0 ? { toolStats: summarizeToolCalls(records) } : {}),
        ...(lastToolCall ? { lastToolCall } : {}),
        liveChildren,
        ...(times.lastUserAt ? { lastUserAt: times.lastUserAt } : {}),
        ...(times.lastAgentAt ? { lastAgentAt: times.lastAgentAt } : {}),
        pullRequests: {
          opened: desc.openedPrs?.length ?? 0,
          merged: prState === "merged" ? 1 : 0,
          state: prState,
        },
      })
      return { content: [{ type: "text", text: JSON.stringify(evidence) }] }
    },
  )

  // ── session_judge_jev — Jev judge backend for the steward (FIX-9B) ──
  // One Jev (TypeSafe System One) `choice` call over the five wrap-up
  // verdicts, state = a `session_evidence` object. Never an MCP error: a
  // missing key or any Jev failure comes back as `ok:false` so the workflow
  // falls back to its agent judge. Acts on nothing.
  server.tool(
    "session_judge_jev",
    "Judge ONE idle session with Jev (TypeSafe System One): a calibrated " +
      "`choice` over done/abandoned/blocked/needs-input/active, with " +
      "probabilities. `evidence` is the session's `session_evidence` object. " +
      "The key is JEV_API_KEY from the daemon env (or the host secret " +
      "resolver). Returns `{ ok:true, verdict, confidence, probabilities, " +
      "model }` or `{ ok:false, error, noKey? }` — never an error result, " +
      "never a mutation.",
    {
      ...sessionRefSchema(z),
      evidence: z.record(z.string(), z.unknown()).describe("The `session_evidence` object, sent as Jev's `state`."),
      model: z.string().optional().describe("Jev model. Default `jev-latest`."),
    },
    async input => {
      const judgedSessionId = resolveSessionDesc(registry, input)?.id ?? sessionRefQuery(input)
      const jevCfg = await resolveJevConfig()
      const judgement = await judgeSessionWithJev({
        sessionId: judgedSessionId,
        evidence: input.evidence,
        apiKey: await resolveJevApiKey(),
        ...(input.model ? { model: input.model } : jevCfg.model ? { model: jevCfg.model } : {}),
        ...(jevCfg.baseUrl ? { baseUrl: jevCfg.baseUrl } : {}),
      })
      return { content: [{ type: "text", text: JSON.stringify(judgement) }] }
    },
  )

  server.tool(
    "session_unarchive",
    "Restore an archived session to `session_list`'s default view — the " +
      "inverse of `session_archive`. No status guard: archiving never " +
      "touches daemon state, so there is nothing to re-validate — any " +
      "archived session can be unarchived at any time.",
    {
      ...sessionRefSchema(z),
    },
    async input => {
      const prev = resolveSessionDesc(registry, input)
      if (!prev) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({ error: `no session "${sessionRefQuery(input)}" found` }),
            },
          ],
          isError: true,
        }
      }
      // Subtree scoping (WP4): mirrors session_archive.
      if (callerScope) {
        const subtree = collectSubtree(
          callerScope.ownerSessionId,
          registry.list({ includeArchived: true }),
        )
        if (!subtree.has(prev.id)) {
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  error: "orchestrator_session_out_of_scope",
                  message:
                    `session_unarchive: session "${prev.id}" is not in your subtree — ` +
                    "a scoped orchestrator can only unarchive sessions it (transitively) spawned.",
                  ok: false,
                  sessionId: prev.id,
                }),
              },
            ],
            isError: true,
          }
        }
      }
      try {
        const desc = registry.unarchiveSession(prev.id)
        return {
          content: [{ type: "text", text: JSON.stringify(publicSessionDescriptor(desc)) }],
        }
      } catch (err) {
        return {
          content: [
            {
              type: "text",
              text: `session_unarchive: ${err instanceof Error ? err.message : String(err)}`,
            },
          ],
          isError: true,
        }
      }
    }
  )

  // ── session_flag_status ───────────────────────────────────────────
  // The ONE external write path over `awaitingInput`/`awaitingQuestion` —
  // otherwise set only by the internal heuristic (`deriveHeuristicQuestion`
  // in sessions.ts) or a driver-reported `agent-prompt`, and cleared
  // automatically on the next prompt/turn start. Lets a human, another
  // agent, or the future session watchdog correct a missed real question or
  // clear a false positive. `flagAwaitingInput` carries its own liveness
  // guard (sessions.ts) — the inverse of `session_archive`'s terminal-only
  // one — so this handler's job is just lookup + subtree scoping +
  // cross-field validation + translating the thrown error.
  server.tool(
    "session_flag_status",
    "Manually correct a session's `awaitingInput`/`awaitingQuestion` " +
      "classification. This is the ONLY write path for that pair besides " +
      "the daemon's own internal heuristic (which guesses from the tail of " +
      "the transcript) and a driver-reported structured prompt — use this " +
      "when the heuristic missed a real question (set `awaitingInput:true`, " +
      "optionally attaching `question`) or flagged a false positive (set " +
      "`awaitingInput:false`, which also clears any attached " +
      "`awaitingQuestion` — a question can't outlive its awaiting-input " +
      "flag). `reason` is required — a short justification that rides on " +
      "the emitted `session:awaiting-input-flagged` event, visible via " +
      "`session_events_poll`, for audit. Only allowed on a LIVE session " +
      "(running/starting) — mirrors the inverse of `session_archive`'s " +
      "terminal-only guard: a terminal session has no turn left to be " +
      "awaiting anything. The override itself is NOT sticky — it's cleared " +
      "automatically like any other awaiting-input signal on the session's " +
      "next prompt/turn start.",
    {
      ...sessionRefSchema(z),
      awaitingInput: z
        .boolean()
        .describe(
          "New value for the session's awaiting-input classification — true " +
            "if it's actually blocked on a question/decision the heuristic " +
            "missed, false to clear a false positive."
        ),
      question: z
        .string()
        .min(1)
        .optional()
        .describe(
          "The question text to attach when `awaitingInput:true` — stored as " +
            '`awaitingQuestion` (`source:"structured"`). Only meaningful ' +
            "alongside `awaitingInput:true`; passing it with " +
            "`awaitingInput:false` is a validation error."
        ),
      reason: z
        .string()
        .min(1)
        .describe(
          "Required short justification for this override — audit/log only, " +
            "rides on the emitted `session:awaiting-input-flagged` event."
        ),
    },
    async input => {
      if (!input.awaitingInput && input.question !== undefined) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                error:
                  "session_flag_status: `question` is only meaningful when " +
                  "`awaitingInput:true` (got `awaitingInput:false` with a " +
                  "`question` set).",
              }),
            },
          ],
          isError: true,
        }
      }
      const prev = resolveSessionDesc(registry, input)
      if (!prev) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({ error: `no session "${sessionRefQuery(input)}" found` }),
            },
          ],
          isError: true,
        }
      }
      // Subtree scoping (WP4): mirrors session_archive.
      if (callerScope) {
        const subtree = collectSubtree(
          callerScope.ownerSessionId,
          registry.list({ includeArchived: true }),
        )
        if (!subtree.has(prev.id)) {
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  error: "orchestrator_session_out_of_scope",
                  message:
                    `session_flag_status: session "${prev.id}" is not in your subtree — ` +
                    "a scoped orchestrator can only flag sessions it (transitively) spawned.",
                  ok: false,
                  sessionId: prev.id,
                }),
              },
            ],
            isError: true,
          }
        }
      }
      try {
        const desc = registry.flagAwaitingInput(prev.id, {
          awaitingInput: input.awaitingInput,
          ...(input.question !== undefined ? { question: input.question } : {}),
          reason: input.reason,
        })
        return {
          content: [{ type: "text", text: JSON.stringify(publicSessionDescriptor(desc)) }],
        }
      } catch (err) {
        return {
          content: [
            {
              type: "text",
              text: `session_flag_status: ${err instanceof Error ? err.message : String(err)}`,
            },
          ],
          isError: true,
        }
      }
    }
  )

}
