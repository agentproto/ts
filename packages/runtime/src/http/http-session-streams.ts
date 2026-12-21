/**
 * Session streaming helpers for the HTTP server: the exactly-once
 * replay→live handoff, the AI-SDK UI message stream writer, transcript
 * seq/record readers and the content-negotiated JSON sender.
 * Moved verbatim out of `http-server.ts`, which re-exports the public names.
 */
import type { IncomingMessage, ServerResponse } from "node:http"
import { createReadStream } from "node:fs"
import { createInterface } from "node:readline"
import { promisify } from "node:util"
import { brotliCompress, constants as zlibConstants, gzip } from "node:zlib"
import type { UIMessageChunk } from "ai"
import type { AgentprotoRawTranscriptRecord } from "@agentproto/transcript-fixtures"
import { negotiateContentEncoding } from "../apps/ui-delivery.js"
import { writeSseHead } from "../sse-headers.js"
import { sessionEventsPath } from "../transcripts/transcript-writer.js"
import { openEventRecords } from "../transcripts/events-jsonl-reader.js"

const gzipAsync = promisify(gzip)
const brotliCompressAsync = promisify(brotliCompress)

export function clampInt(
  raw: string | null,
  fallback: number,
  min: number,
  max: number,
): number {
  if (!raw) return fallback
  const n = Number.parseInt(raw, 10)
  if (!Number.isFinite(n)) return fallback
  if (n < min) return min
  if (n > max) return max
  return n
}

/**
 * The exactly-once replay→live handoff for `GET /sessions/:id/events/stream`,
 * pulled out of the route handler so the race it exists to close can be unit
 * tested with a fully controlled disk iterator and a fully controlled
 * subscribe callback instead of racing real fs/network timing.
 *
 * `subscribe` is called SYNCHRONOUSLY, before this function does anything
 * else — including before it starts consuming `diskRecords` — and the
 * returned `unsubscribe` is handed back to the caller before `done` even
 * starts resolving, so a caller can wire cleanup (e.g. `req.once("close",
 * unsubscribe)`) immediately, with zero awaited statements between
 * subscribing and the disk read starting. That ordering is what makes the
 * handoff gap-free: a record written after subscribe() is ALWAYS observed
 * by the live callback, whether or not the disk read also happens to reach
 * it first.
 *
 * Both channels feed the same `gate`, keyed on the highest seq sent so far
 * (seeded at `since`). Live records arriving while the disk read is still
 * in flight are parked in `buffered` rather than sent immediately — sending
 * them immediately would risk interleaving them ahead of not-yet-read disk
 * records, breaking ordering. Once the disk read finishes, `gate` already
 * reflects the highest seq it actually delivered, so draining `buffered`
 * through it for-free skips anything the disk read already sent and
 * forwards only what's new — that's what makes the handoff dupe-free too.
 */
export function deliverRecordsExactlyOnce(opts: {
  since: number
  diskRecords: AsyncIterable<Record<string, unknown>>
  subscribe: (onRecord: (record: Record<string, unknown>) => void) => () => void
  send: (record: Record<string, unknown>) => void
}): { unsubscribe: () => void; done: Promise<void> } {
  let lastSeqSent = opts.since
  let replaying = true
  const buffered: Record<string, unknown>[] = []
  const gate = (record: Record<string, unknown>): void => {
    const seq = record.seq
    if (typeof seq !== "number" || seq <= lastSeqSent) return
    lastSeqSent = seq
    opts.send(record)
  }
  const unsubscribe = opts.subscribe(record => {
    if (replaying) {
      buffered.push(record)
    } else {
      gate(record)
    }
  })
  const done = (async (): Promise<void> => {
    for await (const rec of opts.diskRecords) {
      gate(rec)
    }
    // Synchronous from here — no `await` between flipping `replaying` and
    // draining `buffered`, so no write can land in the gap between them.
    replaying = false
    for (const rec of buffered) gate(rec)
    buffered.length = 0
  })()
  return { unsubscribe, done }
}

/**
 * AI-SDK v6 "UI message stream" writer — the wire protocol the
 * `/sessions/:id/chat` and `/sessions/chat` routes speak. Same SSE framing
 * `createUIMessageStreamResponse` / `JsonToSseTransformStream` emit
 * (`data: <JSON UIMessageChunk>\n\n`, `x-vercel-ai-ui-message-stream: v1`),
 * but driven here by the daemon's RAW transcript records instead of a model
 * stream. Backlog + live are merged via `deliverRecordsExactlyOnce` (no dupe,
 * no hole); each record is mapped to chunk(s) and written as its own `data:`
 * frame. On a `turn-end` record the stream finalizes (`data: [DONE]\n\n`).
 */
export function startAiUiMessageStream(opts: {
  res: ServerResponse
  since: number
  diskRecords: AsyncIterable<Record<string, unknown>>
  subscribe: (onRecord: (record: Record<string, unknown>) => void) => () => void
  map: (record: AgentprotoRawTranscriptRecord) => UIMessageChunk[]
}): { finalize: () => void; disconnect: () => void; done: Promise<void> } {
  const { res } = opts
  writeSseHead(res, { "x-vercel-ai-ui-message-stream": "v1" })
  // Unblocks `writeHead` (Node buffers it until the first write) so a session
  // with nothing new to replay doesn't hang the client — same `: connected`
  // convention `/events/stream` uses.
  res.write(`: connected\n\n`)
  let finalized = false
  let unsubscribeFn: (() => void) | null = null
  const ping = setInterval(() => {
    try {
      res.write(`: keep-alive\n\n`)
    } catch {
      finalize()
    }
  }, 25_000)
  const unwind = (): void => {
    clearInterval(ping)
    if (unsubscribeFn) {
      unsubscribeFn()
      unsubscribeFn = null
    }
  }
  const finalize = (): void => {
    if (finalized) return
    finalized = true
    try {
      res.write(`data: [DONE]\n\n`)
      res.end()
    } catch {
      // Socket already gone — nothing left to flush.
    }
    unwind()
  }
  const writeChunk = (chunk: UIMessageChunk): void => {
    try {
      res.write(`data: ${JSON.stringify(chunk)}\n\n`)
    } catch {
      finalize()
    }
  }
  const { unsubscribe, done } = deliverRecordsExactlyOnce({
    since: opts.since,
    diskRecords: opts.diskRecords,
    subscribe: opts.subscribe,
    send: record => {
      // The `turn-end` record finalized the response (`res.end()`). The
      // transcript writer can still emit POST-terminal records after it —
      // `runAgentTurn` writes the durable `usage_snapshot` (and possibly a
      // `usage_update`) in its finally block AFTER recording the turn-end
      // (sessions.ts). Those are turn bookkeeping, not part of the assistant
      // message stream, and writing them to the now-ended response would
      // raise ERR_STREAM_WRITE_AFTER_END. Drop them entirely — no map, no
      // write — once the stream is finalized.
      if (finalized) return
      for (const chunk of opts.map(record as unknown as AgentprotoRawTranscriptRecord))
        writeChunk(chunk)
      if (record.kind === "turn-end") finalize()
    },
  })
  unsubscribeFn = unsubscribe
  return { finalize, disconnect: unwind, done }
}

/** Highest `seq` currently on disk for a session's events.jsonl (0 if absent).
 *  Used as the chat stream's `since` edge so a continuation only replays the
 *  records that land AFTER the caller's prompt — never the session's prior
 *  turn history. */
export async function currentTranscriptSeq(id: string): Promise<number> {
  const filePath = sessionEventsPath(id)
  let stream: ReturnType<typeof createReadStream>
  try {
    stream = createReadStream(filePath, { encoding: "utf8" })
    await new Promise<void>((resolve, reject) => {
      stream.once("error", reject)
      stream.once("open", resolve)
    })
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return 0
    throw err
  }
  let last = 0
  const rl = createInterface({ input: stream, crlfDelay: Infinity })
  for await (const line of rl) {
    const trimmed = line.trim()
    if (!trimmed) continue
    try {
      const rec = JSON.parse(trimmed) as Record<string, unknown>
      if (typeof rec.seq === "number") last = rec.seq
    } catch {
      continue
    }
  }
  return last
}

/** Async-iterable of a session's on-disk events.jsonl records with
 *  `seq > since` (seeked via the offset index). Tolerates a
 *  missing file (yields nothing) — unlike /events/stream's 404-on-ENOENT, a
 *  chat against a session with no transcript yet is a live-only stream. */
export async function* transcriptDiskRecords(
  id: string,
  since: number,
): AsyncGenerator<Record<string, unknown>> {
  let records: AsyncGenerator<Record<string, unknown>, void, undefined>
  try {
    records = await openEventRecords(sessionEventsPath(id), since)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return
    throw err
  }
  yield* records
}

/** JSON response compressed per `accept-encoding` (br, then gzip — see
 *  `negotiateContentEncoding`) once the body is big enough to be worth it.
 *  Async zlib so a multi-MB events page doesn't stall the event loop. */
const JSON_COMPRESS_MIN_BYTES = 1024
export async function sendJsonNegotiated(
  req: IncomingMessage,
  res: ServerResponse,
  status: number,
  body: unknown,
  opts: {
    /** Already-serialized `body` (skips a second `JSON.stringify`). */
    serialized?: string
    /** Extra response headers, e.g. `etag`. */
    headers?: Record<string, string>
  } = {},
): Promise<void> {
  const raw = Buffer.from(opts.serialized ?? JSON.stringify(body), "utf8")
  const prior = res.getHeader("vary")
  const priorVary = Array.isArray(prior) ? prior.join(", ") : prior === undefined ? "" : String(prior)
  const vary = /(^|,)\s*accept-encoding\s*(,|$)/i.test(priorVary)
    ? priorVary
    : priorVary
      ? `${priorVary}, accept-encoding`
      : "accept-encoding"
  const headers: Record<string, string> = { ...opts.headers, "content-type": "application/json", vary }
  const coding =
    raw.length >= JSON_COMPRESS_MIN_BYTES
      ? negotiateContentEncoding(req.headers["accept-encoding"])
      : "identity"
  let out = raw
  if (coding === "br") {
    out = await brotliCompressAsync(raw, {
      params: {
        [zlibConstants.BROTLI_PARAM_QUALITY]: 4,
        [zlibConstants.BROTLI_PARAM_SIZE_HINT]: raw.length,
      },
    })
  } else if (coding === "gzip") {
    out = await gzipAsync(raw, { level: 6 })
  }
  if (coding !== "identity") headers["content-encoding"] = coding
  headers["content-length"] = String(out.length)
  res.writeHead(status, headers)
  res.end(out)
}
