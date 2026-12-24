import { z } from "zod"
import type { SessionDescriptor } from "../sessions/types.js"
import { collectSubtree } from "../agent-tools.js"
import { sessionCapabilitiesBody } from "../sessions/capabilities-lines.js"
import { sessionEventsPath } from "../transcripts/transcript-writer.js"
import { buildTranscriptChain, clampExcerptChars, clampMaxResults, clampTotalChars, readTranscriptFile, searchTranscriptFile, type TranscriptExcerpt, type TranscriptHit } from "../transcripts/transcript-search.js"
import {
  conversationRows,
  conversationArgsError,
  InvalidConversationCursorError,
  parseTimeBound,
  readConversationPage,
  sourcesForLabel,
  sourcesForSession,
  type ConversationRole,
  type ConversationTurn,
} from "../transcripts/conversation-turns.js"
import { sessionRefSchema } from "../sessions/ref.js"
import type { SessionToolsContext } from "./context.js"
import { compactSessionCommandItem, resolveSessionDesc, sessionCommandItem, sessionRefQuery, type SessionCommandItem, type SessionRefInput } from "./helpers.js"

/** Registers this family's tools (moved verbatim out of the former single registrar; order is preserved by the caller). */
export function registerTranscriptsTools(ctx: SessionToolsContext): void {
  const { server, opts, registry, callerScope, callerSessionId, registerPaginatedListTool } = ctx
  // ── transcript_search / transcript_read ───────────────────────────
  // Conversation resumption: after a restart (or a continue-fresh
  // handoff) the history a session is carrying on lives in its
  // PREDECESSORS' transcripts. These two tools look back along the
  // lineage and return DATED EXCERPTS, never a whole transcript.
  const resolveTranscriptTarget = (
    input: SessionRefInput,
  ): { desc?: SessionDescriptor; error?: string } => {
    const desc = resolveSessionDesc(registry, input)
    if (desc) return { desc }
    // A ref that was given but does not resolve is an error, never a silent
    // fall back on the caller's own session (that would answer a question
    // about another session with the caller's history).
    const ref = sessionRefQuery(input)
    if (ref) return { error: `no session "${ref}" found` }
    const fallback = callerSessionId
      ? registry.get(callerSessionId)
      : undefined
    if (fallback) return { desc: fallback }
    return {
      error:
        "no session given and no calling session to fall back on. Pass " +
        "`sessionId` (or `idOrName` / `slug`) of the session to look back from.",
    }
  }

  const transcriptChainFor = (desc: SessionDescriptor) => {
    const baseDir = registry.transcriptBaseDir
    const byId = new Map<string, SessionDescriptor>()
    for (const row of registry.list({ includeArchived: true })) byId.set(row.id, row)
    const chain = buildTranscriptChain(desc.id, id => byId.get(id))
    const nodes = chain.map(node => {
      const row = byId.get(node.sessionId)
      const path = row?.eventsPath ?? sessionEventsPath(node.sessionId, baseDir)
      return { ...node, path }
    })
    return nodes
  }

  /**
   * `transcript_read` in conversation mode: turns of every session that
   * carried `label` (or of one session and its lineage), through the shared
   * reader. Same output caps as the excerpt mode; a scoped child only sees
   * sessions of its own subtree (a parent is out of scope).
   */
  const readConversation = async (input: {
    sessionId?: string
    idOrName?: string
    slug?: string
    id?: string
    label?: string
    fromTime?: string
    untilTime?: string
    roles?: ConversationRole[]
    cursor?: string
    query?: string
    since?: number
    maxRecords?: number
    excerptChars?: number
    totalChars?: number
  }) => {
    const fail = (error: string) => ({
      content: [{ type: "text" as const, text: JSON.stringify({ error }) }],
      isError: true as const,
    })
    const now = Date.now()
    const sinceMs = input.fromTime !== undefined ? parseTimeBound(input.fromTime, now) : undefined
    const untilMs = input.untilTime !== undefined ? parseTimeBound(input.untilTime, now) : undefined
    if (input.fromTime !== undefined && sinceMs === undefined) {
      return fail("`fromTime` must be an ISO date or an age such as 72h, 30m, 7d")
    }
    if (input.untilTime !== undefined && untilMs === undefined) {
      return fail("`untilTime` must be an ISO date or an age such as 72h, 30m, 7d")
    }
    const argsError = conversationArgsError({
      ...(input.label !== undefined ? { label: input.label } : {}),
      ...(sessionRefQuery(input) ? { sessionRef: sessionRefQuery(input)! } : {}),
      ...(sinceMs !== undefined ? { sinceMs } : {}),
      ...(untilMs !== undefined ? { untilMs } : {}),
      ...(input.query !== undefined ? { query: input.query } : {}),
      ...(input.since !== undefined ? { seqSince: input.since } : {}),
    })
    if (argsError) return fail(argsError)
    const rows = conversationRows(registry)
    let sources
    let sessionId: string | undefined
    if (input.label !== undefined) {
      sources = sourcesForLabel(rows, input.label, registry.transcriptBaseDir)
    } else {
      const target = resolveTranscriptTarget(input)
      if (!target.desc) return fail(target.error ?? "no session given, pass `label` or `sessionId`")
      sessionId = target.desc.id
      sources = sourcesForSession(rows, target.desc.id, registry.transcriptBaseDir)
    }
    // A scoped caller (one mounted on `/mcp/orchestrator`) only sees its own
    // subtree. What is left out is COUNTED, and when nothing is left the call
    // is an error, so "out of scope" never reads as "no conversation".
    let outOfScope = 0
    if (callerScope) {
      const subtree = collectSubtree(callerScope.ownerSessionId, registry.list({ includeArchived: true }))
      const visible = sources.filter(source => subtree.has(source.id))
      outOfScope = sources.length - visible.length
      if (visible.length === 0 && outOfScope > 0) {
        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify({
                error: "orchestrator_session_out_of_scope",
                message:
                  `transcript_read: ${outOfScope} matching session(s) are not in your subtree, ` +
                  "so none of their conversation can be read from this scope.",
                outOfScopeSessions: outOfScope,
              }),
            },
          ],
          isError: true as const,
        }
      }
      sources = visible
    }
    const maxRecords = clampMaxResults(input.maxRecords)
    const excerptChars = clampExcerptChars(input.excerptChars)
    const totalChars = clampTotalChars(input.totalChars)
    let page
    try {
      page = await readConversationPage({
        sources,
        ...(sinceMs !== undefined ? { sinceMs } : {}),
        ...(untilMs !== undefined ? { untilMs } : {}),
        ...(input.roles ? { roles: input.roles } : {}),
        ...(input.cursor !== undefined ? { cursor: input.cursor } : {}),
        limit: maxRecords,
      })
    } catch (err) {
      if (err instanceof InvalidConversationCursorError) return fail(err.message)
      throw err
    }
    // The output caps cut the page; the cursor then resumes right after the
    // last turn returned, never past one that was dropped.
    const turns: Array<Omit<ConversationTurn, "cursor"> & { textLength: number; truncated?: true }> = []
    let spent = 0
    let nextCursor = page.nextCursor
    let hasMore = page.hasMore
    let hasMoreCut = false
    let lastReturned: ConversationTurn | undefined
    for (const turn of page.turns) {
      const text = turn.text.length > excerptChars ? `${turn.text.slice(0, excerptChars)}…` : turn.text
      if (spent + text.length > totalChars && turns.length > 0) {
        nextCursor = lastReturned?.cursor ?? input.cursor
        hasMore = true
        hasMoreCut = true
        break
      }
      spent += text.length
      const { cursor: _cursor, ...rest } = turn
      turns.push({ ...rest, text, textLength: turn.text.length, ...(text !== turn.text ? { truncated: true as const } : {}) })
      lastReturned = turn
    }
    return {
      content: [
        {
          type: "text" as const,
          text: JSON.stringify({
            ...(input.label !== undefined ? { label: input.label } : { sessionId }),
            sessions: sources.map(source => source.id),
            ...(outOfScope > 0 ? { outOfScopeSessions: outOfScope } : {}),
            turns,
            ...(nextCursor !== undefined ? { nextCursor } : {}),
            hasMore,
            ...(page.waitingForOpenTurn && !hasMoreCut ? { waitingForOpenTurn: true } : {}),
          }),
        },
      ],
    }
  }

  server.tool(
    "transcript_search",
    "Search the transcripts of a session AND its predecessors (the restart / " +
      "continue-fresh lineage) for a query, and return DATED EXCERPTS (one " +
      "bounded snippet per hit, never a whole file. Use it to recover what " +
      "was said before a restart: the chain is walked from the session " +
      "through `resumedFrom` / `continuedFrom` / `succeeds` links, so a " +
      "resumed session can find its own earlier history.",
    {
      ...sessionRefSchema(z),
      query: z
        .string()
        .min(1)
        .describe("The text to look for (case-insensitive substring match)."),
      maxResults: z
        .number()
        .int()
        .min(1)
        .max(50)
        .optional()
        .describe("Maximum hits (default 10, max 50)."),
      excerptChars: z
        .number()
        .int()
        .min(80)
        .max(4000)
        .optional()
        .describe("Characters per excerpt (default 600, max 4000)."),
      totalChars: z
        .number()
        .int()
        .min(200)
        .max(100000)
        .optional()
        .describe("Total characters returned (default 20000, max 100000)."),
    },
    async input => {
      const target = resolveTranscriptTarget(input)
      if (!target.desc) {
        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify({
                error:
                  target.error ??
                  "no session given. Pass `sessionId` (or `idOrName` / `slug`).",
              }),
            },
          ],
          isError: true,
        }
      }
      const nodes = transcriptChainFor(target.desc)
      const maxResults = clampMaxResults(input.maxResults)
      const excerptChars = clampExcerptChars(input.excerptChars)
      const totalChars = clampTotalChars(input.totalChars)
      const hits: TranscriptHit[] = []
      let spent = 0
      let truncated = false
      for (const node of nodes) {
        if (hits.length >= maxResults || spent >= totalChars) {
          truncated = true
          break
        }
        const result = await searchTranscriptFile(node.path, node.sessionId, {
          query: input.query,
          maxResults: maxResults - hits.length,
          excerptChars,
          totalChars: totalChars - spent,
        })
        // The per-file reader floors its budget at 200 chars, so the total
        // cap is enforced here too: a hit past it ends the walk.
        let overBudget = false
        for (const hit of result.hits) {
          if (spent + hit.excerpt.length > totalChars) {
            overBudget = true
            break
          }
          spent += hit.excerpt.length
          hits.push(hit)
        }
        if (result.truncated || overBudget) truncated = true
        if (overBudget) break
      }
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify({
              sessionId: target.desc.id,
              query: input.query,
              chain: nodes.map(n => ({ sessionId: n.sessionId, ...(n.via ? { via: n.via } : {}), depth: n.depth })),
              hits,
              truncated,
            }),
          },
        ],
      }
    },
  )

  server.tool(
    "transcript_read",
    "Read DATED EXCERPTS from the transcripts of a session and its " +
      "predecessors (the restart / continue-fresh lineage). Bounded: a " +
      "record cap, a per-excerpt cap and a total character cap, never a " +
      "whole transcript. Optionally filtered by a query. With `label` (or " +
      "`fromTime` / `untilTime` / `roles` / `cursor`) it reads the " +
      "CONVERSATION instead: user prompts and final answers of every session " +
      "that carried the label over a period, any harness, resumable with " +
      "`cursor`. Only sessions in your own subtree when you are a scoped child.",
    {
      ...sessionRefSchema(z),
      query: z
        .string()
        .min(1)
        .optional()
        .describe("Only return excerpts whose text contains this (case-insensitive)."),
      since: z
        .number()
        .int()
        .min(0)
        .optional()
        .describe(
          "Only records with a sequence number above this cursor, in the " +
            "target session's own transcript (sequence numbers are per file; " +
            "predecessors are read from their start).",
        ),
      label: z
        .string()
        .min(1)
        .optional()
        .describe(
          "Read the CONVERSATION (user prompts and final answers, in order) of " +
            "every session that carried this exact label, live, ended or cold, " +
            "whatever the harness. Replaces the lineage walk. Combine with " +
            "`fromTime` / `untilTime`, `roles` and `cursor`.",
        ),
      fromTime: z
        .string()
        .min(1)
        .optional()
        .describe(
          "Only turns at or after this instant: an ISO date or an age such as " +
            "`72h`, `30m`, `7d`. (`since` is a sequence number and keeps that meaning.)",
        ),
      untilTime: z
        .string()
        .min(1)
        .optional()
        .describe("Only turns at or before this instant (ISO date or an age such as `2h`)."),
      roles: z
        .array(z.enum(["user", "assistant"]))
        .min(1)
        .optional()
        .describe("Conversation mode: keep only these roles (default both)."),
      cursor: z
        .string()
        .min(1)
        .optional()
        .describe(
          "Conversation mode: the `nextCursor` of a previous call, to read what " +
            "comes after it. Survives a new session taking over the label.",
        ),
      maxRecords: z
        .number()
        .int()
        .min(1)
        .max(50)
        .optional()
        .describe("Maximum excerpts or turns (default 10, max 50)."),
      excerptChars: z
        .number()
        .int()
        .min(80)
        .max(4000)
        .optional()
        .describe("Characters per excerpt (default 600, max 4000)."),
      totalChars: z
        .number()
        .int()
        .min(200)
        .max(100000)
        .optional()
        .describe("Total characters returned (default 20000, max 100000)."),
    },
    async input => {
      const conversationMode =
        input.label !== undefined ||
        input.fromTime !== undefined ||
        input.untilTime !== undefined ||
        input.roles !== undefined ||
        input.cursor !== undefined
      if (conversationMode) return readConversation(input)
      const target = resolveTranscriptTarget(input)
      if (!target.desc) {
        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify({
                error:
                  target.error ??
                  "no session given, pass `sessionId` (or `idOrName` / `slug`).",
              }),
            },
          ],
          isError: true,
        }
      }
      const nodes = transcriptChainFor(target.desc)
      const maxRecords = clampMaxResults(input.maxRecords)
      const excerptChars = clampExcerptChars(input.excerptChars)
      const totalChars = clampTotalChars(input.totalChars)
      const excerpts: TranscriptExcerpt[] = []
      let spent = 0
      let truncated = false
      for (const node of nodes) {
        if (excerpts.length >= maxRecords || spent >= totalChars) {
          truncated = true
          break
        }
        // `since` is a sequence cursor, and sequence numbers are per
        // transcript file: it only means something for the target session's
        // own transcript, never for a predecessor's.
        const since = node.sessionId === target.desc.id ? input.since : undefined
        const result = await readTranscriptFile(node.path, node.sessionId, {
          ...(input.query !== undefined ? { query: input.query } : {}),
          ...(since !== undefined ? { since } : {}),
          maxRecords: maxRecords - excerpts.length,
          excerptChars,
          totalChars: totalChars - spent,
        })
        let overBudget = false
        for (const excerpt of result.excerpts) {
          if (spent + excerpt.excerpt.length > totalChars) {
            overBudget = true
            break
          }
          spent += excerpt.excerpt.length
          excerpts.push(excerpt)
        }
        if (result.truncated || overBudget) truncated = true
        if (overBudget) break
      }
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify({
              sessionId: target.desc.id,
              chain: nodes.map(n => ({ sessionId: n.sessionId, ...(n.via ? { via: n.via } : {}), depth: n.depth })),
              excerpts,
              truncated,
            }),
          },
        ],
      }
    },
  )

  // ── session_capabilities ─────────────────────────────────────────
  server.tool(
    "session_capabilities",
    "Return everything one session can do and has attached, in a single " +
      "read: harness slash commands (`commands`/`commandsSupported`), " +
      "modes/posture (`availableModes`/`posture`/`canonicalPostures`), " +
      "model/effort, mounted MCP servers (name/transport/ref only — never " +
      "headers/env/credentials), resolved skills, and permission-hold state " +
      "(`permissionHold`/`pendingPermissions`), and the derived `interception` " +
      "(whether the daemon can block before execution or only observe, for the " +
      "harness's own tool calls and per declared native hook event; a declared " +
      "capability, nothing is installed), and, for a Claude Code session the " +
      "rules touch, `nativeLines` (the lines its harness was given at its last " +
      "start, who holds its questions, `onlyIfAsked`, `linesStale`). Same lookup as `session_list` " +
      "/ `session_restart` (by id or name); the REST twin is " +
      "`GET /sessions/:id/capabilities`.",
    {
      ...sessionRefSchema(z),
      id: z
        .string()
        .min(1)
        .optional()
        .describe("Alias for `sessionId`."),
    },
    async input => {
      if (!input.sessionId && !input.idOrName && !input.slug && !input.id) {
        return {
          content: [
            { type: "text", text: JSON.stringify({ error: "missing sessionId (or id)" }) },
          ],
          isError: true,
        }
      }
      const desc = resolveSessionDesc(registry, input)
      if (!desc) {
        return {
          content: [
            { type: "text", text: JSON.stringify({ error: `no session "${sessionRefQuery(input)}" found` }) },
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
                    `session_capabilities: session "${desc.id}" is not in your subtree.`,
                  sessionId: desc.id,
                }),
              },
            ],
            isError: true,
          }
        }
      }
      // `get()` (not `findByIdOrName`'s own stamping) is what freshens
      // `availableModes` from the live agent session — see `stampLiveModes`.
      const fresh = registry.get(desc.id) ?? desc
      const pendingPermissions = registry.listPendingPermissions({ sessionId: fresh.id }).length
      return {
        content: [
          { type: "text", text: JSON.stringify(await sessionCapabilitiesBody(fresh, pendingPermissions, opts.mcpObservations?.get(fresh.id))) },
        ],
      }
    },
  )

  // ── session_commands ───────────────────────────────────────────
  // The harness's slash-command list, PAGE BY PAGE. `agent_start`'s compact
  // answer carries only `availableCommandsCount` + a `commandsRef` pointing
  // here; the raw list (60+ entries on a skill-heavy harness) never travels
  // inside a spawn answer again.
  //
  // Rows are COMPACT by default (`name`/`description`/`hint`/`scope`, the
  // exact fields the VS Code transcript panel reads); `full: true` adds the
  // harness' own `input` / `_meta` blobs back. `keyOf` is the command NAME,
  // so the cursor stays stable across calls.
  const sessionCommandsSchema = z.object({
    ...sessionRefSchema(z),
    name: z
      .string()
      .min(1)
      .optional()
      .describe(
        "Keep only the commands whose name starts with this prefix (e.g. \"/sk\").",
      ),
    scope: z
      .string()
      .min(1)
      .optional()
      .describe(
        "Keep only the commands with this exact scope (the harness' own " +
          "scope label, \"user\", \"project\", …).",
      ),
  })
  registerPaginatedListTool<z.infer<typeof sessionCommandsSchema>, SessionCommandItem>({
    id: "session_commands",
    description:
      "List the slash-commands a session's harness advertises, page by page " +
      "(limit/cursor). Rows are COMPACT by default (name/description/hint/" +
      "scope); `full: true` adds the harness' own input/_meta blobs. Filter " +
      "with `name` (prefix) and `scope`. `agent_start` returns the count " +
      "(`availableCommandsCount`) and a `commandsRef` pointing here.",
    schema: sessionCommandsSchema,
    body: async input => {
      const desc = resolveSessionDesc(registry, input)
      if (!desc) {
        throw new Error(`no session "${sessionRefQuery(input)}" found`)
      }
      // Subtree scoping (WP4/WP5): same gate as session_capabilities /
      // session_queue_list, a scoped orchestrator only sees its own subtree.
      if (callerScope) {
        const subtree = collectSubtree(
          callerScope.ownerSessionId,
          registry.list({ includeArchived: true }),
        )
        if (!subtree.has(desc.id)) {
          throw new Error(`session "${desc.id}" is outside the caller's subtree`)
        }
      }
      // `get()` freshens the live read-surface stamps (availableCommands is
      // mirrored onto the descriptor by the ACP `available-commands` event).
      const fresh = registry.get(desc.id) ?? desc
      const prefix = input.name
      return (fresh.availableCommands ?? [])
        .filter(c => (prefix ? c.name.startsWith(prefix) : true))
        .filter(c => (input.scope ? c._meta?.scope === input.scope : true))
        .map(c => sessionCommandItem(c))
    },
    project: compactSessionCommandItem,
    keyOf: c => c.name,
    itemKey: "commands",
    defaultLimit: 50,
    includeTotal: true,
  })

}
