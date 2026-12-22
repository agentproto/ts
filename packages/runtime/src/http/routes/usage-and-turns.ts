import type { IncomingMessage, ServerResponse } from "node:http"
import { parseWindow, rollupUsage } from "../../accounts/usage-rollup.js"
import {
  collectSessionSnapshots,
  enrichRollupWithAccountCredits,
  enrichRollupWithProviderQuota,
} from "../../accounts/usage-rollup-service.js"
import type { SessionsRegistry } from "../../sessions/types.js"
import { handleConversationTurns } from "../conversation-turns-route.js"

/**
 * Two read-only GET routes of the sessions gateway, kept out of
 * `http-server.ts` (frozen size). Returns `true` when it handled the request.
 *
 *   GET /usage/rollup?window=<w>&profileRef=<ref>&probe=<bool>
 *     Local-derived, provider-agnostic spend estimate over a rolling window,
 *     aggregated from the durable per-session usage_snapshot records. Full
 *     daemon view (REST has no callerScope / subtree scoping). Same collector
 *     and reducer as the `usage_rollup` MCP tool. `probe=true` opts into a live
 *     provider refresh of `byProfile[].remaining`.
 *
 *   GET /transcripts/turns?label=|sessionId=&since=&until=&roles=&cursor=&limit=
 *     The conversation of every session that carried a label, as full turns,
 *     paged (see conversation-turns-route.ts). Same gate as `/export`.
 */
export async function handleUsageAndTurns(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  registry: SessionsRegistry,
): Promise<boolean> {
  if (req.method !== "GET" || (path !== "/usage/rollup" && path !== "/transcripts/turns")) return false
  const json = (status: number, body: unknown): void => {
    res.writeHead(status, { "content-type": "application/json" })
    res.end(JSON.stringify(body))
  }
  const reqUrl = req.url ?? ""
  const params = new URLSearchParams(reqUrl.includes("?") ? reqUrl.slice(reqUrl.indexOf("?") + 1) : "")

  if (path === "/transcripts/turns") {
    const out = await handleConversationTurns(registry, params)
    json(out.status, out.body)
    return true
  }

  const window = params.get("window") ?? ""
  const profileRef = params.get("profileRef") ?? undefined
  const probe = params.get("probe") === "true"
  const parsed = parseWindow(window)
  if ("error" in parsed) {
    json(400, { error: "invalid_window", message: parsed.error })
    return true
  }
  const sessions = await collectSessionSnapshots(
    registry,
    { ...(profileRef ? { profileRef } : {}), sinceMs: Date.now() - parsed.ms },
  )
  const baseRollup = rollupUsage(sessions, { window, nowMs: Date.now() })
  // Best-effort per-provider "remaining quota" enrichment — never fatal:
  // any failure returns the un-enriched rollup unchanged.
  const rollup = await enrichRollupWithProviderQuota(baseRollup, window, { probe })
  // Best-effort per-provider "account credits" (prepaid balance) enrichment —
  // also never fatal: any failure returns the rollup unchanged.
  json(200, await enrichRollupWithAccountCredits(rollup))
  return true
}
