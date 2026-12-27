import { z } from "zod"
import type { SessionDescriptor } from "../sessions/types.js"
import { collectSubtree } from "../agent-tools.js"
import { effectiveCallerSessionId } from "../sessions/owner.js"
import { SESSION_SCREENCAST_NO_FRAME_MESSAGE } from "../browser/session-screencast.js"
import { projectSessionUsage } from "../accounts/usage.js"
import { rollupSessionSubtree } from "../accounts/usage-subtree.js"
import { computeContextContinuityStatus } from "../lifecycle/context-continuity.js"
import { continueInterruptedSessions } from "../lifecycle/continue-interrupted.js"
import { sessionRefSchema } from "../sessions/ref.js"
import type { SessionToolsContext } from "./context.js"
import { mcpBool, resolveSessionDesc, sessionRefQuery } from "./helpers.js"

/** Registers this family's tools (moved verbatim out of the former single registrar; order is preserved by the caller). */
export function registerSessionStateTools(ctx: SessionToolsContext): void {
  const { server, opts, registry, callerScope, callerSessionId } = ctx
  // ── session_continue_interrupted ─────────────────────────────────
  // Manual twin of `daemon.continueInterruptedOnBoot` — see
  // continue-interrupted.ts for eligibility. Dry-run by default: the first
  // call is a look, not a send.
  server.tool(
    "session_continue_interrupted",
    "List the sessions the LAST daemon restart cut off mid-turn " +
      "(`interrupted: true`) and — with `dryRun: false` — send each a one-shot " +
      "\"continue\" prompt (the interrupted prompt itself is never re-run). " +
      "Goes through the normal prompt path, so a dead-but-resumable session " +
      "resumes in place first. Skips sessions that aren't interrupted, were " +
      "interrupted by an older restart, aren't resumable, hit the resume " +
      "attempt cap, are already busy, or whose cwd no longer exists. Returns a per-session outcome " +
      "(`eligible` on a dry run, else `sent`/`skipped` with a reason/`failed`).",
    {
      dryRun: mcpBool
        .optional()
        .describe("Default true: only report what would be sent. Pass false to send."),
      ids: z
        .array(z.string().min(1))
        .optional()
        .describe(
          "Restrict to these sessions (id or name). Omitted ⇒ every session " +
            "interrupted by the last restart.",
        ),
      prompt: z
        .string()
        .optional()
        .describe("Custom continue prompt. Omitted ⇒ a default telling the agent " +
          "its turn was cut off by a restart and to check the state on disk."),
    },
    async input => {
      const subtree = callerScope
        ? collectSubtree(callerScope.ownerSessionId, registry.list({ includeArchived: true }))
        : undefined
      const result = await continueInterruptedSessions({
        registry,
        mode: "manual",
        dryRun: input.dryRun ?? true,
        ...(input.ids
          ? { ids: input.ids.map(ref => registry.findByIdOrName(ref)?.id ?? ref) }
          : {}),
        ...(input.prompt !== undefined ? { prompt: input.prompt } : {}),
        ...(subtree ? { visible: (d: SessionDescriptor) => subtree.has(d.id) } : {}),
      })
      return { content: [{ type: "text", text: JSON.stringify(result) }] }
    },
  )

  // ── session_usage ────────────────────────────────────────────────
  server.tool(
    "session_usage",
    "Return the usage accounting for one session — model, cumulative cost " +
      "(USD), input/output token counts, and the latest context-window size / " +
      "tokens-in-context. `source` says where `costUsd` came from: `adapter` " +
      "(the adapter's own usage reader, e.g. hermes state.db, or a usage_update " +
      "cost block), `computed` (tokens priced against agentproto's in-repo LLM " +
      "catalog), `no-pricing` (tokens present but the model isn't in the catalog " +
      "— cost is deliberately omitted, never fabricated), or `none` (nothing " +
      "measured). Also reports `cacheReadTokens` / `cacheWriteTokens` / " +
      "`reasoningTokens` where the adapter exposes them, `outputIncludesReasoning` and " +
      "`textTokens` when known, plus `turns`, " +
      "`toolCalls`, `durationMs` (time inside turns), and cumulative generation, text, " +
      "and reasoning wall times with matching token counters when measured. A `speed` block " +
      "turns those counters into tokens per second (`outputTokensPerSec`, `textTokensPerSec`, " +
      "`reasoningTokensPerSec`) plus `genShare` (the share of turn time spent generating, the " +
      "rest being tools and waiting) and the coverage of each rate; a rate whose tokens or wall " +
      "was never measured is omitted — never reported as 0. Absent fields are " +
      "omitted rather than zeroed. `includeSubtree: true` returns " +
      "`{ sessionId, self, subtree, children }` instead: `subtree` sums cost + " +
      "tokens (including the cache / reasoning split) over this session and " +
      "everything it (transitively) spawned, `children` lists the direct " +
      "children with their own cost/tokens and cache split. Same " +
      "lookup as `session_list` / `session_restart` (by id or name).",
    {
      ...sessionRefSchema(z),
      includeSubtree: z
        .boolean()
        .optional()
        .describe(
          "Also roll usage up over every session this one (transitively) spawned. " +
            "Totals only sum sessions that report a field; a field no session " +
            "reports is omitted.",
        ),
    },
    async input => {
      const desc = resolveSessionDesc(registry, input)
      if (!desc) {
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
      // Subtree scoping (WP4): mirror session_restart — a scoped orchestrator
      // only sees usage for sessions in its own subtree. Full list
      // (includeArchived) so an archived ancestor doesn't sever the
      // parent→child graph collectSubtree's BFS walks.
      if (callerScope) {
        const subtree = collectSubtree(
          callerScope.ownerSessionId,
          registry.list({ includeArchived: true }),
        )
        if (!subtree.has(desc.id)) {
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  error: "orchestrator_session_out_of_scope",
                  message:
                    `session_usage: session "${desc.id}" is not in your subtree — ` +
                    "a scoped orchestrator can only inspect sessions it (transitively) spawned.",
                  sessionId: desc.id,
                }),
              },
            ],
            isError: true,
          }
        }
      }
      if (input.includeSubtree) {
        const rollup = rollupSessionSubtree(desc, registry.list({ includeArchived: true }))
        return {
          content: [
            { type: "text", text: JSON.stringify({ sessionId: desc.id, ...rollup }) },
          ],
        }
      }
      const usage = projectSessionUsage(desc)
      return {
        content: [
          { type: "text", text: JSON.stringify({ sessionId: desc.id, ...usage }) },
        ],
      }
    },
  )

  // ── session_screencast_frame ────────────────────────────────────
  // Read-only, risk level 0, idempotent: never starts a recording. The reader
  // is the daemon's single instance (shared with the HTTP route) so the frame
  // cache and the 2-capture cap are not split. Not in any agent-scoped
  // profile; a caller session (`callerSessionId`, or a scoped orchestrator's
  // owner) may only read its own tab.
  server.registerTool(
    "session_screencast_frame",
    {
      description:
        "Return the current frame of one session's own open browser tab as a single " +
        "MCP image (JPEG), the same frame `GET /sessions/:id/screencast.jpg` serves. " +
        "Read-only: it never starts a recording. When the session has no open tab " +
        "(or the browser cannot be reached) the result is an error with one fixed " +
        "message that does not say which. Frames are cached ~800 ms, so poll no " +
        "faster than about every 1.5 s. An agent session may only ask for its own " +
        "`sessionId`.",
      inputSchema: {
        sessionId: z.string().min(1).describe("The session whose browser tab to capture."),
      },
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        destructiveHint: false,
        openWorldHint: false,
      },
    },
    async ({ sessionId }) => {
      const miss = {
        content: [{ type: "text" as const, text: SESSION_SCREENCAST_NO_FRAME_MESSAGE }],
        isError: true,
      }
      const caller = effectiveCallerSessionId(callerScope, callerSessionId)
      if (caller !== undefined && caller !== sessionId) {
        return {
          content: [
            {
              type: "text" as const,
              text: "session_screencast_frame: a session can only read its own browser tab.",
            },
          ],
          isError: true,
        }
      }
      try {
        const outcome = await opts.sessionScreencast?.read(sessionId)
        if (!outcome?.ok) return miss
        return {
          content: [
            {
              type: "image" as const,
              data: outcome.bytes.toString("base64"),
              mimeType: outcome.mimeType,
            },
          ],
        }
      } catch {
        return miss
      }
    },
  )

  // ── session_transcript ──────────────────────────────────────────
  server.tool(
    "session_transcript",
    "Return one session's conversation transcript, the actual messages the " +
      "daemon records for every session (local or sandbox). Unlike " +
      "`session_list` / `session_context_status` (which only know a session " +
      "exists) or `summarize_session` (one last line), this serves the turns: " +
      "each message carries `role` (user / assistant / system / tool), `text`, " +
      "and `toolCalls` (where present). Uses the SAME normalised read path as " +
      "`agentproto sessions export` / the `/sessions/:id/export` route, so the " +
      "shape matches. Reads from disk (never mutates anything); returns an " +
      "empty `messages` array when no transcript exists. `limit` keeps at most " +
      "N messages from the end, still in chronological order (the most recent exchange survives). Same lookup " +
      "+ owner scope as `session_usage` / `session_restart` (by id or name).",
    {
      ...sessionRefSchema(z),
      limit: z
        .number()
        .int()
        .positive()
        .optional()
        .describe(
          "Keep at most N messages, taken from the END of the transcript " +
            "(the most recent N, returned in chronological order). Omit for the whole conversation.",
        ),
    },
    async input => {
      const desc = resolveSessionDesc(registry, input)
      if (!desc) {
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
      if (callerScope) {
        const subtree = collectSubtree(
          callerScope.ownerSessionId,
          registry.list({ includeArchived: true }),
        )
        if (!subtree.has(desc.id)) {
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  error: "orchestrator_session_out_of_scope",
                  message:
                    `session_transcript: session "${desc.id}" is not in your subtree, ` +
                    "a scoped orchestrator can only inspect sessions it (transitively) spawned.",
                  sessionId: desc.id,
                }),
              },
            ],
            isError: true,
          }
        }
      }
      const { exportDaemonEventsSession } = await import("../transcripts/transcript-export.js")
      let session
      try {
        session = await exportDaemonEventsSession(desc.id, desc)
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        // Only "no events.jsonl" (the exporter's ENOENT case) is a genuinely
        // empty transcript; anything else (permissions, wrong dir, ...) is a
        // real failure and must not masquerade as an empty session.
        if (/no events\.jsonl for session/.test(message)) {
          session = { messages: [] as unknown[] }
        } else {
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  error: `session_transcript: failed to read transcript for "${desc.id}": ${message}`,
                  sessionId: desc.id,
                }),
              },
            ],
            isError: true,
          }
        }
      }
      const messages = input.limit && input.limit > 0 && session.messages.length > input.limit
        ? session.messages.slice(-input.limit)
        : session.messages
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({ sessionId: desc.id, count: messages.length, messages }),
          },
        ],
      }
    },
  )

  // ── session_context_status ───────────────────────────────────────
  server.tool(
    "session_context_status",
    "Return the context-continuity status for one session — current context " +
      "percentage, resolved policy thresholds, and the next automatic action " +
      "(warn / compact / continue-fresh / hard-stop). Also reports the " +
      "ABSOLUTE autocompact threshold (`autoCompactAtTokens`, tokens; " +
      "window-independent, unlike the percentages) and whether the session " +
      "is currently above it (`autoCompactAboveThreshold`).",
    {
      ...sessionRefSchema(z),
    },
    async input => {
      const desc = resolveSessionDesc(registry, input)
      if (!desc) {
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
      if (callerScope) {
        const subtree = collectSubtree(
          callerScope.ownerSessionId,
          registry.list({ includeArchived: true }),
        )
        if (!subtree.has(desc.id)) {
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  error: "orchestrator_session_out_of_scope",
                  message:
                    `session_context_status: session "${desc.id}" is not in your subtree.`,
                  sessionId: desc.id,
                }),
              },
            ],
            isError: true,
          }
        }
      }
      const policy = desc.contextContinuity ?? {
        mode: "ask",
        warnAtPct: 55,
        compactAtPct: 65,
        continueFreshAtPct: 75,
        hardStopAtPct: 90,
        goal: true,
        plan: true,
        decisions: true,
        changedFiles: true,
        gitStatus: true,
        tests: true,
        errors: true,
        risks: true,
        nextStep: true,
        config: true,
        label: "ask",
      }
      const status = computeContextContinuityStatus(
        desc.id,
        policy,
        desc.contextSize,
        desc.contextUsed,
        desc.model,
      )
      if (desc.autoCompactDisabledReason) {
        status.autoCompactDisabledReason = desc.autoCompactDisabledReason
      }
      return {
        content: [{ type: "text", text: JSON.stringify(status) }],
      }
    },
  )

}
