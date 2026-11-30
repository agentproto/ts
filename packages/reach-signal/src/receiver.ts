/**
 * A REACH webhook receiver that relays a `tell` to Signal.
 *
 * Signal is added to a route as an ordinary `webhook` entry pointing at this
 * receiver: `{ "id": "signal", "kind": "webhook", "url": "...", "secret": "whsec_..." }`.
 * The daemon has no Signal code and needs none. The receiver verifies the
 * Standard Webhooks signature the way the host signs, renders the message as
 * text, and posts it to a signal-cli REST API (`POST /v2/send`).
 *
 * Outbound only: Signal answers nothing back here, so an `ask` is answered
 * `undelivered` (`signal-tell-only`) and the route moves on to the next
 * adapter. A refusal is a receipt, never a bare status code.
 */

import { timingSafeEqual } from "node:crypto"

import { signReachBody, type ReachMessage, type ReachReceiptBody, type ReachWebhookBody } from "@agentproto/reach"

/** One message, never split. Well under Signal's own limit. */
export const SIGNAL_MAX_CHARS = 4000

const MAX_SKEW_SECONDS = 300

/** A REACH message is small; anything larger is refused before it is read. */
export const SIGNAL_MAX_BODY_BYTES = 64 * 1024

/** Remembered `dedupeKey`s. Oldest evicted first. */
export const SIGNAL_MAX_DEDUPE_KEYS = 1000

export interface SignalReachReceiverOptions {
  /** The `whsec_` secret the daemon route signs with. */
  secret: string
  /** Base URL of the signal-cli REST API, e.g. `http://127.0.0.1:8080`. */
  apiUrl: string
  /** The registered Signal number that sends. */
  account: string
  /** The recipient's Signal number. */
  recipient: string
  fetchImpl?: typeof fetch
  now?: () => Date
}

export function renderSignalText(message: ReachMessage): string {
  const parts = [message.summary]
  for (const s of message.sections ?? []) parts.push(`${s.title}\n${s.text}`)
  for (const l of message.links ?? []) parts.push(`${l.label}: ${l.url}`)
  const text = parts.join("\n\n")
  // By code point, so a surrogate pair is never cut in half.
  const points = Array.from(text)
  return points.length <= SIGNAL_MAX_CHARS ? text : `${points.slice(0, SIGNAL_MAX_CHARS - 1).join("")}…`
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })
}

function receipt(body: ReachReceiptBody): Response {
  return json(200, body)
}

async function verified(req: Request, text: string, secret: string, now: Date): Promise<boolean> {
  const id = req.headers.get("webhook-id")
  const timestamp = req.headers.get("webhook-timestamp")
  const header = req.headers.get("webhook-signature")
  if (!id || !timestamp || !header || !/^\d+$/.test(timestamp)) return false
  if (Math.abs(now.getTime() / 1000 - Number(timestamp)) > MAX_SKEW_SECONDS) return false
  const expected = Buffer.from(await signReachBody(secret, id, timestamp, text))
  return header.split(" ").some(candidate => {
    const got = Buffer.from(candidate)
    return got.length === expected.length && timingSafeEqual(got, expected)
  })
}

/** Reads at most `limit` bytes; undefined when the body is larger. */
async function readBounded(req: Request, limit: number): Promise<string | undefined> {
  const declared = req.headers.get("content-length")
  if (declared !== null && Number(declared) > limit) return undefined
  if (!req.body) return ""
  const reader = req.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > limit) {
      await reader.cancel().catch(() => undefined)
      return undefined
    }
    chunks.push(value)
  }
  return Buffer.concat(chunks).toString("utf8")
}

/**
 * The deduplication memory lives in this process: after a restart a repeated
 * `dedupeKey` is sent again. The host's own store is the durable one.
 */
export function createSignalReachReceiver(opts: SignalReachReceiverOptions): (req: Request) => Promise<Response> {
  // Fail at construction, not on every request: the secret must be usable.
  if (!opts.secret.startsWith("whsec_") || opts.secret.length <= "whsec_".length) {
    throw new Error("reach-signal: the secret must be a whsec_ secret")
  }
  const doFetch = opts.fetchImpl ?? fetch
  const now = opts.now ?? (() => new Date())
  const seen = new Set<string>() // reserved or sent, insertion-ordered
  const base = opts.apiUrl.replace(/\/+$/, "")

  return async req => {
    if (req.method !== "POST") return json(405, { error: "method-not-allowed" })
    const text = await readBounded(req, SIGNAL_MAX_BODY_BYTES)
    if (text === undefined) return json(413, { error: "body-too-large" })
    if (!(await verified(req, text, opts.secret, now()))) return json(401, { error: "bad-signature" })
    let body: ReachWebhookBody
    try {
      body = JSON.parse(text) as ReachWebhookBody
    } catch {
      return json(400, { error: "bad-json" })
    }
    // Signal cannot retract a message: a close is acknowledged, nothing more.
    if (body.type === "close") return receipt({ status: "undelivered", reason: "signal-cannot-retract" })
    if (body.type !== "message" || typeof body.message?.summary !== "string") return json(400, { error: "bad-body" })
    const message = body.message
    if (message.intent === "ask") return receipt({ status: "undelivered", reason: "signal-tell-only" })
    // Reserve before the send so a concurrent repeat cannot send twice; release on failure.
    if (seen.has(message.dedupeKey)) return receipt({ status: "deduped" })
    seen.add(message.dedupeKey)
    if (seen.size > SIGNAL_MAX_DEDUPE_KEYS) seen.delete(seen.values().next().value as string)
    try {
      const res = await doFetch(`${base}/v2/send`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ message: renderSignalText(message), number: opts.account, recipients: [opts.recipient] }),
        redirect: "manual",
      })
      if (!res.ok) {
        seen.delete(message.dedupeKey)
        return receipt({ status: "failed", reason: `signal-http-${res.status}` })
      }
    } catch {
      seen.delete(message.dedupeKey)
      return receipt({ status: "failed", reason: "signal-unreachable" })
    }
    return receipt({ status: "delivered" })
  }
}
