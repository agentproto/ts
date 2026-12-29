import { type IncomingMessage, type ServerResponse } from "node:http"
import { followView, removeSessionFollow, upsertSessionFollow, type SessionFollowDeps } from "../../orchestration/session-follow-tools.js"
import { readJsonBody } from "../http-request-body.js"

/**
 * /follows routes — session-follow (wake a session on OTHER sessions'
 * turn-end / awaiting-input / exit / PR events). The daemon-HTTP twin of
 * `session_follow` / `session_unfollow` / `session_follows`, sharing their
 * validation. Returns `true` when it handled the request.
 *
 *   POST   /follows            → 201 follow (created) | 200 follow (upserted by `key`)
 *   GET    /follows[?follower=] → { follows: SessionFollow[] }
 *   DELETE /follows/:idOrKey[?follower=] → { ok: true, id } (a key is per follower)
 *
 * Errors: 400 `invalid_input` | `invalid_selector` | `no_follower` | `unknown_sessions` (lists unknown selector session IDs),
 * 404 `session_not_found` (unknown follower on POST), 404 `follow_not_found`.
 */
export async function handleFollows(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  deps: Pick<SessionFollowDeps, "store" | "hasSession">,
): Promise<boolean> {
  const json = (status: number, body: unknown): void => {
    res.writeHead(status, { "content-type": "application/json" })
    res.end(JSON.stringify(body))
  }

  if (path === "/follows" && req.method === "GET") {
    const follower = new URL(req.url ?? "/", "http://localhost").searchParams.get("follower") ?? undefined
    json(200, { follows: deps.store.list(follower ? { follower } : undefined).map(followView) })
    return true
  }

  if (path === "/follows" && req.method === "POST") {
    const body = await readJsonBody(req)
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      json(400, { error: "invalid_body" })
      return true
    }
    // No `parentOf` here (REST has no ambient caller identity), so the own-child
    // `turn-end` safety net of the MCP `session_follow` path does not apply.
    const result = upsertSessionFollow({ ...deps, permanentAllowed: true }, body) // REST callers are the operator
    if (!result.ok) {
      json(result.status, { error: result.error, message: result.message })
      return true
    }
    json(result.created ? 201 : 200, followView(result.follow))
    return true
  }

  const match = path.match(/^\/follows\/([^/]+)$/)
  if (!match) return false
  const idOrKey = decodeURIComponent(match[1] ?? "")

  if (req.method === "DELETE") {
    const keyFollower = new URL(req.url ?? "/", "http://localhost").searchParams.get("follower") ?? undefined
    const removed = removeSessionFollow(deps, idOrKey, keyFollower)
    if (!removed) {
      json(404, { error: "follow_not_found", id: idOrKey })
      return true
    }
    json(200, { ok: true, id: removed.id })
    return true
  }

  return false
}
