import { z } from "zod"
import type { QueuedPromptView, SessionDescriptor } from "../sessions/types.js"
import { collectSubtree } from "../agent-tools.js"
import { sessionRefSchema } from "../sessions/ref.js"
import type { SessionToolsContext } from "./context.js"
import { attachReviewBadges, buildSessionTree, compactQueuedPromptView, groupNoiseRoots, groupRootsByOrigin, resolveReviewBadges, resolveSessionDesc, sessionRefQuery, type SessionTreeNode } from "./helpers.js"

/** Registers this family's tools (moved verbatim out of the former single registrar; order is preserved by the caller). */
export function registerTreeQueueTools(ctx: SessionToolsContext): void {
  const { server, registry, callerScope, reviewRunner, registerPaginatedListTool } = ctx
  // ── session_tree (WP5) ────────────────────────────────────────
  server.tool(
    "session_tree",
    "Return the orchestrator session hierarchy as a nested tree (nodes: id, label, status, " +
      "depth, harness, parentSessionId, continuedFrom, isOrchestrator). Review/workflow roots " +
      "collapse under one synthetic `reviews:<key>` group. Pass `nodeId` + `direction` for one " +
      "slice (`children`/`parent`/`siblings`/`ancestors`/`descendants`). " +
      "Details: tool_help {name:\"session_tree\"}.",
    {
      onlyAlive: z
        .boolean()
        .optional()
        .describe(
          "Only running/starting sessions (and their subtree). Default false.",
        ),
      groupByOrigin: z
        .boolean()
        .optional()
        .describe(
          "Default true: also return `byOrigin`. Ignored in navigation mode.",
        ),
      nodeId: z
        .string()
        .min(1)
        .optional()
        .describe(
          "Scope navigation to this session id; pair with `direction`.",
        ),
      direction: z
        .enum(["children", "parent", "siblings", "ancestors", "descendants"])
        .optional()
        .describe(
          "Which slice of `nodeId` to return; pair with `nodeId`.",
        ),
      depth: z
        .number().int().min(1)
        .optional()
        .describe(
          "Level cap for `children`/`ancestors`/`descendants`; omit for unlimited.",
        ),
    },
    async input => {
      // Full list (includeArchived) for subtree correctness — see
      // session_list's docblock; archived rows are hidden below,
      // unconditionally (this tool has no includeArchived opt-in).
      let rows = registry.list({ includeArchived: true })
      // Subtree scoping (WP5 / WP4): same gate as session_list.
      if (callerScope) {
        const subtree = collectSubtree(callerScope.ownerSessionId, rows)
        rows = rows.filter(s => subtree.has(s.id))
      }
      rows = rows.filter(s => !s.archived)
      if (input.onlyAlive) {
        rows = rows.filter(
          s => s.status === "running" || s.status === "starting",
        )
      }
      // One index-backed ledger lookup (+ the in-process runner list) for
      // every visible node, never a per-node query — see resolveReviewBadges.
      const reviewBadgesById = reviewRunner
        ? await resolveReviewBadges(reviewRunner, rows.map(s => s.id))
        : undefined
      const badgesFor = reviewBadgesById ? (id: string) => reviewBadgesById.get(id) : undefined
      // ── Navigation mode (nodeId + direction) ──────────────────────
      // Additive slice of the tree: when both params arrive, walk the flat
      // (already scope/onlyAlive/archived-filtered) list instead of building
      // the whole dump. Exactly one of the two params is a validation error,
      // not a silent fallback to the full dump (PR #1194 bug class).
      if (input.nodeId !== undefined || input.direction !== undefined) {
        if (input.nodeId === undefined || input.direction === undefined) {
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  error:
                    "session_tree: `nodeId` and `direction` must be passed " +
                    "together — got " +
                    (input.nodeId === undefined ? "only `direction`" : "only `nodeId`") +
                    ". Omit both for the full tree dump.",
                }),
              },
            ],
            isError: true,
          }
        }
        const nodeDesc = rows.find(s => s.id === input.nodeId)
        if (!nodeDesc) {
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  error:
                    `session_tree: node "${input.nodeId}" not found in the ` +
                    "(scope-filtered) session list — it may be archived, dead " +
                    "under onlyAlive, or outside the caller's subtree.",
                }),
              },
            ],
            isError: true,
          }
        }
        // Same parent→children index buildSessionTree uses, so `isOrchestrator`
        // and depth ordering stay consistent with the full-dump view.
        const idSet = new Set(rows.map(s => s.id))
        const childrenOf = new Map<string, SessionDescriptor[]>()
        for (const s of rows) {
          if (s.parentSessionId && idSet.has(s.parentSessionId)) {
            const arr = childrenOf.get(s.parentSessionId)
            if (arr) arr.push(s)
            else childrenOf.set(s.parentSessionId, [s])
          }
        }
        const orchestratorIds = new Set(childrenOf.keys())
        const toNode = (s: SessionDescriptor): SessionTreeNode => ({
          id: s.id,
          ...(s.label ? { label: s.label } : {}),
          status: s.status,
          currentPhase: s.currentPhase,
          secondsSinceLastActivity: s.secondsSinceLastActivity,
          toolCallsThisTurn: s.toolCallsThisTurn,
          depth: s.depth ?? 0,
          ...(s.adapterSlug ? { adapterSlug: s.adapterSlug } : {}),
          ...((s.harness ?? s.adapterSlug) ? { harness: s.harness ?? s.adapterSlug } : {}),
          ...(s.parentSessionId ? { parentSessionId: s.parentSessionId } : {}),
          ...(s.origin ? { origin: s.origin } : {}),
          ...(s.continuedFrom ? { continuedFrom: s.continuedFrom } : {}),
          ...(s.continuationGeneration !== undefined
            ? { continuationGeneration: s.continuationGeneration }
            : {}),
          ...(s.workspaceSlug ? { workspaceSlug: s.workspaceSlug } : {}),
          ...(s.worktreePath ? { worktreePath: s.worktreePath } : {}),
          isOrchestrator: orchestratorIds.has(s.id),
          children: [],
        })
        const sortSiblings = (list: SessionDescriptor[]) =>
          [...list].sort((a, b) => (a.depth ?? 0) - (b.depth ?? 0))

        let body: Record<string, unknown>
        switch (input.direction) {
          case "children": {
            const kids =
              input.depth !== undefined && input.depth < 1
                ? []
                : sortSiblings(childrenOf.get(nodeDesc.id) ?? []).map(toNode)
            body = { children: kids }
            break
          }
          case "parent": {
            const parent =
              nodeDesc.parentSessionId && idSet.has(nodeDesc.parentSessionId)
                ? toNode(rows.find(s => s.id === nodeDesc.parentSessionId)!)
                : null
            body = { parent }
            break
          }
          case "siblings": {
            const sibs = nodeDesc.parentSessionId
              ? sortSiblings(childrenOf.get(nodeDesc.parentSessionId) ?? [])
                  .filter(s => s.id !== nodeDesc.id)
                  .map(toNode)
              : []
            body = { siblings: sibs }
            break
          }
          case "ancestors": {
            const chain: SessionDescriptor[] = []
            let cur = nodeDesc.parentSessionId
            while (cur && idSet.has(cur)) {
              const desc = rows.find(s => s.id === cur)
              if (!desc) break
              chain.push(desc)
              if (input.depth !== undefined && chain.length >= input.depth) break
              cur = desc.parentSessionId
            }
            body = { ancestors: chain.map(toNode) }
            break
          }
          case "descendants": {
            // BFS from the node, at most `depth` levels deep (undefined =
            // unlimited). Only nodes inside the included set are attached, so
            // the nesting stops exactly at the cap.
            const included = new Set<string>([nodeDesc.id])
            let frontier: SessionDescriptor[] = [nodeDesc]
            let level = 0
            while (frontier.length > 0 && (input.depth === undefined || level < input.depth)) {
              const next: SessionDescriptor[] = []
              for (const f of frontier) {
                for (const c of sortSiblings(childrenOf.get(f.id) ?? [])) {
                  if (!included.has(c.id)) {
                    included.add(c.id)
                    next.push(c)
                  }
                }
              }
              frontier = next
              level++
            }
            const subtreeRoot = toNode(nodeDesc)
            const attach = (n: SessionTreeNode): SessionTreeNode => ({
              ...n,
              children: sortSiblings(childrenOf.get(n.id) ?? [])
                .filter(c => included.has(c.id))
                .map(toNode)
                .map(attach),
            })
            body = { tree: [attach(subtreeRoot)] }
            break
          }
          default: {
            body = {}
            break
          }
        }
        if (badgesFor) {
          if ("children" in body) body = { children: attachReviewBadges(body.children as SessionTreeNode[], badgesFor) }
          else if ("parent" in body) {
            const parent = body.parent as SessionTreeNode | null
            body = { parent: parent ? attachReviewBadges([parent], badgesFor)[0]! : null }
          } else if ("siblings" in body) body = { siblings: attachReviewBadges(body.siblings as SessionTreeNode[], badgesFor) }
          else if ("ancestors" in body) body = { ancestors: attachReviewBadges(body.ancestors as SessionTreeNode[], badgesFor) }
          else if ("tree" in body) body = { tree: attachReviewBadges(body.tree as SessionTreeNode[], badgesFor) }
        }
        return {
          content: [{ type: "text", text: JSON.stringify(body) }],
        }
      }
      const built = badgesFor ? attachReviewBadges(buildSessionTree(rows), badgesFor) : buildSessionTree(rows)
      // Collapse review-lane / workflow-stage roots under one synthetic
      // `reviews · <checkout>` parent per checkout — see groupNoiseRoots.
      // `byOrigin` is derived from the GROUPED tree so the companion view
      // always mirrors what `tree` shows.
      const tree = groupNoiseRoots(built)
      // Additive companion view: the same roots bucketed by `origin` so a
      // client can show "claude-code desktop vs vscode extension vs cron"
      // groups — the human-launched roots have no agent parent to nest under,
      // so origin is their only cluster key. `tree` is unchanged.
      const byOrigin = groupRootsByOrigin(tree)
      const body =
        input.groupByOrigin === false
          ? { tree }
          : { tree, byOrigin }
      return {
        content: [
          { type: "text", text: JSON.stringify(body) },
        ],
      }
    },
  )

  // ── session_queue_list ───────────────────────────────────────
  // After-the-fact inspection of a session's prompt FIFO: what's sitting in
  // the queue RIGHT NOW (origin, preview, text, queuedAt, position), not just the
  // enqueue-time acknowledgment `POST /sessions/:id/prompt` already echoes.
  // Position 0 is next to dispatch. Reads `registry.listQueuedPrompts`, the
  // same projection the HTTP route / GET /sessions/:id/queue serves, so the
  // MCP and REST surfaces can't drift. Migrated onto the AIP contract layer
  // (session_list's pattern): entries are COMPACT by default (id/origin/
  // preview/position; `queuedAt` stays behind `full: true`).
  const sessionQueueListSchema = z.object({
    ...sessionRefSchema(z),
  })
  registerPaginatedListTool<z.infer<typeof sessionQueueListSchema>, QueuedPromptView>({
    id: "session_queue_list",
    description:
      "List the prompts currently queued on a live session (its prompt FIFO — " +
      "prompts that arrived mid-turn with queueing enabled and are waiting " +
      "to dispatch once the current turn ends). Each entry carries `position` " +
      "(0 = next to dispatch), `origin` (who queued it: \"user\", \"agent " +
      "<sessionId>\", \"child <sessionId>\"), `preview` (short text of the " +
      "message), and `text` (the full prompt text); pass `full: true` to also " +
      "get `queuedAt`. " +
      "Pair with `session_queue_promote` (jump an " +
      "item to the front without touching the in-flight turn), " +
      "`session_queue_deliver` (interrupt the current turn and dispatch this " +
      "item NOW), and `session_queue_drop` (remove without delivering).",
    schema: sessionQueueListSchema,
    body: async input => {
      const desc = resolveSessionDesc(registry, input)
      if (!desc) {
        throw new Error(`no session "${sessionRefQuery(input)}" found`)
      }
      // Subtree scoping (WP4/WP5): same gate as session_list/session_tree —
      // a scoped orchestrator only sees its own subtree's queues.
      if (callerScope) {
        const subtree = collectSubtree(callerScope.ownerSessionId, registry.list({ includeArchived: true }))
        if (!subtree.has(desc.id)) {
          throw new Error(
            `session "${desc.id}" is outside the caller's subtree`,
          )
        }
      }
      return registry.listQueuedPrompts(desc.id) ?? []
    },
    project: compactQueuedPromptView,
    keyOf: q => q.id,
    itemKey: "queue",
  })

  // ── session_queue_promote ──────────────────────────────────────
  // Reorder-only force: jump an already-queued item to the front WITHOUT
  // touching the in-flight turn. Distinct from `session_queue_deliver`.
  server.tool(
    "session_queue_promote",
    "Move an already-queued prompt to the FRONT of a session's queue (position 0, " +
      "next to dispatch once the current turn ends) WITHOUT cancelling or touching " +
      "the in-flight turn — a queue-reordering operation only. This is the " +
      "after-the-fact counterpart of `force` on `POST /sessions/:id/prompt`, but " +
      "acting on an item already in the queue. Distinct from `session_queue_deliver` " +
      "(which interrupts and dispatches immediately). The queueId comes from " +
      "`session_queue_list`.",
    {
      ...sessionRefSchema(z),
      queueId: z
        .string()
        .min(1)
        .describe("The queued item's id, from `session_queue_list`."),
    },
    async input => {
      const desc = resolveSessionDesc(registry, input)
      if (!desc) {
        return {
          content: [
            { type: "text", text: JSON.stringify({ error: `no session "${sessionRefQuery(input)}" found` }) },
          ],
          isError: true,
        }
      }
      const result = registry.promoteQueuedPrompt(desc.id, input.queueId)
      if (!result.promoted) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({ error: `no queued item "${input.queueId}" on session "${desc.id}"` }),
            },
          ],
          isError: true,
        }
      }
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({ ok: true, sessionId: desc.id, queueId: input.queueId, position: result.position }),
          },
        ],
      }
    },
  )

  // ── session_queue_deliver ──────────────────────────────────────
  // Deliver-now (interrupt): cancel the in-flight turn and dispatch a
  // SPECIFIC queued item as the new turn, removing it from the queue. The
  // "I need this NOW" op — deliberately distinct from promote.
  server.tool(
    "session_queue_deliver",
    "Immediately dispatch a SPECIFIC queued prompt by interrupting whatever " +
      "turn is currently running on the session and delivering this item as " +
      "the new turn (removing it from the queue). The \"I need this NOW\" op — " +
      "distinct from `session_queue_promote`, which only reorders and lets the " +
      "current turn finish. The delivered prompt opens with a one-line " +
      "`[agentproto]` notice telling the agent its turn was cut to deliver " +
      "it, not stopped; the rest of the queue drains FIFO once that turn " +
      "ends on its own. No-op (error) if the item is not in the queue. " +
      "Pass `queueIds` instead of `queueId` to deliver several at once: one " +
      "turn, in queue order, with at most one interrupt, each message keeping " +
      "its sender and attachments. The result lists `delivered`, `remaining` " +
      "(with a reason) and `gone` (already left the queue, not an error). " +
      "Ids come from `session_queue_list`.",
    {
      ...sessionRefSchema(z),
      queueId: z
        .string()
        .min(1)
        .optional()
        .describe("One queued item's id, from `session_queue_list`."),
      queueIds: z
        .array(z.string().min(1))
        .min(1)
        .optional()
        .describe("Several queued item ids, delivered as one turn. Use instead of `queueId`."),
    },
    async input => {
      const desc = resolveSessionDesc(registry, input)
      if (!desc) {
        return {
          content: [
            { type: "text", text: JSON.stringify({ error: `no session "${sessionRefQuery(input)}" found` }) },
          ],
          isError: true,
        }
      }
      try {
        if ((input.queueId === undefined) === (input.queueIds === undefined)) {
          throw new Error("pass exactly one of `queueId` or `queueIds`")
        }
        if (input.queueIds !== undefined) {
          const batch = await registry.deliverQueuedBatch(desc.id, input.queueIds)
          if (!batch) throw new Error(`no session "${desc.id}" found`)
          return {
            content: [{ type: "text", text: JSON.stringify({ ok: true, sessionId: desc.id, ...batch }, null, 2) }],
          }
        }
        const queueId = input.queueId!
        const result = await registry.deliverQueuedPrompt(desc.id, queueId)
        if (!result.delivered) {
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({ error: `no queued item "${queueId}" on session "${desc.id}"` }),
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
                { ok: true, sessionId: desc.id, queueId, interrupted: result.interrupted },
                null,
                2,
              ),
            },
          ],
        }
      } catch (err) {
        return {
          content: [
            { type: "text", text: `session_queue_deliver: ${err instanceof Error ? err.message : String(err)}` },
          ],
          isError: true,
        }
      }
    },
  )

  // ── session_queue_drop ─────────────────────────────────────────
  server.tool(
    "session_queue_drop",
    "Remove a prompt from a session's queue WITHOUT ever delivering it — it is " +
      "cancelled, not dispatched. Idempotent: an unknown session or an item that's " +
      "already gone (dispatched, removed, or never existed) reports `removed:false` " +
      "rather than erroring, matching the no-op-is-not-an-error shape of " +
      "`POST /sessions/:id/interrupt`. The queueId comes from `session_queue_list`.",
    {
      ...sessionRefSchema(z),
      queueId: z
        .string()
        .min(1)
        .describe("The queued item's id, from `session_queue_list`."),
    },
    async input => {
      const desc = resolveSessionDesc(registry, input)
      if (!desc) {
        return {
          content: [
            { type: "text", text: JSON.stringify({ error: `no session "${sessionRefQuery(input)}" found` }) },
          ],
          isError: true,
        }
      }
      const { removed } = registry.removeQueuedPrompt(desc.id, input.queueId)
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              { ok: true, sessionId: desc.id, queueId: input.queueId, removed },
              null,
              2,
            ),
          },
        ],
      }
    },
  )

  // ── session_bg_task_tail ─────────────────────────────────────────
  // A currently-running background task's info plus a tail of its output —
  // the MCP twin of `GET /sessions/:id/background-tasks/:taskId/tail`. See
  // `SessionsRegistry.readBackgroundTaskTail`'s doc for the taskId-only
  // (never a raw path) scoping that keeps this from becoming an arbitrary-
  // file-read tool. `taskId` comes from `SessionDescriptor.backgroundTasks`
  // (`session_list` / `session_get`'s `backgroundTasks` field).
  server.tool(
    "session_bg_task_tail",
    "Peek at a currently-RUNNING background task's output (a backgrounded " +
      "Bash command, a monitor, ...) — the last lines of its output file, " +
      "plus the task's own info (kind, description, status). Only works " +
      "while the task is still tracked as running on " +
      "`SessionDescriptor.backgroundTasks`; a settled task is dropped from " +
      "that list moments after it reports terminal status, so this errors " +
      "for one that already finished — use the `session:bg-task` event's " +
      "own `summary` for that instead. `taskId` comes from " +
      "`backgroundTasks` on `session_list` / `session_get`.",
    {
      ...sessionRefSchema(z),
      taskId: z
        .string()
        .min(1)
        .describe("The running task's id, from `SessionDescriptor.backgroundTasks`."),
    },
    async input => {
      const desc = resolveSessionDesc(registry, input)
      if (!desc) {
        return {
          content: [
            { type: "text", text: JSON.stringify({ error: `no session "${sessionRefQuery(input)}" found` }) },
          ],
          isError: true,
        }
      }
      const result = registry.readBackgroundTaskTail(desc.id, input.taskId)
      if (!result) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                error: `no running background task "${input.taskId}" on session "${desc.id}"`,
              }),
            },
          ],
          isError: true,
        }
      }
      return {
        content: [
          { type: "text", text: JSON.stringify({ ok: true, sessionId: desc.id, ...result }, null, 2) },
        ],
      }
    },
  )

}
