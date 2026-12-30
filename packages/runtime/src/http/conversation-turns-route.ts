import {
  CONVERSATION_DEFAULT_LIMIT,
  CONVERSATION_MAX_LIMIT,
  conversationRows,
  conversationArgsError,
  InvalidConversationCursorError,
  parseTimeBound,
  readConversationPage,
  sourcesForLabel,
  sourcesForSession,
  type ConversationRole,
} from "../transcripts/conversation-turns.js"
import type { SessionsRegistry } from "../sessions/types.js"

/**
 * `GET /transcripts/turns`: the conversation of a label (or of one session and
 * its restart lineage) as full, untruncated turns, paged.
 *
 * Query: `label` | `sessionId` (exactly one), `since` / `until` (ISO date or an
 * age such as `72h`), `roles` (`user`, `assistant` or `user,assistant`),
 * `cursor` (a previous `nextCursor`), `limit` (1 to 500, default 50). With
 * `label` and `since`, `sessions` may leave out ended sessions that are only on
 * disk and were not written since then.
 *
 * `hasMore` is true only when more CLOSED turns can be read now. A turn still
 * running is returned last (`open: true`) on the page that ends the read, if
 * there is room, and the page says `waitingForOpenTurn: true`; `nextCursor` is
 * before it, so a later call returns it finished. A cursor belongs to the
 * `roles` it was obtained with.
 *
 * Read-only, same gate as `GET /sessions/:id/export` (the daemon's global
 * auth gate; no per-route owner scope: REST has no caller scope).
 */
export async function handleConversationTurns(
  registry: Pick<SessionsRegistry, "list" | "get" | "transcriptBaseDir">,
  params: URLSearchParams,
  now: number = Date.now(),
): Promise<{ status: number; body: unknown }> {
  const bad = (message: string) => ({ status: 400, body: { error: "invalid_parameter", message } })
  const label = params.get("label") || undefined
  const sessionId = params.get("sessionId") || undefined
  if (label === undefined && sessionId === undefined) return bad("give exactly one of `label` or `sessionId`")

  const bound = (name: string): number | undefined | "invalid" => {
    const raw = params.get(name)
    if (raw === null || raw === "") return undefined
    return parseTimeBound(raw, now) ?? "invalid"
  }
  const sinceMs = bound("since")
  const untilMs = bound("until")
  if (sinceMs === "invalid") return bad("`since` must be an ISO date or an age such as 72h, 30m, 7d")
  if (untilMs === "invalid") return bad("`until` must be an ISO date or an age such as 72h, 30m, 7d")
  const argsError = conversationArgsError({
    ...(label !== undefined ? { label } : {}),
    ...(sessionId !== undefined ? { sessionRef: sessionId } : {}),
    ...(sinceMs !== undefined ? { sinceMs } : {}),
    ...(untilMs !== undefined ? { untilMs } : {}),
    ...(params.get("query") !== null ? { query: params.get("query")! } : {}),
  })
  if (argsError) return bad(argsError)

  let roles: ConversationRole[] | undefined
  const rolesRaw = params.get("roles")
  if (rolesRaw) {
    roles = []
    for (const r of rolesRaw.split(",")) {
      if (r !== "user" && r !== "assistant") return bad("`roles` takes `user`, `assistant` or both, comma separated")
      if (!roles.includes(r)) roles.push(r)
    }
  }

  let limit = CONVERSATION_DEFAULT_LIMIT
  const limitRaw = params.get("limit")
  if (limitRaw !== null && limitRaw !== "") {
    if (!/^\d+$/.test(limitRaw) || Number(limitRaw) < 1 || Number(limitRaw) > CONVERSATION_MAX_LIMIT) {
      return bad(`\`limit\` must be an integer from 1 to ${CONVERSATION_MAX_LIMIT}`)
    }
    limit = Number(limitRaw)
  }

  const rows = await conversationRows(
    registry,
    label !== undefined ? { label, ...(sinceMs !== undefined ? { sinceMs } : {}) } : { sessionId: sessionId! },
  )
  const baseDir = registry.transcriptBaseDir
  if (sessionId !== undefined && !rows.some(r => r.id === sessionId)) {
    return { status: 404, body: { error: "session_not_found", message: `session "${sessionId}" not found`, sessionId } }
  }
  const sources = label !== undefined ? sourcesForLabel(rows, label, baseDir) : sourcesForSession(rows, sessionId!, baseDir)
  try {
    const page = await readConversationPage({
      sources,
      ...(sinceMs !== undefined ? { sinceMs } : {}),
      ...(untilMs !== undefined ? { untilMs } : {}),
      ...(roles ? { roles } : {}),
      ...(params.get("cursor") ? { cursor: params.get("cursor")! } : {}),
      limit,
    })
    return {
      status: 200,
      body: {
        ...(label !== undefined ? { label } : { sessionId }),
        sessions: sources.map(s => s.id),
        turns: page.turns,
        hasMore: page.hasMore,
        ...(page.waitingForOpenTurn ? { waitingForOpenTurn: true } : {}),
        ...(page.nextCursor !== undefined ? { nextCursor: page.nextCursor } : {}),
      },
    }
  } catch (err) {
    if (err instanceof InvalidConversationCursorError) return bad(err.message)
    throw err
  }
}
