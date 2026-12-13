import { type IncomingMessage, type ServerResponse } from "node:http"
import { join } from "node:path"
import { HOST_SCOPE_HEADER } from "./shared.js"

/**
 * `/device-prompt/:sessionId` (BOOTSTRAP P4 item 1) — the RECEIVING side of
 * `device_prompt` / `agentproto devices prompt`: a paired HOST-scoped
 * controller prompting a session that lives on THIS daemon. Self-proxies the
 * request onto this daemon's own `POST /sessions/:id/prompt` — the exact
 * route a local `agentproto sessions prompt` drives — so the queueing rules
 * (FIFO behind an in-flight turn, `interrupt`/`force`) are identical by
 * construction, never re-implemented.
 *
 * Gated by BOTH `HOST_SCOPE_HEADER` AND the `deviceSpawnAllow` opt-in — the
 * same two-gate shape as `/device-spawn/*`, for the same reason: a forwarded
 * `http_request` lands as loopback traffic, so without these gates ANY
 * pairing (an ordinary remote-control one included) could write to this
 * daemon's sessions through its own forward path. Prompting is a write, and
 * it uses the same opt-in switch as spawning because it is the same class of
 * "drive agent sessions on this daemon from afar" capability —
 * `agentproto devices allow-spawn on|off` governs both.
 */
export async function handleDevicePrompt(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  port: number,
  spawnAllowed: boolean,
): Promise<boolean> {
  const json = (status: number, body: unknown): void => {
    res.writeHead(status, { "content-type": "application/json" })
    res.end(JSON.stringify(body))
  }

  const promptMatch = path.match(/^\/device-prompt\/([^/?]+)(\?.*)?$/)
  if (!promptMatch) return false
  const sessionId = decodeURIComponent(promptMatch[1] ?? "")
  if (!sessionId) return false

  if (req.headers[HOST_SCOPE_HEADER] !== "1") {
    json(403, {
      error: "host_scope_required",
      message:
        "device-prompt is reachable only over a host-scoped pairing (the far end must have " +
        "registered this daemon via `agentproto pair offer --host` + `agentproto devices add`)",
    })
    return true
  }
  if (!spawnAllowed) {
    json(403, {
      error: "spawn_disabled",
      message: "this host has not opted in — run `agentproto devices allow-spawn on` on it",
    })
    return true
  }
  if (req.method !== "POST") {
    json(405, { error: "method_not_allowed", message: "POST /device-prompt/:sessionId" })
    return true
  }

  const chunks: Buffer[] = []
  for await (const chunk of req) chunks.push(chunk as Buffer)
  const body = Buffer.concat(chunks)

  const headers: Record<string, string> = {}
  for (const [k, v] of Object.entries(req.headers)) {
    if (v === undefined) continue
    const lower = k.toLowerCase()
    if (lower === "connection" || lower === "keep-alive" || lower === "transfer-encoding") continue
    if (lower === "upgrade" || lower === "host" || lower === "content-length") continue
    if (lower === HOST_SCOPE_HEADER) continue
    headers[k] = Array.isArray(v) ? v.join(", ") : v
  }
  // The forwarded query rides along (`?wait=false` from the controller's
  // fire-and-forget arm) — the inner route's own wait semantics apply. Read
  // it off `req.url`: the dispatcher hands handlers a query-stripped `path`.
  const rawUrl = req.url ?? ""
  const query = rawUrl.includes("?") ? rawUrl.slice(rawUrl.indexOf("?")) : ""
  let upstreamRes: globalThis.Response
  try {
    upstreamRes = await fetch(
      `http://127.0.0.1:${port}/sessions/${encodeURIComponent(sessionId)}/prompt${query}`,
      {
        method: "POST",
        headers,
        ...(body.length > 0 ? { body } : {}),
        // Cast rationale — see `handleDeviceSpawn`'s identical cast above.
      } as Parameters<typeof fetch>[1],
    )
  } catch (err) {
    json(502, {
      error: "self_proxy_unreachable",
      message: err instanceof Error ? err.message : String(err),
    })
    return true
  }

  const resHeaders: Record<string, string> = {}
  upstreamRes.headers.forEach((v, k) => {
    if (k === "content-length" || k === "connection") return
    resHeaders[k] = v
  })
  res.writeHead(upstreamRes.status, resHeaders)
  if (!upstreamRes.body) {
    res.end()
    return true
  }
  // A prompt reply is always a small buffered JSON body — read it whole.
  const resBuf = Buffer.from(await upstreamRes.arrayBuffer())
  res.end(resBuf)
  return true
}
