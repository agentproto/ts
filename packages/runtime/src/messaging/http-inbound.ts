/**
 * Inbound push ingress for the HTTP server: the journaling wrapper, the
 * native `POST /inbound` handler and the per-provider
 * `POST /inbound/:slug` handler (signature gate, normalization, routing).
 * Moved verbatim out of `http-server.ts`.
 */
import type { IncomingMessage, ServerResponse } from "node:http"
import type { handleSentinelInbound } from "@agentproto/sentinel"
import type { InboundMessage, InboundRouteMode } from "./inbound-router.js"
import { normalizeInbound, verifyInboundSignature } from "./inbound-adapters.js"
import type { InboundEndpoint, InboundEndpointStore } from "./inbound-endpoints.js"
import { deliveryIdFromHeaders, originForStatus, type InboundJournal } from "./inbound-journal.js"
import { readJsonBody, readRawBody } from "../http/http-request-body.js"
import type { RuntimeHttpServerOptions } from "../http/http-server-options.js"
import { HOW_TO_SET_ENTRY } from "../operator-proof/telegram-entry.js"
import { PromptRefusedError } from "../sessions/errors.js"

export interface InboundTrace {
  deliveryId?: string
}

/** Runs an inbound handler and journals the outcome. The cause is read from the
 *  response's own JSON `error`/`action` code (never the body text); a throw is
 *  answered 500 here and journaled with its message as the cause. */
export async function journaledInbound(
  journal: InboundJournal | undefined,
  req: IncomingMessage,
  res: ServerResponse,
  route: string,
  run: (trace: InboundTrace) => Promise<void>,
): Promise<void> {
  const trace: InboundTrace = {}
  if (!journal) {
    await run(trace)
    return
  }
  const startedAt = Date.now()
  let cause = "ok"
  const origEnd = res.end.bind(res) as (...a: unknown[]) => ServerResponse
  ;(res as { end: unknown }).end = (...args: unknown[]): ServerResponse => {
    const chunk = args[0]
    if (typeof chunk === "string" || Buffer.isBuffer(chunk)) {
      try {
        const parsed = JSON.parse(chunk.toString()) as { error?: unknown; action?: unknown }
        if (typeof parsed.error === "string") cause = parsed.error
        else if (typeof parsed.action === "string") cause = parsed.action
      } catch {
        // non-JSON body: keep the default cause
      }
    }
    return origEnd(...args)
  }
  let thrown: string | undefined
  try {
    await run(trace)
  } catch (err) {
    thrown = err instanceof Error ? err.message : String(err)
    if (!res.headersSent) {
      res.writeHead(500, { "content-type": "application/json" })
      res.end(JSON.stringify({ error: "inbound_handler_failed" }))
    } else if (!res.writableEnded) {
      res.end()
    }
  }
  const status = res.statusCode
  journal.record({
    ts: startedAt,
    route,
    ...(trace.deliveryId ?? deliveryIdFromHeaders(req.headers)
      ? { id: trace.deliveryId ?? deliveryIdFromHeaders(req.headers) }
      : {}),
    status,
    cause: thrown !== undefined ? `handler_exception: ${thrown.slice(0, 200)}` : cause,
    origin: originForStatus(status),
    latencyMs: Date.now() - startedAt,
  })
}

export interface InboundHandlerDeps {
  sentinelInbound?: (
    hookKey: string,
    req: { rawBody: string; headers: Record<string, string | string[] | undefined> },
  ) => ReturnType<typeof handleSentinelInbound>
  routeInboundMessage?: RuntimeHttpServerOptions["routeInboundMessage"]
  permissionCallbacks?: RuntimeHttpServerOptions["permissionCallbacks"]
  endpointStore?: InboundEndpointStore
  /** Filled by the handler so the journal line carries the delivery id. */
  trace?: InboundTrace
  checkSessionsToken: (req: IncomingMessage) => "ok" | "missing" | "bad"
  rejectUnauthorizedSession: (req: IncomingMessage, res: ServerResponse, reason: "missing" | "bad") => void
  /** True when the request reached the daemon through the public entry. */
  isPublicRequest: (req: IncomingMessage) => boolean
}

/** Route, mapping a refused prompt to the 403 the request answers with. */
async function routeInboundOrRefuse(
  deps: InboundHandlerDeps,
  msg: InboundMessage,
  mode: InboundRouteMode,
  res: ServerResponse,
): Promise<void> {
  try {
    const result = await deps.routeInboundMessage!(msg, mode)
    res.writeHead(200, { "content-type": "application/json" })
    res.end(JSON.stringify(result))
  } catch (err) {
    if (err instanceof PromptRefusedError) {
      res.writeHead(403, { "content-type": "application/json" })
      res.end(JSON.stringify({ error: err.code, message: err.message }))
      return
    }
    throw err
  }
}

function isInboundRouteMode(mode: string): mode is InboundRouteMode {
  return mode === "spawn" || mode === "route" || mode === "route-or-spawn"
}

export async function handleNativeInbound(
  req: IncomingMessage,
  res: ServerResponse,
  deps: InboundHandlerDeps,
): Promise<void> {
  // Push-ingress counterpart to inbound-watcher.ts's poll loop —
  // same bearer gate as the other mutating routes since this lets
  // a caller inject a user turn into a live session.
  const gate = deps.checkSessionsToken(req)
  if (gate !== "ok") {
    deps.rejectUnauthorizedSession(req, res, gate)
    return
  }
  const body = (await readJsonBody(req)) as {
    alias?: unknown
    source?: unknown
    contact_ref?: unknown
    display_name?: unknown
    surface?: unknown
    text?: unknown
    messages?: unknown
    mode?: unknown
  } | null
  if (!body || typeof body.alias !== "string" || !body.alias) {
    res.writeHead(400, { "content-type": "application/json" })
    res.end(JSON.stringify({ error: "missing_alias" }))
    return
  }
  if (typeof body.source !== "string" || !body.source) {
    res.writeHead(400, { "content-type": "application/json" })
    res.end(JSON.stringify({ error: "missing_source" }))
    return
  }
  if (typeof body.contact_ref !== "string" || !body.contact_ref) {
    res.writeHead(400, { "content-type": "application/json" })
    res.end(JSON.stringify({ error: "missing_contact_ref" }))
    return
  }
  if (typeof body.text !== "string" || !body.text) {
    res.writeHead(400, { "content-type": "application/json" })
    res.end(JSON.stringify({ error: "missing_text" }))
    return
  }
  if (body.display_name !== undefined && typeof body.display_name !== "string") {
    res.writeHead(400, { "content-type": "application/json" })
    res.end(JSON.stringify({ error: "invalid_display_name" }))
    return
  }
  if (body.surface !== undefined && typeof body.surface !== "string") {
    res.writeHead(400, { "content-type": "application/json" })
    res.end(JSON.stringify({ error: "invalid_surface" }))
    return
  }
  let mode: InboundRouteMode = "route-or-spawn"
  if (body.mode !== undefined) {
    if (!isInboundRouteMode(String(body.mode))) {
      res.writeHead(400, { "content-type": "application/json" })
      res.end(
        JSON.stringify({
          error: "invalid_mode",
          message: `mode must be one of "spawn", "route", "route-or-spawn", got ${JSON.stringify(body.mode)}.`,
        })
      )
      return
    }
    mode = body.mode as InboundRouteMode
  }
  if (!deps.routeInboundMessage) {
    res.writeHead(501, { "content-type": "application/json" })
    res.end(
      JSON.stringify({
        error: "inbound_routing_not_configured",
        message:
          "POST /inbound is not enabled — the daemon was started " +
          "without a routeInboundMessage handler. The host must " +
          "wire `routeInboundMessage` in createGateway.",
      })
    )
    return
  }
  const msg: InboundMessage = {
    alias: body.alias,
    source: body.source,
    contactRef: body.contact_ref,
    text: body.text,
    // Attribution is opt-in — an absent field must not exist on the message
    // at all, or attributeInboundText would prefix every 1:1 turn.
    ...(typeof body.display_name === "string" ? { displayName: body.display_name } : {}),
    ...(typeof body.surface === "string" ? { surface: body.surface } : {}),
    ...(Array.isArray(body.messages)
      ? { messages: body.messages }
      : {}),
  }
  await routeInboundOrRefuse(deps, msg, mode, res)
}

function inboundRequestHeaders(req: IncomingMessage): Record<string, string | string[] | undefined> {
  const out: Record<string, string | string[] | undefined> = {}
  for (const [k, v] of Object.entries(req.headers)) {
    out[k] = v
  }
  return out
}

const carriedOverWarnings = new WeakMap<InboundEndpointStore, number>()

function markedForAnswers(store: InboundEndpointStore, endpoint: InboundEndpoint, update: unknown): boolean {
  if (endpoint.ownerProof === true) return true
  const carried = endpoint.carriedOverApproval === true
  if (typeof update === "object" && update !== null && "callback_query" in update) {
    if (!carried) {
      console.warn(`[inbound-endpoints] a button press on "${endpoint.slug}" was refused because the entry lacks the owner's proof. ${HOW_TO_SET_ENTRY}`)
    } else if (Date.now() >= (carriedOverWarnings.get(store) ?? 0)) {
      carriedOverWarnings.set(store, Date.now() + 15 * 60_000)
      console.warn("[inbound-endpoints] accepting callbacks from an existing approval webhook. To secure it, run agentproto approvals secure-webhook.")
    }
  }
  return carried
}

export async function handleProviderInbound(
  req: IncomingMessage,
  res: ServerResponse,
  slug: string,
  deps: InboundHandlerDeps,
): Promise<void> {
  // "sentinel" dialect: `/inbound/sentinel-<hookKey>` is a push-provider hook.
  // Signature-gated by the provider (never the bearer). The `sentinel-` slug
  // prefix is reserved once sentinel ingress is enabled; an unknown key
  // answers the same generic 404 as any unknown endpoint (nothing echoed).
  if (slug.startsWith("sentinel-") && deps.sentinelInbound) {
    const rawResult = await readRawBody(req)
    if (!rawResult.ok) {
      res.writeHead(rawResult.status, { "content-type": "application/json" })
      res.end(JSON.stringify({ error: rawResult.error }))
      return
    }
    const result = await deps.sentinelInbound(slug.slice("sentinel-".length), {
      rawBody: rawResult.raw,
      headers: inboundRequestHeaders(req),
    })
    if (result) {
      res.writeHead(result.status, { "content-type": "application/json" })
      res.end(JSON.stringify(result.body))
      return
    }
    res.writeHead(404, { "content-type": "application/json" })
    res.end(JSON.stringify({ error: "unknown_inbound_endpoint" }))
    return
  }

  if (!deps.endpointStore) {
    res.writeHead(404, { "content-type": "application/json" })
    res.end(JSON.stringify({ error: "unknown_inbound_endpoint" }))
    return
  }

  const endpoint = deps.endpointStore.get(slug)
  if (!endpoint || !endpoint.enabled) {
    res.writeHead(404, { "content-type": "application/json" })
    res.end(JSON.stringify({ error: "unknown_inbound_endpoint" }))
    return
  }

  const rawResult = await readRawBody(req)
  if (!rawResult.ok) {
    res.writeHead(rawResult.status, { "content-type": "application/json" })
    res.end(JSON.stringify({ error: rawResult.error }))
    return
  }
  const rawBody = rawResult.raw

  if (endpoint.secret) {
    const verified = verifyInboundSignature(endpoint.provider, {
      rawBody,
      headers: inboundRequestHeaders(req),
      secret: endpoint.secret,
      nowMs: Date.now(),
    })
    if (!verified.ok) {
      res.writeHead(401, { "content-type": "application/json" })
      res.end(JSON.stringify({ error: "bad_signature", reason: verified.reason }))
      return
    }
  } else {
    // No secret: the endpoint is unsigned. It is never served on the public
    // entry (a request that crossed a tunnel/proxy), whether it is a legacy
    // endpoint awaiting a secret or an explicit `insecure` one.
    if (deps.isPublicRequest(req)) {
      res.writeHead(401, { "content-type": "application/json" })
      res.end(JSON.stringify({ error: "signature_required" }))
      return
    }
    const gate = deps.checkSessionsToken(req)
    if (gate !== "ok") {
      deps.rejectUnauthorizedSession(req, res, gate)
      return
    }
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(rawBody)
  } catch {
    res.writeHead(400, { "content-type": "application/json" })
    res.end(JSON.stringify({ error: "invalid_json" }))
    return
  }

  if (
    deps.permissionCallbacks &&
    endpoint.provider === "telegram" &&
    endpoint.secret &&
    endpoint.alias === deps.permissionCallbacks.alias &&
    markedForAnswers(deps.endpointStore, endpoint, parsed)
  ) {
    const outcome = await deps.permissionCallbacks.handleUpdate(parsed)
    if (outcome.handled) {
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({ action: "permission_callback" }))
      return
    }
  }

  const normalized = normalizeInbound(endpoint.provider, parsed, {
    alias: endpoint.alias,
    sourceOverride: endpoint.source,
  })

  if (!normalized.ok) {
    switch (normalized.error) {
      case "no_text":
      case "bot_or_self_message":
        res.writeHead(200, { "content-type": "application/json" })
        res.end(JSON.stringify({ action: "ignored", reason: normalized.error, message: normalized.message }))
        return
      default:
        res.writeHead(400, { "content-type": "application/json" })
        res.end(JSON.stringify({ error: normalized.error }))
        return
    }
  }

  if ("challenge" in normalized) {
    res.writeHead(200, { "content-type": "application/json" })
    res.end(JSON.stringify({ challenge: normalized.challenge }))
    return
  }

  let mode: InboundRouteMode = endpoint.mode
  const urlStr = req.url ?? ""
  const queryStart = urlStr.indexOf("?")
  const modeParam = queryStart >= 0 ? new URLSearchParams(urlStr.slice(queryStart + 1)).get("mode") : null
  if (modeParam) {
    if (!isInboundRouteMode(modeParam)) {
      res.writeHead(400, { "content-type": "application/json" })
      res.end(
        JSON.stringify({
          error: "invalid_mode",
          message: `mode must be one of "spawn", "route", "route-or-spawn", got ${JSON.stringify(modeParam)}.`,
        })
      )
      return
    }
    mode = modeParam
  }

  if (normalized.providerMessageId) {
    if (deps.trace && !deps.trace.deliveryId) deps.trace.deliveryId = normalized.providerMessageId
    if (!deps.endpointStore.markSeen(slug, normalized.providerMessageId)) {
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({ action: "duplicate" }))
      return
    }
  }

  if (!deps.routeInboundMessage) {
    res.writeHead(501, { "content-type": "application/json" })
    res.end(
      JSON.stringify({
        error: "inbound_routing_not_configured",
        message:
          "POST /inbound is not enabled — the daemon was started " +
          "without a routeInboundMessage handler. The host must " +
          "wire `routeInboundMessage` in createGateway.",
      })
    )
    return
  }

  await routeInboundOrRefuse(deps, normalized.msg, mode, res)
  if (deps.endpointStore.get(slug) === endpoint) {
    deps.endpointStore.updateLastSeen(slug, Date.now())
  }
}
