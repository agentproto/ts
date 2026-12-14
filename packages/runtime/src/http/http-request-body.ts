/**
 * Request-body readers for the HTTP server: unbounded and bounded JSON
 * parsing, and the raw-body reader used by signed push ingress.
 * Moved verbatim out of `http-server.ts`.
 */
import type { IncomingMessage } from "node:http"

// Provider-agnostic raw-body push ingress. Mirrors `readJsonBody` but preserves
// bytes for HMAC verification. Cap: 1 MB (expand later if large media pre-signed URLs arrive).
export async function readRawBody(req: IncomingMessage): Promise<{ ok: true; raw: string } | { ok: false; status: number; error: string }> {
  const MAX_RAW_BODY_BYTES = 1_024 * 1_024
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : (chunk as Buffer)
    total += buf.length
    if (total > MAX_RAW_BODY_BYTES) {
      return { ok: false, status: 413, error: "payload_too_large" }
    }
    chunks.push(buf)
  }
  return { ok: true, raw: Buffer.concat(chunks).toString("utf8") }
}

export async function readBoundedJson(req: IncomingMessage, limit: number): Promise<unknown> {
  const declared = Number(req.headers["content-length"])
  if (Number.isFinite(declared) && declared > limit) throw new Error("body_too_large")
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    const buf = typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Buffer)
    size += buf.length
    if (size > limit) throw new Error("body_too_large")
    chunks.push(buf)
  }
  if (size === 0) return null
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"))
  } catch {
    return null
  }
}

export async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk)
  }
  if (chunks.length === 0) return null
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"))
  } catch {
    return null
  }
}
