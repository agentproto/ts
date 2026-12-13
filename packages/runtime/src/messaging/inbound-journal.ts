/**
 * InboundJournal — persisted, rotating journal of every request that hits
 * `/inbound/*`.
 *
 * One JSONL line per request: timestamp, route, delivery id (when the
 * dialect exposes one), status returned, an internal cause code (never a
 * body), who produced an error (`daemon` when our own handler answered 5xx),
 * and latency. The file is written 0600.
 *
 * The journal publishes the time window it covers (`coversSince`). A delivery
 * older than that window is classified `unknown`, never `absent`: a missing
 * line only means something once the journal could have recorded it.
 *
 * Size is bounded by compaction, not by truncating the window: old lines are
 * first reduced to `{ts, id, status}`; the window only moves forward when
 * lines age out of the retention period (or, as a last resort, when even
 * the compacted form no longer fits).
 */

import { agentprotoHome } from "../agentproto-home.js"
import { resolve, dirname } from "node:path"
import { appendFileSync, chmodSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs"

export type InboundErrorOrigin = "daemon" | "caller" | "none"

export interface InboundJournalEntry {
  /** Epoch ms when the request was received. */
  ts: number
  route: string
  /** Delivery id as extracted by the dialect, when there is one. */
  id?: string
  status: number
  /** Internal cause code (e.g. `ok`, `bad_signature`, `handler_exception`). */
  cause: string
  /** `daemon` when our handler answered with an error (5xx). */
  origin: InboundErrorOrigin
  latencyMs: number
  /** Set once the line has been compacted (details dropped). */
  compact?: true
}

export type InboundDeliveryClass = "seen" | "absent" | "unknown"

export interface InboundJournalWindow {
  /** Deliveries received before this instant are not covered by the journal. */
  coversSince: number
  retentionMs: number
  entries: number
}

export interface InboundJournal {
  record(entry: InboundJournalEntry): void
  window(): InboundJournalWindow
  /** `seen` if a line carries this id; otherwise `unknown` when the delivery
   *  predates the covered window, else `absent`. */
  classify(id: string, deliveredAtMs: number): { class: InboundDeliveryClass; entry?: InboundJournalEntry }
  list(): InboundJournalEntry[]
}

/** Default retention. GitHub keeps ~3 days of webhook deliveries; stay above. */
export const INBOUND_JOURNAL_RETENTION_MS = 7 * 24 * 3_600_000
const COMPACT_AFTER_MS = 24 * 3_600_000
const DEFAULT_MAX_BYTES = 8 * 1_024 * 1_024

export const INBOUND_JOURNAL_PATH = (): string =>
  resolve(agentprotoHome(), "inbound-journal.jsonl")

export interface InboundJournalOptions {
  filePath?: string
  retentionMs?: number
  maxBytes?: number
  nowMs?: () => number
  /** false = memory only (tests, persist:false gateways). Default: true when filePath given. */
  persist?: boolean
}

interface MetaLine {
  meta: true
  coversSince: number
}

export function createInboundJournal(opts?: InboundJournalOptions): InboundJournal {
  const filePath = opts?.filePath ?? INBOUND_JOURNAL_PATH()
  const persist = opts?.persist ?? opts?.filePath !== undefined
  const retentionMs = opts?.retentionMs ?? INBOUND_JOURNAL_RETENTION_MS
  const maxBytes = opts?.maxBytes ?? DEFAULT_MAX_BYTES
  const nowMs = opts?.nowMs ?? Date.now

  let entries: InboundJournalEntry[] = []
  let coversSince = nowMs()
  let bytes = 0

  const load = (): void => {
    if (!persist) return
    let raw: string
    try {
      raw = readFileSync(filePath, "utf8")
    } catch {
      return
    }
    bytes = Buffer.byteLength(raw)
    let sawMeta = false
    for (const line of raw.split("\n")) {
      if (!line) continue
      try {
        const parsed = JSON.parse(line) as InboundJournalEntry | MetaLine
        if ((parsed as MetaLine).meta === true) {
          coversSince = (parsed as MetaLine).coversSince
          sawMeta = true
        } else entries.push(parsed as InboundJournalEntry)
      } catch {
        // a torn last line after a crash: skip it
      }
    }
    if (!sawMeta && entries.length > 0) coversSince = Math.min(...entries.map(e => e.ts))
  }

  const rewrite = (): void => {
    if (!persist) return
    try {
      mkdirSync(dirname(filePath), { recursive: true })
      const meta: MetaLine = { meta: true, coversSince }
      const body = [JSON.stringify(meta), ...entries.map(e => JSON.stringify(e))].join("\n") + "\n"
      const tmp = `${filePath}.tmp`
      writeFileSync(tmp, body, { mode: 0o600 })
      renameSync(tmp, filePath)
      chmodSync(filePath, 0o600)
      bytes = Buffer.byteLength(body)
    } catch (err) {
      console.warn(`[inbound-journal] rewrite failed: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  const compact = (): void => {
    const now = nowMs()
    // 1. Age out lines past retention; the covered window moves with them.
    const cutoff = now - retentionMs
    if (entries.some(e => e.ts < cutoff)) {
      entries = entries.filter(e => e.ts >= cutoff)
      coversSince = Math.max(coversSince, cutoff)
    }
    // 2. Drop details of lines older than a day (keep ts, id, status).
    entries = entries.map(e =>
      e.compact || e.ts >= now - COMPACT_AFTER_MS
        ? e
        : { ts: e.ts, route: "", ...(e.id ? { id: e.id } : {}), status: e.status, cause: "", origin: e.origin, latencyMs: 0, compact: true },
    )
    // 3. Last resort: even compacted, still too big. Drop oldest down to a low
    //    watermark (hysteresis, so we don't rewrite on every request) and say
    //    so by moving the window. Driven by the real serialized size.
    const metaBytes = (): number => Buffer.byteLength(JSON.stringify({ meta: true, coversSince })) + 1
    const sizes = entries.map(e => Buffer.byteLength(JSON.stringify(e)) + 1)
    let total = metaBytes() + sizes.reduce((a, b) => a + b, 0)
    let drop = 0
    if (total > maxBytes) {
      const target = Math.floor(maxBytes * 0.8)
      while (drop < entries.length && total > target) total -= sizes[drop++]!
      const last = entries[drop - 1]
      entries = entries.slice(drop)
      if (last) coversSince = Math.max(coversSince, last.ts + 1)
    }
    // Real on-disk size: entries plus the meta header line.
    bytes = sizes.slice(drop).reduce((a, b) => a + b, 0) + metaBytes()
    rewrite()
  }

  load()
  if (persist) compact() // also writes the meta line for a brand-new journal

  return {
    record(entry) {
      entries.push(entry)
      if (!persist) {
        // Same bound in memory: age-out and size compaction, no file.
        bytes += Buffer.byteLength(JSON.stringify(entry)) + 1
        if (bytes > maxBytes) compact()
        return
      }
      try {
        mkdirSync(dirname(filePath), { recursive: true })
        const line = JSON.stringify(entry) + "\n"
        appendFileSync(filePath, line, { mode: 0o600 })
        bytes += Buffer.byteLength(line)
        if (bytes > maxBytes) compact()
      } catch (err) {
        console.warn(`[inbound-journal] append failed: ${err instanceof Error ? err.message : String(err)}`)
      }
    },
    window() {
      return { coversSince, retentionMs, entries: entries.length }
    },
    classify(id, deliveredAtMs) {
      for (let i = entries.length - 1; i >= 0; i--) {
        if (entries[i]!.id === id) return { class: "seen", entry: entries[i]! }
      }
      return { class: deliveredAtMs < coversSince ? "unknown" : "absent" }
    },
    list() {
      return entries.slice()
    },
  }
}

/** Delivery id headers sent by common webhook sources. */
const DELIVERY_ID_HEADERS = ["x-github-delivery", "x-gitlab-event-uuid", "x-delivery-id", "svix-id", "x-request-id"]

export function deliveryIdFromHeaders(
  headers: Record<string, string | string[] | undefined>,
): string | undefined {
  for (const name of DELIVERY_ID_HEADERS) {
    const v = headers[name]
    const s = Array.isArray(v) ? v[0] : v
    if (s) return s.slice(0, 200)
  }
  return undefined
}

export function originForStatus(status: number): InboundErrorOrigin {
  if (status >= 500) return "daemon"
  if (status >= 400) return "caller"
  return "none"
}
