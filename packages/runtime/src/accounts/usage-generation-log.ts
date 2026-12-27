/**
 * Reader for durable `kind: "usage_generation"` transcript records — one per
 * model generation, written by `transcript-writer.ts`'s
 * `recordUsageGeneration` whenever an adapter's `readUsage` hands back a
 * harness-native generation row (see `GenerationUsage` in `usage.ts`).
 *
 * The snapshot log (`usage-snapshot-log.ts`) answers "how much, in total"; this
 * one answers "at what rate, one generation at a time". They are deliberately
 * separate: a snapshot is written once per turn and exit, a generation once per
 * completion — dozens to hundreds of times more rows, read for one session at
 * a time rather than streamed across every session of a window.
 *
 * Converges on the same per-id transcript path an agent-cli session uses
 * (`sessionEventsPath`), keeps only the `usage_generation` lines, and dedupes
 * by the harness's own generation id (last row wins — a reader may re-report a
 * generation it saw mid-stream).
 *
 * "Absence is not an error", same convention as `readUsageSnapshots`: a
 * missing or unreadable file returns `[]`, and a malformed line is skipped
 * rather than aborting the read.
 */
import { open } from "node:fs/promises"
import { StringDecoder } from "node:string_decoder"
import { sessionEventsPath } from "../transcripts/transcript-writer.js"
import type { GenerationUsage } from "./usage.js"

/** Bytes per read while streaming the transcript. */
const READ_CHUNK_BYTES = 1024 * 1024
const num = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isFinite(v) ? v : undefined

/** Project one parsed transcript line to a generation, or undefined when the
 *  line is not one (or carries no usable id). */
function project(record: unknown): GenerationUsage | undefined {
  if (!record || typeof record !== "object") return undefined
  const r = record as Record<string, unknown>
  if (r.kind !== "usage_generation") return undefined
  if (typeof r.id !== "string" || r.id.length === 0) return undefined
  const out: GenerationUsage = { id: r.id }
  const startedAtMs = num(r.startedAtMs)
  const finishedAtMs = num(r.finishedAtMs)
  const tokensOut = num(r.tokensOut)
  const reasoningTokens = num(r.reasoningTokens)
  const firstTextAtMs = num(r.firstTextAtMs)
  const lastTextAtMs = num(r.lastTextAtMs)
  const firstReasoningAtMs = num(r.firstReasoningAtMs)
  const lastReasoningAtMs = num(r.lastReasoningAtMs)
  if (startedAtMs !== undefined) out.startedAtMs = startedAtMs
  if (finishedAtMs !== undefined) out.finishedAtMs = finishedAtMs
  if (tokensOut !== undefined) out.tokensOut = tokensOut
  if (reasoningTokens !== undefined) out.reasoningTokens = reasoningTokens
  if (typeof r.outputIncludesReasoning === "boolean") {
    out.outputIncludesReasoning = r.outputIncludesReasoning
  }
  if (firstTextAtMs !== undefined) out.firstTextAtMs = firstTextAtMs
  if (lastTextAtMs !== undefined) out.lastTextAtMs = lastTextAtMs
  if (firstReasoningAtMs !== undefined) out.firstReasoningAtMs = firstReasoningAtMs
  if (lastReasoningAtMs !== undefined) out.lastReasoningAtMs = lastReasoningAtMs
  return out
}

/**
 * Fold a transcript's whole text into generation rows, deduped by id in
 * transcript order. Exported for tests and one-shot callers; the reader below
 * streams through the same projection.
 */
export function parseUsageGenerations(text: string): GenerationUsage[] {
  const byId = new Map<string, GenerationUsage>()
  for (const line of text.split("\n")) {
    const trimmed = line.trim()
    if (!trimmed || !trimmed.includes("usage_generation")) continue
    let record: unknown
    try {
      record = JSON.parse(trimmed)
    } catch {
      continue
    }
    const generation = project(record)
    if (generation !== undefined) byId.set(generation.id, generation)
  }
  return [...byId.values()]
}

/**
 * Every generation recorded for one session, oldest first. Streamed, never
 * read whole: a long session's transcript is large and this runs on every
 * `session_usage` that asks for the distribution.
 */
export async function readUsageGenerations(
  sessionId: string,
  baseDir?: string,
): Promise<GenerationUsage[]> {
  const path = sessionEventsPath(sessionId, baseDir)
  let fh
  try {
    fh = await open(path, "r")
  } catch {
    return []
  }
  const byId = new Map<string, GenerationUsage>()
  try {
    let carry = ""
    // Boundary-safe decoding: a 1 MiB read can split a multi-byte character,
    // and decoding each chunk on its own would turn half of it into U+FFFD
    // before the line is reassembled.
    const decoder = new StringDecoder("utf8")
    const buf = Buffer.alloc(READ_CHUNK_BYTES)
    for (;;) {
      const { bytesRead } = await fh.read(buf, 0, READ_CHUNK_BYTES, null)
      if (bytesRead === 0) break
      const chunk = carry + decoder.write(buf.subarray(0, bytesRead))
      const end = chunk.lastIndexOf("\n")
      // A line still being written: keep it for the next read rather than
      // parsing half a record.
      if (end < 0) {
        carry = chunk
        continue
      }
      carry = chunk.slice(end + 1)
      for (const line of chunk.slice(0, end).split("\n")) {
        if (!line.includes("usage_generation")) continue
        let record: unknown
        try {
          record = JSON.parse(line)
        } catch {
          continue
        }
        const generation = project(record)
        if (generation !== undefined) byId.set(generation.id, generation)
      }
    }
    // A final line without a newline is still a complete record when the
    // writer has flushed and closed; parse it if it is one.
    if (carry.includes("usage_generation")) {
      try {
        const generation = project(JSON.parse(carry))
        if (generation !== undefined) byId.set(generation.id, generation)
      } catch {
        // a torn write — ignore it, the next read sees the finished line
      }
    }
  } catch {
    // A read that fails mid-stream returns what was parsed so far.
  } finally {
    await fh.close().catch(() => {})
  }
  return [...byId.values()]
}
