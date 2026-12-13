import { type IncomingMessage, type ServerResponse } from "node:http"
import { Readable } from "node:stream"
import type { ReadableStream as NodeWebReadableStream } from "node:stream/web"
import { join } from "node:path"
import type { LlmEndpointRegistry } from "../../llm-endpoint-registry.js"
import { HOST_SCOPE_HEADER } from "./shared.js"

/**
 * /device-inference routes (DEVICES-PLAN item 1) — a read-only proxy onto
 * this daemon's OWN `llmEndpoint` sidecar for a paired HOST-scoped
 * controller: list models, and forward (streaming) chat/completions. Gated
 * by BOTH the opt-in `deviceInferenceShare` flag AND `HOST_SCOPE_HEADER` (see
 * its doc comment for why this can't use the usual `isLoopback` bypass).
 * Never touches `checkSessionsToken` — an ordinary (non-host) pairing
 * already carries a valid bearer (injected unconditionally by
 * `buildDaemonTunnelServerOptions`) and would sail through that gate, which
 * is exactly the case this route must refuse.
 *
 *   GET  /device-inference/v1/models           → proxies the sidecar's own
 *                                                  GET /v1/models verbatim.
 *   POST /device-inference/v1/chat/completions  → proxies + STREAMS the
 *                                                  sidecar's own
 *                                                  POST /v1/chat/completions.
 */
export async function handleDeviceInference(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  registry: LlmEndpointRegistry,
  shareEnabled: boolean,
): Promise<boolean> {
  const json = (status: number, body: unknown): void => {
    res.writeHead(status, { "content-type": "application/json" })
    res.end(JSON.stringify(body))
  }

  const isModels = path === "/device-inference/v1/models"
  const isChat = path === "/device-inference/v1/chat/completions"
  if (!isModels && !isChat) return false

  if (req.headers[HOST_SCOPE_HEADER] !== "1") {
    json(403, {
      error: "host_scope_required",
      message:
        "device-inference is reachable only over a host-scoped pairing " +
        "(the far end must have registered this daemon via `agentproto pair " +
        "offer --host` + `agentproto devices add`)",
    })
    return true
  }
  if (!shareEnabled) {
    json(403, {
      error: "sharing_disabled",
      message: "this host has not opted in — run `agentproto devices share-inference on` on it",
    })
    return true
  }

  const method = isModels ? "GET" : "POST"
  if ((req.method ?? "GET") !== method) {
    json(405, { error: "method_not_allowed", message: `${method} ${path}` })
    return true
  }

  let baseUrl: string
  try {
    baseUrl = (await registry.start()).baseUrl
  } catch (err) {
    json(502, {
      error: "sidecar_unavailable",
      message: `local llm-endpoint sidecar failed to start: ${err instanceof Error ? err.message : String(err)}`,
    })
    return true
  }

  // Hop-by-hop headers plus the scope marker itself — no reason for the
  // sidecar (or its own upstream) to see an internal daemon header.
  const HOP_BY_HOP = new Set([
    "connection",
    "keep-alive",
    "transfer-encoding",
    "upgrade",
    "host",
    "content-length",
    HOST_SCOPE_HEADER,
  ])
  const headers: Record<string, string> = {}
  for (const [k, v] of Object.entries(req.headers)) {
    if (v === undefined || HOP_BY_HOP.has(k.toLowerCase())) continue
    headers[k] = Array.isArray(v) ? v.join(", ") : v
  }

  let body: Buffer | undefined
  if (method === "POST") {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk as Buffer)
    body = Buffer.concat(chunks)
  }

  let upstreamRes: globalThis.Response
  try {
    upstreamRes = await fetch(`${baseUrl}${isModels ? "/v1/models" : "/v1/chat/completions"}`, {
      method,
      headers,
      ...(body ? { body } : {}),
      // Cast the whole init object via `fetch`'s own parameter type — its
      // exact shape (and whether a Node `Buffer` satisfies `body`) differs
      // across the DOM-lib vs. non-DOM-lib global `fetch` ambient typings
      // different packages in this monorepo compile against (there's no
      // universal `BodyInit` name to cast the field through directly: it
      // doesn't exist at all without the DOM lib). Node's runtime fetch
      // accepts a Buffer (a Uint8Array) regardless of which ambient type
      // wins.
    } as Parameters<typeof fetch>[1])
  } catch (err) {
    json(502, {
      error: "sidecar_unreachable",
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
  // Relay chunk-by-chunk as they arrive — required for the chat/completions
  // SSE stream; harmless (just one chunk) for the buffered /v1/models reply.
  // Cast through `unknown` — see the `body` cast above's comment: the DOM-lib
  // vs. non-DOM-lib global `ReadableStream` a package compiles against isn't
  // nominally the same type `Readable.fromWeb` (node:stream/web) declares,
  // even though both describe the identical runtime object.
  Readable.fromWeb(upstreamRes.body as unknown as NodeWebReadableStream<Uint8Array>).pipe(res)
  return true
}
