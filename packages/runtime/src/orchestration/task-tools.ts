/**
 * MCP tools over the Task ledger (`task-ledger.ts`):
 *   task_create / task_list / task_claim / task_update
 *
 * Registered from `registerOrchestrationTools` and listed in
 * `DEFAULT_ORCHESTRATOR_TOOLS` — tasks are exactly what spawned children
 * SHOULD touch. Like the policy tools, the four names are registered
 * UNCONDITIONALLY (a tool declared in a scope's subset but not registered
 * on the server hangs the MCP handshake — empirically verified); when no
 * ledger is wired the handlers answer a structured error instead.
 *
 * All four go through the same (possibly wrapped) server, so every default
 * mount lists all four or none — `DEFAULT_ALWAYS_ON_TOOLS` (index.ts) keeps
 * them together under deferred loading. A session that sees `task_list` but
 * not the write verbs is on a mount configured to split them: a custom
 * `defaults.mcp.deferredTools.alwaysOn` (it REPLACES the default set) that
 * names only `task_list` ⇒ the other three are deferred, reachable through
 * `tool_search`; or an `allowTools` scope (AGENT.md `tools:`) that names only
 * `task_list` ⇒ they are not registered at all. `session_capabilities`
 * shows which list the harness actually loaded. Pinned by
 * `__tests__/task-tools-visibility.test.ts`.
 *
 * Caller identity drives ACL + the default board: a scoped child arrives
 * with `callerScope.ownerSessionId` (the same identity the policy tools
 * scope on) → a `{kind:"session"}` caller whose default board is its
 * lineage's `tree:<root>`; the root `/mcp` endpoint attributed by
 * `?callerSessionId=` is ALSO that session (not the operator), so its
 * default board is its `tree:<root>` too. Only a root endpoint with no
 * caller attribution falls back to the operator, whose default board is
 * `ws:<workspaceSlug>`. A root caller named by
 * `defaults.tasks.operatorDelegates` stays a session caller (attribution,
 * `owner`, `sessions[]`) but keeps the operator's ledger rights. An unbound
 * scope (token minted, owner not yet bound) can act as nobody — same
 * refusal as `policy_attach`.
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { z } from "zod"

import { gateInputSchema } from "./orchestration-tools.js"
import { jsonTolerant } from "../json-tolerant.js"
import { opaqueSchema } from "../tools/tool-schema-opaque.js"
import { withToolSubset } from "../tools/tool-subset.js"
import { catchErrors, paginated } from "@agentproto/tool"
import { registerBuiltinTool } from "@agentproto/mcp-server"
import { TASK_STATUSES } from "./task-ledger.js"
import { registerTaskStewardStatusTool } from "./task-steward-tool.js"
import { buildInflightView, type InflightSessionLookup } from "./task-views.js"
import type {
  TaskCaller,
  TaskLedger,
  TaskRecord,
  TaskWriteResult,
} from "./task-ledger.js"

type McpTextResult = { content: Array<{ type: "text"; text: string }>; isError?: boolean }

export interface RegisterTaskToolsOptions {
  /** The ledger. Absent → the tools register but answer a structured
   *  "task ledger not available" error (handshake-safe). */
  ledger?: TaskLedger
  /** The calling orchestrator's scope, when the tools are being mounted on
   *  the scoped sub-gateway. Same shape the policy tools take. */
  callerScope?: { ownerSessionId?: string }
  /** The calling session id read from `?callerSessionId=` on the ROOT `/mcp`
   *  endpoint — the same per-request identity `registerOrchestrationTools`
   *  receives. It only NARROWS privileges (operator → session), never widens
   *  them, and a bound `callerScope` outranks it. */
  callerSessionId?: string
  /** Whether that caller keeps the ledger's operator rights while remaining
   *  attributed under its own id — true only when `config.json`'s
   *  `defaults.tasks.operatorDelegates` names it. Never consulted for a
   *  bound `callerScope`. */
  isOperatorDelegate?: (sessionId: string) => boolean
  /** Whether that session is a spawn-tree descendant of an operator
   *  delegate. Grants write rights on the operator's `ws:*` board only
   *  (see `TaskCaller.delegateDescendant`). */
  isDelegateDescendant?: (sessionId: string) => boolean
  /** Session lookup for `task_list` `view: "inflight"` (owner liveness). */
  sessionLookup?: InflightSessionLookup
  /** Optional allowlist — same semantics as the other register passes. */
  toolSubset?: ReadonlySet<string>
}

/** JSON-in-a-text-block reply, the house shape for these tool families. */
function jsonContent(payload: unknown): {
  content: Array<{ type: "text"; text: string }>
} {
  return { content: [{ type: "text", text: JSON.stringify(payload) }] }
}

/** Render a ledger write result onto the tool reply. A rev-CAS conflict is
 *  a FIRST-CLASS reply (`{conflict:true, current}`) — the caller rebases
 *  off `current`, it isn't a tool error. */
function writeResultContent(result: TaskWriteResult): {
  content: Array<{ type: "text"; text: string }>
} {
  if (result.ok) {
    return jsonContent({
      task: result.task,
      ...(result.verifying ? { verifying: true } : {}),
      ...(result.existing ? { existing: true } : {}),
    })
  }
  if (result.conflict) {
    return jsonContent({ conflict: true, current: result.current })
  }
  return jsonContent({
    error: result.error,
    ...(result.code ? { code: result.code } : {}),
    ...(result.taskId ? { taskId: result.taskId } : {}),
    ...(result.status ? { status: result.status } : {}),
  })
}

export function registerTaskTools(
  rawServer: McpServer,
  opts: RegisterTaskToolsOptions,
): void {
  const server = opts.toolSubset
    ? withToolSubset(rawServer, opts.toolSubset)
    : rawServer
  const { ledger, callerScope, callerSessionId, isOperatorDelegate, isDelegateDescendant, sessionLookup } =
    opts

  /**
   * Resolve the calling identity. A bound scope is that session; an unbound
   * scope is nobody — the caller gets a clear refusal rather than silently
   * acting as the operator. Without a scope, a root `/mcp` caller attributed
   * by `?callerSessionId=` is that session; only an unattributed root call
   * is the operator.
   */
  const resolveCaller = (): TaskCaller | { error: string } => {
    if (callerScope) {
      if (!callerScope.ownerSessionId) {
        return { error: "scope is not yet bound to a session; cannot touch tasks" }
      }
      return {
        kind: "session",
        sessionId: callerScope.ownerSessionId,
        ...(isDelegateDescendant?.(callerScope.ownerSessionId)
          ? { delegateDescendant: true as const }
          : {}),
      }
    }
    if (callerSessionId) {
      return {
        kind: "session",
        sessionId: callerSessionId,
        ...(isOperatorDelegate?.(callerSessionId) ? { actsAsOperator: true } : {}),
        ...(isDelegateDescendant?.(callerSessionId)
          ? { delegateDescendant: true as const }
          : {}),
      }
    }
    return { kind: "operator" }
  }

  const notAvailable = jsonContent({ error: "task ledger not available" })

  /** The board a `task_list` call reads (its `boardId`, else the caller's). */
  const resolvedBoardId = (taskListCall: unknown): string => {
    const boardFilter = (taskListCall ?? {}) as { boardId?: string }
    return (ledger as TaskLedger).resolveBoardId(resolveCaller() as TaskCaller, boardFilter.boardId)
  }

  // ── task_create ───────────────────────────────────────────────────
  server.tool(
    "task_create",
    "Create a task on the caller's board (default: your lineage board `tree:<root>`, else the " +
      "operator's `ws:<slug>`) — declared intent, not a run. No `owner` = claimable; `\"self\"` " +
      "keeps it. `verify` gates a `done` report.",
    {
      title: z.string().min(1).describe("Title."),
      description: z.string().optional().describe("Context."),
      boardId: z
        .string()
        .optional()
        .describe("Explicit board. Omit → the caller's default board."),
      owner: z
        .string()
        .optional()
        .describe(
          "Pre-assign: a sessionId, \"human\", \"operator\", or \"self\". Omit → claimable by anyone.",
        ),
      blockedBy: jsonTolerant(z.array(z.string()))
        .optional()
        .describe("Task ids this depends on (feeds `readiness`)."),
      verify: jsonTolerant(opaqueSchema(gateInputSchema))
        .optional()
        .describe(
          `Opt-in done-gate (policy_attach's \`gate\` shape): shell (exit 0 = pass) or judge agent. Details: tool_help {name:"task_create", topic:"verify"}`
        ),
      meta: jsonTolerant(z.record(z.string(), z.string()))
        .optional()
        .describe("Free-form provenance (prUrl, …)."),
      idempotencyKey: z.string().min(1).optional().describe(`Per-board dedupe key. Details: tool_help {name:"task_create", topic:"idempotency"}`),
      expiresAt: z.string().optional().describe("ISO date; stored only."),
    },
    async input => {
      if (!ledger) return notAvailable
      const caller = resolveCaller()
      if ("error" in caller) return jsonContent({ error: caller.error })
      const owner =
        input.owner === "self"
          ? caller.kind === "session"
            ? caller.sessionId
            : "operator"
          : input.owner
      const result = ledger.create(
        {
          title: input.title,
          ...(input.description !== undefined ? { description: input.description } : {}),
          ...(input.boardId !== undefined ? { boardId: input.boardId } : {}),
          ...(owner !== undefined ? { owner } : {}),
          ...(input.blockedBy !== undefined ? { blockedBy: input.blockedBy } : {}),
          ...(input.verify !== undefined ? { verify: input.verify } : {}),
          ...(input.meta !== undefined ? { meta: input.meta } : {}),
          ...(input.idempotencyKey !== undefined ? { idempotencyKey: input.idempotencyKey } : {}),
          ...(input.expiresAt !== undefined ? { expiresAt: input.expiresAt } : {}),
        },
        caller,
      )
      return writeResultContent(result)
    },
  )

  // ── task_list ─────────────────────────────────────────────────────
  const compactTaskItem = (t: TaskRecord) => ({
    taskId: t.taskId,
    rev: t.rev,
    title: t.title,
    status: t.status,
    owner: t.owner,
    boardId: t.boardId,
    blockedBy: t.blockedBy,
    hasVerify: t.verify !== undefined,
    createdAt: t.createdAt,
    updatedAt: t.updatedAt,
    closedAt: t.closedAt,
    readiness: t.readiness,
    closedReason: t.closedReason,
    hold: t.hold,
    verification: t.verification,
    prs: t.prs,
    releasedAt: t.meta?.releasedAt,
    expiresAt: t.expiresAt,
  })

  const taskListSchema = z.object({
    boardId: z
      .string()
      .optional()
      .describe("Board; default: caller's."),
    status: z.enum(TASK_STATUSES).optional().describe("Status filter."),
    includeClosed: z
      .boolean()
      .optional()
      .describe("Include closed."),
    view: z.literal("inflight").optional().describe("Inflight report."),
    staleDays: z.number().int().min(1).optional().describe("Idle days."),
  })
  type TaskListInput = z.infer<typeof taskListSchema>

  registerBuiltinTool<TaskListInput, TaskRecord[] | McpTextResult>(server, {
    id: "task_list",
    description: "List OPEN tasks on a board (default: the caller's); `includeClosed`/`status` widens; " +
      "`view:\"inflight\"` = in-flight report. Compact; `full: true` for all. " +
      "If unlisted, `tool_search select:task_create,task_claim,task_update`. " +
      "Details: tool_help {name:\"task_list\"}.",
    inputSchema: taskListSchema,
    handler: async (input) => {
      if (!ledger) return notAvailable
      const caller = resolveCaller()
      if ("error" in caller) return jsonContent({ error: caller.error })
      if (input.staleDays !== undefined && input.view !== "inflight") {
        return jsonContent({ error: "`staleDays` needs view \"inflight\"" })
      }
      if (input.view === "inflight") {
        if (input.status !== undefined || input.includeClosed !== undefined) {
          return jsonContent({ error: "`status` and `includeClosed` cannot be combined with view \"inflight\"" })
        }
        const open = ledger.list(
          { ...(input.boardId !== undefined ? { boardId: input.boardId } : {}) },
          caller,
        )
        return jsonContent({
          boardId: resolvedBoardId(input),
          ...buildInflightView(open, {
            ...(input.staleDays !== undefined ? { staleDays: input.staleDays } : {}),
            ...(sessionLookup ? { sessions: sessionLookup } : {}),
          }),
        })
      }
      return ledger.list(
        {
          ...(input.boardId !== undefined ? { boardId: input.boardId } : {}),
          ...(input.status !== undefined ? { status: input.status } : {}),
          ...(input.includeClosed !== undefined
            ? { includeClosed: input.includeClosed }
            : {}),
        },
        caller,
      )
    },
    transformers: [
      catchErrors(),
      paginated({
        project: compactTaskItem,
        keyOf: t => t.taskId,
        defaultBody: (rows, taskListCall) => ({ boardId: resolvedBoardId(taskListCall), tasks: rows }),
        // Pages carry the board too, so a paging reader (the work board)
        // still learns which board it is showing.
        pageExtra: taskListCall => ({ boardId: resolvedBoardId(taskListCall) }),
      }),
    ],
  })

  // ── task_claim ────────────────────────────────────────────────────
  server.tool(
    "task_claim",
    "Claim a claimable task (CAS): needs a pending, ownerless task and a matching `rev`; " +
      "you become owner and it goes in_progress. A lost race answers `{conflict:true, current}` — " +
      "re-read, don't assume the claim landed. Claim BEFORE working.",
    {
      taskId: z.string().describe("Task id from task_list / task_create."),
      rev: z
        .number()
        .int()
        .min(0)
        .describe("The rev you last read. A mismatch means someone moved first."),
    },
    async input => {
      if (!ledger) return notAvailable
      const caller = resolveCaller()
      if ("error" in caller) return jsonContent({ error: caller.error })
      return writeResultContent(
        ledger.claim({ taskId: input.taskId, rev: input.rev }, caller),
      )
    },
  )

  // ── task_update ───────────────────────────────────────────────────
  const taskArtifactLinkSchema = z.union([
    z.object({ sessionId: z.string(), key: z.string(), sha256: z.string() }),
    z.object({ approvalId: z.string() }),
  ])

  server.tool(
    "task_update",
    "Update a task (rev-CAS; mismatch → {conflict:true, current}). Owner: status/release; " +
      "creator/operator: fields/reassign. tool_help {name:\"task_update\"}.",
    {
      taskId: z.string().describe("Task id from task_list / task_create."),
      rev: z.number().int().min(0).describe("The rev you last read."),
      status: z
        .enum(TASK_STATUSES)
        .optional()
        .describe(
          "Target status. Allowed moves: pending → in_progress | cancelled; " +
            "in_progress → pending | done | failed | cancelled | awaiting_approval; " +
            "awaiting_approval → in_progress | cancelled; done → pending (reopens); " +
            "failed and cancelled are terminal. pending → done is refused: claim the " +
            "task first (task_claim or status in_progress), then mark it done. " +
            "Details: tool_help {name:\"task_update\"}.",
        ),
      title: z.string().optional().describe("New title (creator/operator)."),
      description: z.string().optional().describe("New description (creator/operator)."),
      blockedBy: jsonTolerant(z.array(z.string()))
        .optional()
        .describe("Replace the dependency list (creator/operator)."),
      owner: z
        .union([z.string(), z.null()])
        .optional()
        .describe("Reassign (sessionId / human / operator) or release with null."),
      evidence: jsonTolerant(
        opaqueSchema(z.object({ policyId: z.string().min(1) }))
      )
        .optional()
        .describe(
          `Already-passed policy standing in for the gate. Details: tool_help {name:"task_update", topic:"evidence"}`
        ),
      note: z
        .string()
        .optional()
        .describe("Free-text note (meta.note)."),
      approvalIds: jsonTolerant(z.array(z.string()))
        .optional()
        .describe("Replace linked approval ids; required to move into awaiting_approval."),
      artifacts: jsonTolerant(
        opaqueSchema(z.array(taskArtifactLinkSchema))
      )
        .optional()
        .describe(
          `Replace the evidence trail. Details: tool_help {name:"task_update", topic:"artifacts"}`
        ),
      hold: z
        .object({ kind: z.enum(["needs-input", "external"]), reason: z.string().min(1) })
        .nullable()
        .optional()
        .describe("Park the task; null clears."),
    },
    async input => {
      if (!ledger) return notAvailable
      const caller = resolveCaller()
      if ("error" in caller) return jsonContent({ error: caller.error })
      return writeResultContent(
        ledger.update(
          {
            taskId: input.taskId,
            rev: input.rev,
            ...(input.status !== undefined ? { status: input.status } : {}),
            ...(input.title !== undefined ? { title: input.title } : {}),
            ...(input.description !== undefined
              ? { description: input.description }
              : {}),
            ...(input.blockedBy !== undefined ? { blockedBy: input.blockedBy } : {}),
            ...(input.owner !== undefined ? { owner: input.owner } : {}),
            ...(input.evidence !== undefined ? { evidence: input.evidence } : {}),
            ...(input.note !== undefined ? { note: input.note } : {}),
            ...(input.approvalIds !== undefined ? { approvalIds: input.approvalIds } : {}),
            ...(input.artifacts !== undefined ? { artifacts: input.artifacts } : {}),
            ...(input.hold !== undefined ? { hold: input.hold } : {}),
          },
          caller,
        ),
      )
    },
  )

  registerTaskStewardStatusTool(server, {
    ...(ledger ? { ledger } : {}),
    isOperator: () => {
      const caller = resolveCaller()
      return !("error" in caller) && (caller.kind === "operator" || caller.actsAsOperator === true)
    },
  })
}
