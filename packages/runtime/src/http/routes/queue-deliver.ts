/**
 * Deliver-now over HTTP, one item (`POST /sessions/:id/queue/:queueId/deliver`)
 * or several as one turn (`POST /sessions/:id/queue/deliver` with `{ ids }`).
 */

import type { IncomingMessage } from "node:http"
import type { SessionsRegistry } from "../../sessions/types.js"
import { readJsonBody } from "../http-request-body.js"

const DELIVER_ONE = /^\/sessions\/([^/]+)\/queue\/([^/]+)\/deliver$/
const DELIVER_MANY = /^\/sessions\/([^/]+)\/queue\/deliver$/

/** True when the request was a deliver-now route, answered through `json`. */
export async function handleQueueDeliver(
  req: IncomingMessage,
  path: string,
  registry: Pick<SessionsRegistry, "deliverQueuedPrompt" | "deliverQueuedBatch">,
  json: (status: number, body: unknown) => void,
): Promise<boolean> {
  const one = req.method === "POST" ? path.match(DELIVER_ONE) : null
  const many = req.method === "POST" ? path.match(DELIVER_MANY) : null
  const match = one ?? many
  if (!match) return false
  const id = match[1]!
  const queueId = match[2]
  try {
    if (queueId === undefined) {
      const ids = ((await readJsonBody(req)) as { ids?: unknown } | null)?.ids
      if (!Array.isArray(ids) || !ids.length || !ids.every(q => typeof q === "string" && q)) {
        json(400, { error: "ids_required" })
        return true
      }
      const result = await registry.deliverQueuedBatch(id, ids as string[])
      if (!result) json(404, { error: "no_such_session", id })
      else json(200, { ok: true, id, ...result })
      return true
    }
    const result = await registry.deliverQueuedPrompt(id, queueId)
    if (!result.delivered) json(404, { error: "queued_item_not_found", id, queueId })
    else json(200, { ok: true, id, queueId, interrupted: result.interrupted })
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    json(msg.includes("no session") ? 404 : 409, { error: "deliver_queued_failed", message: msg })
  }
  return true
}
