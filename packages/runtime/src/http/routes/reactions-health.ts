import { type IncomingMessage, type ServerResponse } from "node:http"
import type { RuntimeHttpServerOptions } from "../../http-server-options.js"

/**
 * GET /reactions → the reaction runner health read model, plus `wiring` when
 * the wiring accessor is present. Returns `true` when it handled the request
 * so the dispatcher skips the 404 path.
 */
export async function handleReactionsHealth(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  reactions: NonNullable<RuntimeHttpServerOptions["reactions"]>,
): Promise<boolean> {
  if (path !== "/reactions" || req.method !== "GET") return false
  const health = reactions.health()
  const wiring = reactions.wiring?.()
  res.writeHead(200, { "content-type": "application/json" })
  res.end(JSON.stringify(wiring === undefined ? health : { ...health, wiring }))
  return true
}
