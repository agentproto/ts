import { type IncomingMessage, type ServerResponse } from "node:http"
import { buildCapabilitiesCatalog } from "../../catalog/builder.js"
import type { CatalogDeps } from "../../catalog/types.js"

/**
 * `GET /capabilities/catalog` — read-only HTTP twin of the MCP
 * `capabilities_catalog` tool, sharing the single `catalog/builder.ts` scan.
 * `?full=true` includes absolute paths (off by default). Never writes,
 * connects to a pending MCP or starts anything; a failing source becomes an
 * `error` on its block only.
 */
export async function handleCapabilitiesCatalog(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  deps: CatalogDeps,
): Promise<boolean> {
  if (path !== "/capabilities/catalog" || req.method !== "GET") return false
  const json = (status: number, body: unknown): true => {
    res.writeHead(status, { "content-type": "application/json" })
    res.end(JSON.stringify(body))
    return true
  }
  const fullRaw = new URL(req.url ?? "/", "http://localhost").searchParams.get("full")
  if (fullRaw !== null && fullRaw !== "true" && fullRaw !== "false") {
    return json(400, { error: "invalid_query", message: 'full must be "true" or "false"' })
  }
  const catalog = await buildCapabilitiesCatalog({
    ...deps,
    ...(fullRaw !== null ? { full: fullRaw === "true" } : {}),
  })
  return json(200, catalog)
}
