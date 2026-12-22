import { type IncomingMessage, type ServerResponse } from "node:http"
import { Readable } from "node:stream"
import type { ReadableStream as NodeWebReadableStream } from "node:stream/web"
import { join } from "node:path"
import type { PairingRegistry } from "../../devices/pairing-registry.js"
import type { HostRegistry, ForwardHttpResponse } from "../../host-registry.js"
import type { JoinTokenRegistry } from "../../join-token-registry.js"
import { createDeviceRegistry, promptDeviceSession, type DevicePromptSessionsLike } from "../../devices/registry.js"
import { getDeviceAccessStore } from "../../devices/access.js"
import { readJsonBody } from "../http-request-body.js"
import { sendJsonWithEtag } from "../json-etag.js"

/**
 * /devices routes — a device view over the pairing registry, plus (PR-C)
 * registered hosts:
 *   GET    /devices               → { devices: [...] } (role/kind/online on
 *                                    top of each pairing/host record)
 *   PATCH  /devices/:fingerprint   → { name } rename
 *   DELETE /devices/:fingerprint   → revoke by fingerprint (or name)
 *   POST   /devices/add            → { offerUrl, name? } register a host from
 *                                    a `--host`-scoped offer URL → { ok,
 *                                    fingerprint, name, rendezvousUrl } or
 *                                    400 `{error,message}` (mirrors POST
 *                                    /pairings/offer's error shape). 404s
 *                                    with a "no host registry wired" message
 *                                    when `hosts` wasn't passed.
 *   POST   /devices/:id/exec       → { method?, path, headers?, bodyBase64? }
 *                                    forward one HTTP request to a
 *                                    registered host over its E2E channel →
 *                                    { status, headers, bodyBase64 } (the
 *                                    body is arbitrary bytes, so it's
 *                                    base64-encoded on the wire both ways).
 *                                    404s the same way as /devices/add when
 *                                    no host registry is wired.
 *   POST   /devices/:id/exec-stream/<subpath>  (DEVICES-PLAN item 2) — raw
 *                                    streaming counterpart of /exec: no JSON
 *                                    envelope, the request body is forwarded
 *                                    verbatim as `/<subpath>` and the
 *                                    response is RELAYED chunk-by-chunk
 *                                    (never buffered) — required for the
 *                                    device-inference chat/completions SSE
 *                                    stream. The real forwarded method rides
 *                                    in `x-agentproto-forward-method`
 *                                    (`GET`|`POST`) since the outer verb is
 *                                    always POST, so this always passes the
 *                                    bearer gate below regardless of which
 *                                    method it's asking the host for. Same
 *                                    404 as /exec when no host registry is
 *                                    wired.
 *
 * A separate route family, `/device-spawn/*` (DEVICES-PLAN PR-D,
 * `handleDeviceSpawn` below), is the RECEIVING side of the above: it lives
 * on the device being spawned ONTO (not the controller driving it), self-
 * proxies this daemon's own `/mcp` + `/sessions/:id/events/stream` for a
 * paired HOST-scoped controller, and is gated by `features.deviceSpawnAllow`
 * (`agentproto devices allow-spawn on|off`) rather than anything in this
 * function.
 *
 * Mirrors the MCP `device_list` / `device_rename` / `device_revoke` /
 * `device_add` tools.
 */
export async function handleDevices(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  registry: PairingRegistry,
  hostRegistry?: HostRegistry,
  joinTokens?: JoinTokenRegistry,
  // BOOTSTRAP P7a — the session registry, so `POST /devices/:id/sessions/
  // :sessionId/prompt` can resolve a controller id to its mapped host id.
  devicePromptSessions?: DevicePromptSessionsLike,
): Promise<boolean> {
  const json = (status: number, body: unknown): void => {
    res.writeHead(status, { "content-type": "application/json" })
    res.end(JSON.stringify(body))
  }
  const devices = createDeviceRegistry(registry, hostRegistry, getDeviceAccessStore())

  if (path === "/devices" && req.method === "GET") {
    const qs = new URLSearchParams((req.url ?? "").split("?")[1] ?? "")
    const includeEnded = ["1", "true"].includes(qs.get("includeEnded") ?? "")
    await sendJsonWithEtag(req, res, { devices: await devices.list({ includeEnded }) })
    return true
  }

  if (path === "/devices/add" && req.method === "POST") {
    if (!hostRegistry) {
      json(404, { error: "no_host_registry", message: "this daemon has no host registry wired" })
      return true
    }
    const body = await readJsonBody(req)
    const b = body && typeof body === "object" ? (body as Record<string, unknown>) : {}
    const offerUrl = typeof b.offerUrl === "string" ? b.offerUrl : ""
    const name = typeof b.name === "string" && b.name.trim() ? b.name.trim() : undefined
    if (!offerUrl) {
      json(400, { error: "bad_request", message: 'body must include a non-empty "offerUrl"' })
      return true
    }
    try {
      const result = await hostRegistry.add(offerUrl, name)
      json(200, { ok: true, ...result })
    } catch (err) {
      json(400, { error: "add_failed", message: err instanceof Error ? err.message : String(err) })
    }
    return true
  }

  const execMatch = path.match(/^\/devices\/([^/]+)\/exec$/)
  if (execMatch && req.method === "POST") {
    if (!hostRegistry) {
      json(404, { error: "no_host_registry", message: "this daemon has no host registry wired" })
      return true
    }
    const target = decodeURIComponent(execMatch[1] ?? "")
    const body = await readJsonBody(req)
    const b = body && typeof body === "object" ? (body as Record<string, unknown>) : {}
    const reqPath = typeof b.path === "string" ? b.path : ""
    if (!reqPath) {
      json(400, { error: "bad_request", message: 'body must include a non-empty "path"' })
      return true
    }
    const method = typeof b.method === "string" && b.method ? b.method : "GET"
    const headers =
      b.headers && typeof b.headers === "object" ? (b.headers as Record<string, string>) : undefined
    const bodyBase64 = typeof b.bodyBase64 === "string" ? b.bodyBase64 : undefined
    try {
      const res2 = await hostRegistry.forwardHttp(target, {
        method,
        path: reqPath,
        ...(headers ? { headers } : {}),
        ...(bodyBase64 ? { body: new Uint8Array(Buffer.from(bodyBase64, "base64")) } : {}),
      })
      json(200, {
        status: res2.status,
        headers: res2.headers,
        bodyBase64: Buffer.from(res2.body).toString("base64"),
      })
    } catch (err) {
      json(502, { error: "exec_failed", message: err instanceof Error ? err.message : String(err) })
    }
    return true
  }

  // POST /devices/:id/exec-stream/<subpath> — streaming counterpart of
  // /exec (DEVICES-PLAN item 2), for a target whose RESPONSE must be relayed
  // as it arrives (the device-inference chat/completions SSE, most notably)
  // instead of buffered-then-base64'd. The outer HTTP verb is ALWAYS POST —
  // same reasoning as /exec's own JSON-wrapped `method` field: this must
  // ALWAYS pass the bearer gate below, whatever the underlying forwarded
  // request's method is, rather than a caller dodging it by asking for an
  // (outer) GET. The REAL method rides in `x-agentproto-forward-method`;
  // the raw request body (unwrapped — no JSON envelope, no base64) is piped
  // straight through to the host. `<subpath>` becomes the forwarded
  // `/<subpath>` — this is what `llm-endpoint`'s device-endpoint routing
  // (`<id>@<device>` in the model string) targets, landing on the OTHER
  // daemon's own `/device-inference/*` (see http-server.ts's
  // `handleDeviceInference`).
  const execStreamMatch = path.match(/^\/devices\/([^/]+)\/exec-stream\/(.+)$/)
  if (execStreamMatch && req.method === "POST") {
    if (!hostRegistry) {
      json(404, { error: "no_host_registry", message: "this daemon has no host registry wired" })
      return true
    }
    const target = decodeURIComponent(execStreamMatch[1] ?? "")
    const subPath = execStreamMatch[2] ?? ""
    const forwardMethodRaw = (req.headers["x-agentproto-forward-method"] ?? "").toString().toUpperCase()
    if (forwardMethodRaw !== "GET" && forwardMethodRaw !== "POST") {
      json(400, {
        error: "bad_request",
        message: 'request must include header "x-agentproto-forward-method: GET" or "POST"',
      })
      return true
    }

    const HOP_BY_HOP = new Set([
      "connection",
      "keep-alive",
      "transfer-encoding",
      "upgrade",
      "host",
      "content-length",
      "authorization",
      "x-agentproto-forward-method",
    ])
    const headers: Record<string, string> = {}
    for (const [k, v] of Object.entries(req.headers)) {
      if (v === undefined || HOP_BY_HOP.has(k.toLowerCase())) continue
      headers[k] = Array.isArray(v) ? v.join(", ") : v
    }

    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk as Buffer)
    const bodyBuf = Buffer.concat(chunks)

    let streamRes: { status: number; headers: Record<string, string>; body: ReadableStream<Uint8Array> }
    try {
      streamRes = await hostRegistry.forwardHttpStream(target, {
        method: forwardMethodRaw,
        path: `/${subPath}`,
        headers,
        ...(bodyBuf.length > 0 ? { body: new Uint8Array(bodyBuf) } : {}),
      })
    } catch (err) {
      json(502, {
        error: "exec_stream_failed",
        message: err instanceof Error ? err.message : String(err),
      })
      return true
    }
    res.writeHead(streamRes.status, streamRes.headers)
    Readable.fromWeb(streamRes.body as unknown as NodeWebReadableStream<Uint8Array>).pipe(res)
    return true
  }

  // Join tokens (SANDBOX-VISIBILITY-JOIN): mint/list/revoke a long-lived,
  // reusable credential a box daemon's AGENTPROTO_JOIN reads to auto-register
  // as a host — see join-token-registry.ts. 404s the same way as
  // /devices/add when no join-token registry is wired.
  if (path === "/devices/join-tokens" && req.method === "POST") {
    if (!joinTokens) {
      json(404, { error: "no_join_token_registry", message: "this daemon has no join-token registry wired" })
      return true
    }
    const body = await readJsonBody(req)
    const b = body && typeof body === "object" ? (body as Record<string, unknown>) : {}
    const name = typeof b.name === "string" ? b.name.trim() : ""
    if (!name) {
      json(400, { error: "bad_request", message: 'body must include a non-empty "name"' })
      return true
    }
    const ttlMs = typeof b.ttlMs === "number" ? b.ttlMs : undefined
    const maxUses = typeof b.maxUses === "number" ? b.maxUses : undefined
    const rendezvousUrl = typeof b.rendezvousUrl === "string" ? b.rendezvousUrl : undefined
    try {
      const created = await joinTokens.create({
        name,
        ...(ttlMs !== undefined ? { ttlMs } : {}),
        ...(maxUses !== undefined ? { maxUses } : {}),
        ...(rendezvousUrl ? { rendezvousUrl } : {}),
      })
      json(200, created)
    } catch (err) {
      json(400, { error: "create_failed", message: err instanceof Error ? err.message : String(err) })
    }
    return true
  }

  if (path === "/devices/join-tokens" && req.method === "GET") {
    if (!joinTokens) {
      json(404, { error: "no_join_token_registry", message: "this daemon has no join-token registry wired" })
      return true
    }
    json(200, { tokens: await joinTokens.list() })
    return true
  }

  const joinTokenIdMatch = path.match(/^\/devices\/join-tokens\/([^/]+)$/)
  if (joinTokenIdMatch && req.method === "DELETE") {
    if (!joinTokens) {
      json(404, { error: "no_join_token_registry", message: "this daemon has no join-token registry wired" })
      return true
    }
    const target = decodeURIComponent(joinTokenIdMatch[1] ?? "")
    const revoked = await joinTokens.revoke(target)
    if (!revoked) {
      json(404, { error: "not_found", message: `no join token matched "${target}"` })
      return true
    }
    json(200, { ok: true, revoked: target })
    return true
  }

  // Device sessions (SANDBOX-VISIBILITY-JOIN): a read-only forward of a
  // registered host's own /sessions[/:id/output], over the same
  // forwardHttp() `/devices/:id/exec` already uses. The HTTP twin of the
  // `device_sessions` MCP tool.
  // A `stale`/`capturedAt` forward (SANDBOX-VISIBILITY-JOIN #3 — the host
  // went offline, this is the last-known-good `/sessions*` snapshot, see
  // device-registry.ts's `forwardHttp`) merges those two fields into the
  // JSON body — same shape the `device_sessions` MCP tool already returns —
  // rather than a header, so a plain JSON consumer (the VS Code Devices
  // view included) sees it without inspecting response headers.
  function writeDeviceSessionsResponse(res2: ForwardHttpResponse): void {
    if (!res2.stale) {
      res.writeHead(res2.status, { "content-type": "application/json" })
      res.end(Buffer.from(res2.body))
      return
    }
    let merged: unknown
    try {
      const parsed: unknown = JSON.parse(Buffer.from(res2.body).toString("utf8"))
      merged =
        parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
          ? { ...(parsed as Record<string, unknown>), stale: true, capturedAt: res2.capturedAt }
          : { stale: true, capturedAt: res2.capturedAt, value: parsed }
    } catch {
      merged = { stale: true, capturedAt: res2.capturedAt }
    }
    res.writeHead(res2.status, { "content-type": "application/json" })
    res.end(JSON.stringify(merged))
  }

  const deviceSessionsMatch = path.match(/^\/devices\/([^/]+)\/sessions$/)
  if (deviceSessionsMatch && req.method === "GET") {
    const target = decodeURIComponent(deviceSessionsMatch[1] ?? "")
    try {
      const res2 = await devices.forwardHttp(target, { method: "GET", path: "/sessions" })
      writeDeviceSessionsResponse(res2)
    } catch (err) {
      json(502, { error: "forward_failed", message: err instanceof Error ? err.message : String(err) })
    }
    return true
  }

  const deviceSessionOutputMatch = path.match(/^\/devices\/([^/]+)\/sessions\/([^/]+)\/output$/)
  if (deviceSessionOutputMatch && req.method === "GET") {
    const target = decodeURIComponent(deviceSessionOutputMatch[1] ?? "")
    const sessionId = decodeURIComponent(deviceSessionOutputMatch[2] ?? "")
    const reqUrl = req.url ?? ""
    const qs = reqUrl.includes("?") ? reqUrl.slice(reqUrl.indexOf("?")) : ""
    try {
      const res2 = await devices.forwardHttp(target, { method: "GET", path: `/sessions/${sessionId}/output${qs}` })
      writeDeviceSessionsResponse(res2)
    } catch (err) {
      json(502, { error: "forward_failed", message: err instanceof Error ? err.message : String(err) })
    }
    return true
  }

  // Device session prompt (BOOTSTRAP P4 item 1) — the write counterpart of
  // the two read routes above: POST a turn to a registered host's session,
  // over the same E2E forward. `?wait=true` blocks until the prompted turn
  // drains (see promptHostSession); default fire-and-forget. The host-side
  // gates (host-scoped pairing + deviceSpawnAllow) live on the HOST's
  // /device-prompt route — this controller route only needs a registered
  // host to forward to.
  const deviceSessionPromptMatch = path.match(/^\/devices\/([^/]+)\/sessions\/([^/]+)\/prompt$/)
  if (deviceSessionPromptMatch && req.method === "POST") {
    if (!hostRegistry) {
      json(404, { error: "no_host_registry", message: "this daemon has no host registry wired" })
      return true
    }
    const target = decodeURIComponent(deviceSessionPromptMatch[1] ?? "")
    const sessionId = decodeURIComponent(deviceSessionPromptMatch[2] ?? "")
    const body = (await readJsonBody(req)) as Record<string, unknown> | null
    const b = body && typeof body === "object" ? body : {}
    const reqUrl = req.url ?? ""
    const qs = new URLSearchParams(reqUrl.includes("?") ? reqUrl.slice(reqUrl.indexOf("?") + 1) : "")
    try {
      const result = await promptDeviceSession(hostRegistry, devicePromptSessions, target, sessionId, {
        prompt: b["prompt"],
        interrupt: b["interrupt"] === true,
        force: b["force"] === true,
        wait: ["1", "true"].includes(qs.get("wait") ?? ""),
        ...(qs.get("waitPollMs") ? { pollMs: Number(qs.get("waitPollMs")) } : {}),
        ...(qs.get("maxWaitMs") ? { maxWaitMs: Number(qs.get("maxWaitMs")) } : {}),
      })
      json(result.ok ? 200 : result.status ?? 400, result)
    } catch (err) {
      json(502, { error: "prompt_forward_failed", message: err instanceof Error ? err.message : String(err) })
    }
    return true
  }

  const idMatch = path.match(/^\/devices\/([^/]+)$/)
  if (idMatch && req.method === "PATCH") {
    const target = decodeURIComponent(idMatch[1] ?? "")
    const body = await readJsonBody(req)
    const b = body && typeof body === "object" ? (body as Record<string, unknown>) : {}
    const name = typeof b.name === "string" ? b.name.trim() : ""
    if (!name) {
      json(400, { error: "bad_request", message: 'body must include a non-empty "name"' })
      return true
    }
    const renamed = await devices.rename(target, name)
    if (!renamed) {
      json(404, { error: "not_found", message: `no device matched "${target}"` })
      return true
    }
    json(200, { ok: true, target, name })
    return true
  }

  if (idMatch && req.method === "DELETE") {
    const target = decodeURIComponent(idMatch[1] ?? "")
    const revoked = await devices.revoke(target)
    if (!revoked) {
      json(404, { error: "not_found", message: `no device matched "${target}"` })
      return true
    }
    json(200, { ok: true, revoked: target })
    return true
  }

  if (path === "/devices" || idMatch) {
    json(405, {
      error: "method_not_allowed",
      message: "GET /devices · PATCH /devices/:fingerprint · DELETE /devices/:fingerprint",
    })
    return true
  }
  return false
}
