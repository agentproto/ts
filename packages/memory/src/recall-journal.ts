/**
 * AIP-72 section 11 "Journal": `recall/journal.jsonl` at the store root,
 * append only, one JSON object per line. It holds identifiers, times and
 * opaque pointers, never conversation text or item content (rule 41).
 */

import { mkdir, open, readFile } from "node:fs/promises"
import { dirname, join, resolve } from "node:path"
import type { RecallMoment } from "./types.js"

export type RecallEventKind = "served" | "fired" | "reminded" | "retired"
export type RecallCheckMode = "shadow" | "warn" | "enforce"

export interface RecallEvent {
  at: string
  item: string
  event: RecallEventKind
  /** Required on `served` and `fired`. */
  moment?: RecallMoment
  /** Required on `fired`. */
  mode?: RecallCheckMode
  session?: string
  /** An opaque pointer, such as a message id. */
  ref?: string
}

export interface RecallCounts {
  served: number
  fired: number
  reminded: number
  lastRemindedAt?: string
}

const EVENTS: readonly string[] = ["served", "fired", "reminded", "retired"]
const MOMENTS: readonly string[] = ["owner-turn", "outgoing", "spawn"]
const MODES: readonly string[] = ["shadow", "warn", "enforce"]
const DATE_TIME = /^\d{4}-\d\d-\d\d[Tt]\d\d:\d\d:\d\d(\.\d+)?([Zz]|[+-]\d\d:\d\d)$/

export function recallJournalPath(root: string): string {
  return join(root, "recall", "journal.jsonl")
}

/** The event a parsed line records, or null when a required value is missing or invalid. */
function asEvent(value: unknown): RecallEvent | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null
  const v = value as Record<string, unknown>
  const { at, item, event, moment, mode, session, ref } = v
  if (typeof at !== "string" || !DATE_TIME.test(at) || Number.isNaN(Date.parse(at))) return null
  if (typeof item !== "string" || item === "") return null
  if (typeof event !== "string" || !EVENTS.includes(event)) return null
  if ((event === "served" || event === "fired") && !MOMENTS.includes(moment as string)) return null
  if (event === "fired" && !MODES.includes(mode as string)) return null
  return {
    at,
    item,
    event: event as RecallEventKind,
    ...(MOMENTS.includes(moment as string) ? { moment: moment as RecallMoment } : {}),
    ...(MODES.includes(mode as string) ? { mode: mode as RecallCheckMode } : {}),
    ...(typeof session === "string" ? { session } : {}),
    ...(typeof ref === "string" ? { ref } : {}),
  }
}

const tails = new Map<string, Promise<unknown>>()

/**
 * Append one event as one whole line, in a single `O_APPEND` write, first
 * ending a truncated last line. Appends of one process are serialized; two
 * processes can at worst leave an empty line, which a reader skips. Only the
 * fields of the spec are written.
 */
export function appendRecallEvent(root: string, event: RecallEvent): Promise<void> {
  const line = asEvent(event)
  if (!line) return Promise.reject(new Error("recall journal (AIP-72): invalid event"))
  const path = resolve(recallJournalPath(root))
  const run = (tails.get(path) ?? Promise.resolve()).then(async () => {
    await mkdir(dirname(path), { recursive: true })
    const file = await open(path, "a+")
    try {
      const { size } = await file.stat()
      const last = Buffer.alloc(1)
      if (size > 0) await file.read(last, 0, 1, size - 1)
      const lead = size > 0 && last[0] !== 0x0a ? "\n" : ""
      await file.appendFile(`${lead}${JSON.stringify(line)}\n`, "utf8")
    } finally {
      await file.close()
    }
  })
  const settled = run.catch(() => undefined)
  tails.set(path, settled)
  void settled.then(() => {
    if (tails.get(path) === settled) tails.delete(path)
  })
  return run
}

/** Every readable event, in file order. An absent journal is empty. */
export async function readRecallEvents(root: string): Promise<RecallEvent[]> {
  let text: string
  try {
    text = await readFile(recallJournalPath(root), "utf8")
  } catch (err) {
    if ((err as { code?: string }).code === "ENOENT") return []
    throw err
  }
  const events: RecallEvent[] = []
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue
    try {
      const event = asEvent(JSON.parse(line))
      if (event) events.push(event)
    } catch {
      // A truncated or unreadable line is skipped, never fatal.
    }
  }
  return events
}

/** Counts per item id. Two `reminded` lines with the same item and `ref` count once. */
export async function recallStats(root: string, itemId?: string): Promise<Record<string, RecallCounts>> {
  const stats = new Map<string, RecallCounts>()
  const refs = new Set<string>()
  for (const e of await readRecallEvents(root)) {
    if (itemId !== undefined && e.item !== itemId) continue
    if (e.event === "retired") continue
    let counts = stats.get(e.item)
    if (!counts) stats.set(e.item, (counts = { served: 0, fired: 0, reminded: 0 }))
    if (e.event === "reminded") {
      if (e.ref !== undefined) {
        const key = JSON.stringify([e.item, e.ref])
        if (refs.has(key)) continue
        refs.add(key)
      }
      if (!counts.lastRemindedAt || Date.parse(e.at) > Date.parse(counts.lastRemindedAt)) {
        counts.lastRemindedAt = e.at
      }
    }
    counts[e.event]++
  }
  return Object.fromEntries(stats)
}
