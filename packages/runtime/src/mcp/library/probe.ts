/**
 * Asks an MCP server what it is willing to say with no account: `initialize`, then `tools/list`. On a 401 or 403 it reads the
 * publisher's public sign-in documents to learn whether a program could register itself.
 *
 * It never registers anything, never sends a token, and never sends what the person searched for. It reaches public addresses only,
 * redirects and sign-in documents included.
 */

import { requestPublic, type PublicFetchDeps, type PublicRequestInit } from "../../browser/public-fetch.js"
import type { ProbeResult, ProbedTool } from "./types.js"

export const PROBE_TIMEOUT_MS = 4_000
export const PROBE_MAX_BYTES = 400 * 1024
export const PROBE_CONCURRENCY = 5
const MAX_TOOL_PAGES = 5
const MAX_TOOLS = 500
const PROTOCOL_VERSION = "2025-06-18"

export interface ProbeOptions extends PublicFetchDeps {
  timeoutMs?: number
  /** Pause before the second chance after a network failure. */
  retryDelayMs?: number
  /** The caller's own cancellation. */
  signal?: AbortSignal
}

/** An address that was refused will be refused again. */
const isRefusal = (err: unknown): boolean => err instanceof Error && /not a public address|only http and https/.test(err.message)

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v)

/** The first JSON-RPC message of a body: plain JSON, or the first event of a stream. */
function messageOf(body: string): Record<string, unknown> | undefined {
  const text = body.trimStart()
  const candidates = text.startsWith("{") ? [text] : [...text.matchAll(/^data:[ \t]*(.*)$/gm)].map(m => m[1]!)
  for (const c of candidates) {
    try {
      const v: unknown = JSON.parse(c)
      if (isRecord(v)) return v
    } catch {
      // not a whole message yet
    }
  }
  return undefined
}

const looksComplete = (text: string): boolean => messageOf(text) !== undefined && (text.trimStart().startsWith("{") || /\n\n/.test(text))

const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms))

async function once<T>(options: ProbeOptions, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const signal = AbortSignal.any([AbortSignal.timeout(options.timeoutMs ?? PROBE_TIMEOUT_MS), ...(options.signal ? [options.signal] : [])])
  return work(signal)
}

/** A network failure gets a second chance; an answer, whatever it says, does not. */
async function withRetry<T>(options: ProbeOptions, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  try {
    return await once(options, work)
  } catch (err) {
    if (isRefusal(err) || options.signal?.aborted) throw err
    await sleep(options.retryDelayMs ?? 300)
    return once(options, work)
  }
}

interface Reply { status: number; message?: Record<string, unknown>; session?: string; wwwAuthenticate?: string }

async function post(url: string, payload: unknown, session: string | undefined, options: ProbeOptions, signal: AbortSignal): Promise<Reply> {
  const init: PublicRequestInit = {
    method: "POST",
    body: JSON.stringify(payload),
    maxBytes: PROBE_MAX_BYTES,
    settled: looksComplete,
    headers: {
      accept: "application/json, text/event-stream",
      "accept-encoding": "identity",
      "content-type": "application/json",
      "mcp-protocol-version": PROTOCOL_VERSION,
      ...(session ? { "mcp-session-id": session } : {}),
    },
  }
  const res = await requestPublic(url, signal, init, options)
  const header = (n: string): string | undefined => { const v = res.headers[n]; return Array.isArray(v) ? v[0] : v }
  const message = messageOf(res.body)
  const www = header("www-authenticate")
  const id = header("mcp-session-id")
  return { status: res.status, ...(message ? { message } : {}), ...(id ? { session: id } : {}), ...(www ? { wwwAuthenticate: www } : {}) }
}

async function getJson(url: string, options: ProbeOptions): Promise<Record<string, unknown> | undefined> {
  const res = await withRetry(options, signal =>
    requestPublic(url, signal, { headers: { accept: "application/json", "accept-encoding": "identity" }, maxBytes: PROBE_MAX_BYTES }, options))
  if (res.status !== 200) return undefined
  try {
    const v: unknown = JSON.parse(res.body)
    return isRecord(v) ? v : undefined
  } catch {
    return undefined
  }
}

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [])

/** Well-known documents live at the origin (or the origin plus the path), never at an address the server picks freely, except where the server says so. */
async function signInKind(serverUrl: string, challenge: string | undefined, options: ProbeOptions): Promise<ProbeResult> {
  const origin = new URL(serverUrl)
  const pointed = challenge ? /resource_metadata="?([^",\s]+)/i.exec(challenge)?.[1] : undefined
  let resourceUrl = `${origin.origin}/.well-known/oauth-protected-resource`
  if (pointed) {
    try { resourceUrl = new URL(pointed, origin).href } catch { /* keep the default */ }
  }
  try {
    const resource = await getJson(resourceUrl, options)
    const issuers = strings(resource?.authorization_servers)
    // A server that names no authorization server is its own.
    const issuer = issuers[0] ?? origin.origin
    const base = new URL(issuer)
    for (const path of ["/.well-known/oauth-authorization-server", "/.well-known/openid-configuration"]) {
      const suffix = base.pathname.replace(/\/+$/, "")
      const doc = await getJson(`${base.origin}${path}${suffix}`, options)
      if (!doc) continue
      const registers = typeof doc.registration_endpoint === "string" || doc.client_id_metadata_document_supported === true
      return { status: registers ? "sign-in" : "needs-client" }
    }
    return { status: "needs-key" }
  } catch (err) {
    if (options.signal?.aborted) throw err
    const why = err instanceof Error ? err.message : String(err)
    // A sign-in document that points to a private address is refused, not followed, and says nothing good of the server.
    return { status: "unreachable", reason: `its sign-in document could not be read: ${why}` }
  }
}

async function listTools(url: string, session: string | undefined, options: ProbeOptions): Promise<ProbedTool[] | undefined | "auth"> {
  const tools: ProbedTool[] = []
  let cursor: string | undefined
  for (let page = 0; page < MAX_TOOL_PAGES; page++) {
    const reply = await withRetry(options, signal =>
      post(url, { jsonrpc: "2.0", id: 2 + page, method: "tools/list", ...(cursor ? { params: { cursor } } : {}) }, session, options, signal))
    if (reply.status === 401 || reply.status === 403) return "auth"
    const result = reply.message?.result
    if (reply.status !== 200 || !isRecord(result) || !Array.isArray(result.tools)) return page === 0 ? undefined : tools
    for (const t of result.tools) {
      if (!isRecord(t) || typeof t.name !== "string") continue
      const hint = isRecord(t.annotations) && typeof t.annotations.readOnlyHint === "boolean" ? t.annotations.readOnlyHint : undefined
      tools.push({ name: t.name, ...(hint !== undefined ? { readOnlyHint: hint } : {}) })
    }
    cursor = typeof result.nextCursor === "string" ? result.nextCursor : undefined
    if (!cursor || tools.length >= MAX_TOOLS) break
  }
  return tools.slice(0, MAX_TOOLS)
}

export async function probeServer(url: string, options: ProbeOptions = {}): Promise<ProbeResult> {
  try {
    const init = await withRetry(options, signal =>
      post(url, {
        jsonrpc: "2.0", id: 1, method: "initialize",
        params: { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "agentproto-library-probe", version: "1" } },
      }, undefined, options, signal))
    if (init.status === 401 || init.status === 403) return await signInKind(url, init.wwwAuthenticate, options)
    if (init.status !== 200 || !isRecord(init.message?.result)) return { status: "unreachable", reason: `it answered ${init.status} without a valid initialize` }
    // Fire and forget: the server only needs to hear that the handshake is over.
    await withRetry({ ...options, timeoutMs: Math.min(options.timeoutMs ?? PROBE_TIMEOUT_MS, 2_000) }, signal =>
      post(url, { jsonrpc: "2.0", method: "notifications/initialized" }, init.session, options, signal)).catch(() => undefined)
    const tools = await listTools(url, init.session, options)
    if (tools === "auth") return await signInKind(url, undefined, options)
    return { status: "open", ...(tools ? { tools } : {}) }
  } catch (err) {
    if (options.signal?.aborted) throw err
    return { status: "unreachable", reason: err instanceof Error ? err.message : String(err) }
  }
}

/** Probes addresses five at a time; the answers keep the order of the addresses. */
export async function probeMany(urls: readonly string[], options: ProbeOptions = {}): Promise<ProbeResult[]> {
  const out: ProbeResult[] = new Array(urls.length)
  let next = 0
  const worker = async (): Promise<void> => {
    for (let i = next++; i < urls.length; i = next++) out[i] = await probeServer(urls[i]!, options).catch(() => ({ status: "unreachable" as const, reason: "cancelled" }))
  }
  await Promise.all(Array.from({ length: Math.min(PROBE_CONCURRENCY, urls.length) }, worker))
  return out
}
