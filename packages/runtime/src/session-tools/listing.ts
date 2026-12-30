import { describeDesktopRows } from "../desktop-row-info.js"
import { z } from "zod"
import type { SessionDescriptor } from "../sessions/types.js"
import { canonicalOperatorRef, operatorDigestStale } from "../sessions/operator.js"
import { collectSubtree } from "../agent-tools.js"
import { buildSessionReportFromRegistry } from "../sessions/report-service.js"
import { processTreeRss } from "../host/process-memory.js"
import { compileSessionListFilters, collapseLineageChains, pickSessionListFilters, toList, sessionListFilterShape, sortNewestActivityFirst } from "../sessions/list-filters.js"
import { listSessionHistory } from "../sessions/cold-list.js"
import { sessionEventsPath } from "../transcripts/transcript-writer.js"
import { INDEX_DEFAULT_LIMIT, buildSessionRecap, indexEntryFromDescriptor, matchesSessionQuery, readSessionIndex } from "../sessions/index-store.js"
import { buildLabeledStatsReport, statsDetailOf, statsParamSchema, withSessionStats } from "../host/process-stats.js"
import { getHostLoadService, type HostLoadReport } from "../host/load.js"
import { pageParamsShape } from "../tools/tool-envelope.js"
import { catchErrors, paginated } from "@agentproto/tool"
import { registerBuiltinTool } from "@agentproto/mcp-server"
import { publicSessionDescriptor } from "../sessions/descriptor-public.js"
import type { SessionToolsContext } from "./context.js"
import { compactSessionItem, mcpBool, speedField, type SessionListRow } from "./helpers.js"

/** Registers this family's tools (moved verbatim out of the former single registrar; order is preserved by the caller). */
export function registerListingTools(ctx: SessionToolsContext): void {
  const { server, opts, registry, callerScope } = ctx
  // ── session_list (canonical lister) ──────────────────────────
  // Migrated onto the AIP contract layer (defineTool + implementTool +
  // toMcpTool) as the proof-of-concept for the ToolTransformer mechanism:
  // the pagination/compact/fields concerns are now applied by the
  // `paginated()` transformer at registration instead of hand-rolled in
  // the handler. Observable behavior is unchanged.
  //
  // No conditional-GET / strong-etag support here, unlike `GET /sessions`
  // (http-server.ts) — `registerBuiltinTool`'s handler only ever receives
  // the validated input (see register-builtin-tool.ts), with no access to
  // the underlying request/response, and MCP's `tools/call` has no 304
  // concept: every call is a fresh JSON-RPC result. A poller that wants the
  // byte savings has to go through the REST route instead.
  const sessionListSchema = z.object({
    kind: z
      .enum(["terminal", "agent-cli", "command", "external", "all"])
      .optional()
      .describe("terminal | agent-cli | command | external | all (default: terminal + agent-cli)."),
    includeExternal: z
      .boolean()
      .optional()
      .describe("Also include `external` (Claude Desktop) rows. Default false."),
    includeCommands: z
      .boolean()
      .optional()
      .describe("Also include `command` rows. Default false."),
    onlyAlive: z
      .boolean()
      .optional()
      .describe("When true, only running/starting sessions. Default false."),
    status: z
      .enum(["starting", "running", "exited", "killed", "error"])
      .optional()
      .describe("Filter by exact status (overrides onlyAlive)."),
    includeArchived: z
      .boolean()
      .optional()
      .describe("Also include archived sessions. Default false."),
    withMemory: z
      .boolean()
      .optional()
      .describe("Add `rssBytes` (process-tree RSS) to live sessions. Default false."),
    includeCold: z
      .boolean()
      .optional()
      .describe("Also serve `cold` history dropped from the registry at boot. Default false."),
    collapseLineage: z
      .boolean()
      .optional()
      .describe("Collapse restart/continue-fresh/handover chains to their live tail. Default false."),
    stats: statsParamSchema.describe("Per-live-session resource stats; `true` = summary, `\"full\"` = every process."),
    operatorDigests: z
      .record(z.string(), z.string())
      .optional()
      .describe("Operator digests keyed by ref; differing rows get `operatorStale: true`."),
    ...sessionListFilterShape,
    ...pageParamsShape,
  })
  type SessionListInput = z.infer<typeof sessionListSchema>

  registerBuiltinTool<SessionListInput, SessionListRow[]>(server, {
    id: "session_list",
    description: "List sessions (agent-CLI and terminal/PTY), newest activity first, compact by default. " +
      "Filter (`q`, `excludeNoise`, `rootOnly`, …) and/or pass `limit`; `ids:[...]` reads known sessions. " +
      "A session the daemon timed carries a `speed` block (tokens per second of generation, text and " +
      "reasoning wall time), named in an explicit `fields` list too. " +
      "Detail: tool_help {name:\"session_list\"}; ranked search: `session_search`.",
    inputSchema: sessionListSchema,
    handler: async (input) => {
      // Narrow one row set through every structural + caller filter, newest
      // activity first. Live registry rows AND cold (on-disk) rows go
      // through the SAME function, so a cold row can never be wider than a
      // live one would be under identical input.
      const { parentSessionId, ...filterRest } = pickSessionListFilters(input)
      const filters = {
        ...filterRest,
        ...(parentSessionId
          ? { parentSessionId: registry.findByIdOrName(parentSessionId)?.id ?? parentSessionId }
          : {}),
      }
      // Compiled once: cold history tests it on every session of the store.
      const matchesFilters = compileSessionListFilters(filters)
      const keep = (s: SessionDescriptor): boolean => {
        if (!input.includeArchived && s.archived) return false
        if (input.kind && input.kind !== "all") {
          if (s.kind !== input.kind) return false
        } else if (!input.includeCommands && s.kind === "command") {
          // Default view = live-able sessions only. `kind:"command"` rows are
          // a shell-execution LOG (already reachable via `command_list` / an
          // explicit `kind:"command"` filter), not resumable sessions — left
          // in, hundreds of finished-command rows bury the real agent/PTY
          // sessions this tool exists to surface.
          return false
        }
        // Inbox-only external rows are not agents; they never appear in this list.
        if (input.kind !== "external" && !input.includeExternal && s.kind === "external") return false
        if (input.status) {
          if (s.status !== input.status) return false
        } else if (input.onlyAlive && s.status !== "running" && s.status !== "starting") {
          return false
        }
        return matchesFilters(s)
      }
      const narrow = (inputRows: readonly SessionDescriptor[]): SessionDescriptor[] => {
        const sorted = sortNewestActivityFirst(inputRows.filter(keep))
        return input.collapseLineage ? collapseLineageChains(sorted) : sorted
      }
      // Always pull the FULL list (archived included) — subtree scoping
      // below needs every row to keep the parent→child graph connected
      // (an archived ancestor excluded from the base list would silently
      // orphan its non-archived descendants from `collectSubtree`'s BFS).
      // The archived-hide is applied inside `narrow`, per `input.includeArchived`.
      let rows = registry.list({ includeArchived: true })
      // Subtree scoping (WP4): on the scoped sub-gateway a child
      // orchestrator only sees the sessions in its own subtree, never
      // the whole daemon.
      if (callerScope) {
        const subtree = collectSubtree(callerScope.ownerSessionId, rows)
        rows = rows.filter(s => subtree.has(s.id))
      }
      // Narrow + order BEFORE the per-row `ps` sampling below, so
      // `withMemory`/`stats` only pay for rows that survive.
      rows = narrow(rows)

      // ── cold fallback ──────────────────────────────────────────
      // `HISTORY_CAP` bounds what the registry holds at boot; the rows it
      // dropped are still on disk (sidecar + transcript). Two ways in:
      // explicitly (`includeCold`), or implicitly when a `q` matches
      // NOTHING live — the caller is looking for history, and an empty
      // page is a worse answer than the session they remember. Cold rows
      // are terminal records (`cold: true`, no pid) and are dropped for
      // any id the registry already holds.
      const query = input.q?.trim() ?? ""
      const wantCold =
        input.includeCold === true ||
        (query !== "" && rows.length === 0) ||
        rows.length < new Set(toList(filters.ids)).size
      // A scope-filtered caller has no way to verify a cold row's subtree
      // membership (its parent chain may not be held by the registry
      // either), so it never sees cold rows.
      if (wantCold && !callerScope) {
        rows = narrow(await listSessionHistory(registry, filters.ids, keep))
      }

      if (input.kind === "external" || input.includeExternal) {
        const ids = rows.filter(s => s.kind === "external" && s.id.startsWith("cc:")).map(s => s.id)
        if (ids.length > 0) {
          const info = await describeDesktopRows(ids, opts.desktopListOptions)
          rows = rows.map(s => (info.has(s.id) ? ({ ...s, desktop: info.get(s.id) } as SessionDescriptor) : s))
        }
      }
      if (input.withMemory) {
        const live = rows.filter(
          (s): s is SessionDescriptor & { pid: number } =>
            typeof s.pid === "number" && (s.status === "running" || s.status === "starting"),
        )
        if (live.length > 0) {
          const rssByPid = await processTreeRss(live.map(s => s.pid))
          rows = rows.map(s => {
            const rssBytes = typeof s.pid === "number" ? rssByPid.get(s.pid) : undefined
            return rssBytes !== undefined ? { ...s, rssBytes } : s
          })
        }
      }
      const statsDetail = statsDetailOf(input.stats)
      if (statsDetail) {
        rows = await withSessionStats(
          rows,
          registry.list({ includeArchived: true }),
          statsDetail,
          opts.processStats,
        )
      }
      if (input.operatorDigests) {
        const currentByOperator = new Map(
          Object.entries(input.operatorDigests).map(([ref, digest]) => [canonicalOperatorRef(ref) ?? ref, digest]),
        )
        rows = rows.map(s => {
          if (!s.operator) return s
          const stale = operatorDigestStale(
            s.operatorDigest,
            currentByOperator.get(canonicalOperatorRef(s.operator) ?? s.operator),
          )
          return stale === undefined ? s : { ...s, operatorStale: stale }
        })
      }
      return rows.map(row => ({ ...publicSessionDescriptor(row), ...speedField(row) }))
    },
    transformers: [
      catchErrors(),
      paginated({
        project: compactSessionItem,
        keyOf: s => s.id,
        maxLimit: 200,
        itemKey: "sessions",
        includeTotal: true,
        // An unpaged call used to return every row (412 KB with ~1k rows).
        // Cap it at the documented default page and hand back `nextCursor`.
        defaultLimit: 50,
      }),
    ],
  })

  // ── session_search ───────────────────────────────────────────────
  // The CLI's `agentproto sessions find <query>` as an MCP verb. Same filters
  // (case-insensitive id-prefix/label/title/cwd/workspaceSlug, optional exact
  // status, default 20 results) and the SAME compact per-item shape as
  // `session_list`, so a caller can pipe a hit straight into `session_recap`.
  // Answers from the live registry (which the index sidecar mirrors) so it is
  // instant even on a store with thousands of rows.
  const sessionSearchSchema = z.object({
    query: z
      .string()
      .describe(
        "Case-insensitive substring to match: a session id PREFIX, or a " +
          "substring of label, title, cwd, or workspace slug. Empty matches all.",
      ),
    status: z
      .enum(["starting", "running", "exited", "killed", "error"])
      .optional()
      .describe("Filter by exact status."),
    includeCold: z
      .boolean()
      .optional()
      .describe(
        "Also search COLD history — sessions the registry dropped at boot " +
          "(`HISTORY_CAP`) whose transcripts are still on disk (terminal records, " +
          "flagged `cold: true`). Implied when the query matches nothing live.",
      ),
    ...pageParamsShape,
  })
  type SessionSearchInput = z.infer<typeof sessionSearchSchema>

  registerBuiltinTool<SessionSearchInput, SessionListRow[]>(server, {
    id: "session_search",
    description:
      "Find sessions by a case-insensitive query across id prefix, label, title, cwd and " +
      "workspace slug — the daemon-side twin of `agentproto sessions find <query>`. " +
      "Optional `status` filters to an exact lifecycle status; `limit` (default 20) caps " +
      "the result and `cursor` pages through it. Hits include COLD history (sessions the " +
      "registry dropped at boot but whose transcripts are still on disk — terminal records, " +
      "flagged `cold: true`). Each hit uses the same compact shape as `session_list`. " +
      "Read-only; use `session_recap` on a hit to see where that session stopped.",
    inputSchema: sessionSearchSchema,
    handler: async input => {
      const matches = (row: SessionDescriptor): boolean =>
        matchesSessionQuery(row, input.query) && (!input.status || row.status === input.status)
      let rows = registry.list({ includeArchived: true })
      if (callerScope) {
        const subtree = collectSubtree(callerScope.ownerSessionId, rows)
        rows = rows.filter(s => subtree.has(s.id))
      }
      rows = rows.filter(matches)
      // Cold fallback — same rule as `session_list`: search is where you go
      // for a session you remember, and "the registry dropped it at boot"
      // is not an acceptable answer while its transcript is still on disk.
      // Consulted when the live query matched NOTHING (or explicitly, via
      // `includeCold`), never merged into a non-empty live result — cold
      // rows are terminal records, and a rescue is not a ranking input.
      // Live rows always win on a duplicate id; a scope-filtered caller
      // never sees cold rows (see session_list's docblock).
      const wantCold = input.includeCold === true || rows.length === 0
      if (wantCold && !callerScope) {
        const history = await listSessionHistory(registry, undefined, matches)
        const live = registry.list({ includeArchived: true })
        rows = live.filter(matches)
        if (input.includeCold === true || rows.length === 0) {
          const held = new Set(live.map(s => s.id))
          rows = rows.concat(history.filter(s => !held.has(s.id) && matches(s)))
        }
      }
      rows = rows.sort((a, b) => (b.lastActivityAt ?? b.startedAt).localeCompare(a.lastActivityAt ?? a.startedAt))
      // Pre-slice ONLY for the default (no `limit`, no `cursor`) call, which
      // documents 20 results. With `limit`/`cursor` the `paginated`
      // transformer owns the window — slicing here first would index the
      // cursor into a truncated array and make every page after the first
      // come back empty.
      if (input.limit === undefined && input.cursor === undefined) {
        rows = rows.slice(0, INDEX_DEFAULT_LIMIT)
      }
      return rows.map(row => ({ ...publicSessionDescriptor(row), ...speedField(row) }))
    },
    transformers: [
      paginated({
        project: compactSessionItem,
        keyOf: s => s.id,
        maxLimit: 200,
        itemKey: "sessions",
      }),
    ],
  })

  // ── session_recap ────────────────────────────────────────────────
  // The CLI's `agentproto sessions recap <id>` as an MCP verb. One glance at
  // "where did we stop": the last K user prompts (with timestamps), the final
  // assistant text of the last turn, and the session's meta (status/alive,
  // model, adapter, cwd, parent, children, cost, queued prompts). Backed by
  // the index sidecar plus a BOUNDED tail read of events.jsonl (seek from
  // end, ≤256KB) — never a whole-file load. Unknown id refuses gracefully.
  registerBuiltinTool<
    { id: string; last?: number },
    ReturnType<typeof buildSessionRecap>
  >(server, {
    id: "session_recap",
    description:
      "One-glance \"where did we stop\" for a session: the last K user prompts with " +
      "timestamps, the final assistant text of the last turn, and meta (status/alive, " +
      "model, adapter, cwd, parent, child ids, cost, queued prompts). Reads the session's " +
      "index sidecar plus a bounded tail of its transcript — never the whole file. Use it " +
      "to resume an interrupted session by id (find the id with `session_search`).",
    inputSchema: z.object({
      id: z.string().min(1).describe("Session id or name — from `session_list`/`session_search`."),
      last: z
        .number()
        .int()
        .min(1)
        .max(50)
        .optional()
        .describe("How many recent user prompts to include (default 8)."),
    }),
    handler: async input => {
      const resolved =
        registry.findByIdOrName(input.id) ??
        registry.get(input.id)
      if (!resolved) throw new Error(`session_recap: no session "${input.id}"`)
      const desc = registry.get(resolved.id) ?? resolved
      const baseDir = registry.transcriptBaseDir
      const index = readSessionIndex(desc.id, baseDir)
      const entry = indexEntryFromDescriptor(desc, {
        ...(index?.lastUserPrompt ? { lastUserPrompt: index.lastUserPrompt } : {}),
        ...(index?.lastOutputText ? { lastOutputText: index.lastOutputText } : {}),
      })
      const children = registry
        .list({ includeArchived: true })
        .filter(s => s.parentSessionId === desc.id)
        .map(s => s.id)
      return buildSessionRecap({
        entry,
        eventsPath: sessionEventsPath(desc.id, baseDir),
        last: input.last ?? 8,
        children,
        ...(desc.queuedPrompts !== undefined ? { queuedPrompts: desc.queuedPrompts } : {}),
        ...(desc.pendingPrompts?.length ? { pendingPrompts: desc.pendingPrompts } : {}),
      })
    },
    transformers: [catchErrors()],
  })

  // ── session_stats ────────────────────────────────────────────────
  // The host-level companion to `session_list({stats})`: who is eating RAM /
  // CPU right now, per session, plus the buckets a per-session view can't
  // show (the daemon itself, worktree provisioning not yet attached to a
  // session, agentproto-looking orphans of dead sessions) and the host's load
  // + free memory. Read-only: orphans are reported, never killed.
  registerBuiltinTool<
    { detail?: "summary" | "full"; fresh?: boolean },
    Awaited<ReturnType<typeof buildLabeledStatsReport>>
  >(server, {
    id: "session_stats",
    description:
      "Resource usage per session, sampled from the OS process table: RSS bytes, %CPU, " +
      "process count and top commands by RSS for every live session, sorted by RSS " +
      "(each row labelled with the session's `label`/`name`), plus `daemon` " +
      "(the daemon process + its own children), `provisioning` (worktree setup " +
      "work such as `pnpm install` not yet attached to a session, with `inFlight` " +
      "provisions), `orphans` (processes that look agentproto-owned but belong to " +
      "no live session - reported only, never killed), `totals`, and `host` " +
      "(load average, free/total memory). `detail:\"full\"` adds every process " +
      "(pid, command, RSS, CPU, elapsed) per row. Each row also carries the session's " +
      "measured `speed` (tokens per second), read off its descriptor rather than sampled. " +
      "Cached ~3s; `fresh:true` " +
      "forces a new sample. A subtree-scoped caller sees only its own sessions " +
      "(no daemon/provisioning/orphan buckets).",
    inputSchema: z.object({
      detail: z.enum(["summary", "full"]).optional().describe('Default "summary".'),
      fresh: mcpBool.optional().describe("Bypass the ~3s cache and sample now."),
    }),
    handler: async input => {
      const all = registry.list({ includeArchived: true })
      const visible = callerScope
        ? collectSubtree(callerScope.ownerSessionId, all)
        : undefined
      return buildLabeledStatsReport({
        sessions: all,
        ...(input.detail ? { detail: input.detail } : {}),
        ...(input.fresh ? { fresh: true } : {}),
        ...(visible ? { visible } : {}),
        ...(opts.processStats ? { service: opts.processStats } : {}),
      })
    },
    transformers: [catchErrors()],
  })

  // ── sessions_report ──────────────────────────────────────────────
  // "How did the fleet behave over the last 12h" — counts by harness/model,
  // status + end-reason breakdown, total/average wall-clock duration,
  // tokens/cost (subscription vs api-key when resolvable), PRs opened,
  // top-N costliest/longest sessions, currently-active sessions, and
  // keepAlive "permanent" agents. Merges the live registry with cold
  // on-disk rows (`session-cold-list.ts`) so a busy host's `HISTORY_CAP`
  // doesn't silently undercount. Same report `GET /sessions/report` returns.
  registerBuiltinTool<
    { since?: string; topN?: number },
    Awaited<ReturnType<typeof buildSessionReportFromRegistry>>
  >(server, {
    id: "sessions_report",
    description:
      "Fleet-wide session stats over a start-time window (default last 12h): " +
      "counts by harness and model, status + end-reason breakdown, total/average " +
      "wall-clock duration, tokens and estimated cost (split subscription vs " +
      "api-key billing when the session's resolved auth mode says so), PRs opened " +
      "by in-window sessions, the top-N costliest and top-N longest-running " +
      "sessions, every currently-active session, and every alive `keepAlive` " +
      "\"permanent\" agent (the latter two are NOT window-filtered — they answer " +
      "\"what's true right now\"). On the scoped orchestrator gateway it is " +
      "subtree-scoped — a child orchestrator only sees sessions it (transitively) " +
      "spawned.",
    inputSchema: z.object({
      since: z
        .string()
        .min(1)
        .optional()
        .describe(
          "Window start: ISO-8601 instant or a relative age like \"30m\", \"12h\", " +
            "\"7d\", \"2w\". Default \"12h\".",
        ),
      topN: z
        .number()
        .int()
        .min(1)
        .max(50)
        .optional()
        .describe("How many rows in `topByCost`/`topByDuration`. Default 5."),
    }),
    handler: async input => {
      let onlyIds: Set<string> | undefined
      if (callerScope) {
        onlyIds = collectSubtree(
          callerScope.ownerSessionId,
          registry.list({ includeArchived: true }),
        )
      }
      return buildSessionReportFromRegistry(registry, {
        since: input.since ?? "12h",
        ...(input.topN !== undefined ? { topN: input.topN } : {}),
        ...(onlyIds ? { onlyIds } : {}),
      })
    },
    transformers: [catchErrors()],
  })

  // ── host_load ────────────────────────────────────────────────────
  // Host-wide load: loadavg vs cores, CPU split, RAM/swap, per-disk IO, the
  // heaviest processes with their owning session, and WARNINGS (swap
  // pressure, old busy orphans, deleted-cwd loops, filesystem-wide scans,
  // duplicate servers on a port). Read-only; nothing here kills anything.
  registerBuiltinTool<{ detail?: "summary" | "full"; fresh?: boolean; budgetMs?: number }, HostLoadReport>(server, {
    id: "host_load",
    description:
      "Host-level load report: load average vs core count, CPU user/sys/idle, RAM " +
      "(used/wired/compressor/free) and swap, per-disk transfers/s + MB/s, the top 10 " +
      "processes by CPU and by memory footprint (compressed pages included on macOS) " +
      "each tagged with its owning session (`session`/`daemon`/`provisioning`/" +
      "`orphan`/`system`/`other`), and `warnings` (swap > 50%, orphaned processes " +
      "older than 30 min that are busy or serving, deleted-cwd processes, " +
      "filesystem-wide `find`/`bfs`/`du` scans, several servers on one port, load > " +
      "4x cores). `detail:\"full\"` adds a per-session rollup and every process. " +
      "Bounded to ~2s: a probe that is slow or unavailable is named in `partial` and " +
      "the rest still ships (raise `budgetMs` to give the macOS `top` footprint " +
      "probe longer on a saturated host). Cached ~2s; `fresh:true` resamples. Never " +
      "needs sudo. A subtree-scoped caller sees host metrics plus only its own " +
      "sessions' processes.",
    inputSchema: z.object({
      detail: z.enum(["summary", "full"]).optional().describe('Default "summary".'),
      fresh: mcpBool.optional().describe("Bypass the ~2s cache and sample now."),
      budgetMs: z.coerce
        .number()
        .int()
        .min(300)
        .max(60_000)
        .optional()
        .describe("Time budget for the sample in ms (default 1900)."),
    }),
    handler: async input => {
      const all = registry.list({ includeArchived: true })
      const visible = callerScope ? collectSubtree(callerScope.ownerSessionId, all) : undefined
      return (opts.hostLoad ?? getHostLoadService()).report(all, {
        ...(input.detail ? { detail: input.detail } : {}),
        ...(input.fresh ? { fresh: true } : {}),
        ...(input.budgetMs ? { budgetMs: input.budgetMs } : {}),
        ...(visible ? { visible } : {}),
      })
    },
    transformers: [catchErrors()],
  })

}
