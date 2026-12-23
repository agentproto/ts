/**
 * The report a settled tool job sends its caller (docs/design/tool-call-detach.md,
 * section 2.5): a pure text builder, a merge function for the prompt queue,
 * and a per-session batcher that holds reports while the session awaits the
 * answer to a structured question. Delivery goes only through the injected
 * {@link ReportDeliveryPort}.
 */

import {
  REPORT_BATCH_WINDOW_MS,
  TOOL_JOB_SOURCE_PREFIX,
  type ReportDeliveryPort,
  type ToolJob,
} from "./types.js"

/** Characters of the result shown in a report. */
export const REPORT_RESULT_MAX_CHARS = 2_000

const STATUS_WORD: Record<string, string> = {
  done: "completed",
  failed: "failed",
  cancelled: "cancelled",
  "timed-out": "timed out",
}

/** `3 min 12 s`, `12 s`, `1 h 02 min`. */
export function formatDuration(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1_000))
  const h = Math.floor(total / 3_600)
  const m = Math.floor((total % 3_600) / 60)
  const s = total % 60
  if (h > 0) return `${h} h ${String(m).padStart(2, "0")} min`
  if (m > 0) return `${m} min ${s} s`
  return `${s} s`
}

/** An MCP CallToolResult: `{ content: [{ type, text }], isError? }`. */
function mcpTextOf(result: unknown): { text: string; isError: boolean } | undefined {
  if (typeof result !== "object" || result === null) return undefined
  const content = (result as { content?: unknown }).content
  if (!Array.isArray(content)) return undefined
  const texts = content
    .filter((p): p is { type: "text"; text: string } => typeof p === "object" && p !== null && (p as { type?: unknown }).type === "text" && typeof (p as { text?: unknown }).text === "string")
    .map(p => p.text)
  if (texts.length === 0) return undefined
  return { text: texts.join("\n"), isError: (result as { isError?: unknown }).isError === true }
}

/** `isError: true` on an MCP CallToolResult, whatever its content holds. */
function isErrorResult(result: unknown): boolean {
  return typeof result === "object" && result !== null && (result as { isError?: unknown }).isError === true
}

function resultText(result: unknown): string {
  if (result === undefined) return ""
  if (typeof result === "string") return result
  const mcp = mcpTextOf(result)
  if (mcp) return mcp.text
  try {
    return JSON.stringify(result) ?? ""
  } catch {
    return String(result)
  }
}

/** The report block of one settled job. */
export function buildReportBlock(job: ToolJob): string {
  const word = STATUS_WORD[job.status] ?? job.status
  const label = job.label && job.label !== job.tool ? ` (${job.label})` : ""
  const started = Date.parse(job.startedAt)
  const ended = job.endedAt ? Date.parse(job.endedAt) : Date.now()
  const duration = Number.isFinite(started) && Number.isFinite(ended) ? `, ${formatDuration(ended - started)}` : ""
  const withError = job.status === "done" && isErrorResult(job.result)
  const lines = [`[tool job ${job.id} ${word}${withError ? " with an error" : ""}] ${job.tool}${label}${duration}.`]
  if (job.status === "done") {
    const text = resultText(job.result)
    if (text === "") {
      lines.push("The tool returned no result.")
    } else if (text.length > REPORT_RESULT_MAX_CHARS) {
      lines.push(withError ? "Error result (first 2 000 characters):" : "Result (first 2 000 characters):", text.slice(0, REPORT_RESULT_MAX_CHARS))
    } else {
      lines.push(withError ? "Error result:" : "Result:", text)
    }
  } else {
    const reason = job.failureReason === "host-restart" ? "the daemon restarted while it was running" : undefined
    const detail = [job.error, reason].filter((x): x is string => typeof x === "string" && x !== "").join(" ")
    lines.push(`Error: ${(detail || job.status).slice(0, REPORT_RESULT_MAX_CHARS)}`)
  }
  const ui = (job.result as { _meta?: { ui?: unknown } } | null | undefined)?._meta?.ui
  if (job.status === "done" && ui !== undefined && ui !== null) {
    lines.push("The result carries a UI resource; the panel is not rendered here. Read it with tool_job_get.")
  }
  if (job.resultTruncated) lines.push("The stored result was too large and was cut; tool_job_get returns its first part.")
  lines.push(`Full result: tool_job_get ${JSON.stringify({ jobId: job.id })}`)
  return lines.join("\n")
}

/** Concatenate the blocks of a batch. */
export function buildReportText(jobs: readonly ToolJob[]): string {
  return jobs.map(buildReportBlock).join("\n\n")
}

/**
 * `merge` of a delivery: a batch arriving while an earlier one waits under the
 * same coalesce key keeps both. A block already in the waiting text is not
 * repeated.
 */
export function mergeReportText(existingText: string | undefined, incomingText: string): string {
  if (!existingText) return incomingText
  if (existingText.includes(incomingText)) return existingText
  return `${existingText}\n\n${incomingText}`
}

export interface ReportBatcherOptions {
  port: ReportDeliveryPort
  /** Batch window in ms. Default {@link REPORT_BATCH_WINDOW_MS}. */
  windowMs?: number
  /** Backstop: a held batch is re-checked this often (ms), so a missed
   *  "question resolved" event can never hold a report forever. Default 5 000. */
  holdRecheckMs?: number
  /** A failed delivery is retried once after this delay (ms) before `onError` is called. Default 10 000; 0 disables. */
  retryMs?: number
  /** Called when a delivery failed (after the retry); the batch is then dropped. */
  onError?: (sessionId: string, err: unknown, jobs: readonly ToolJob[]) => void
}

export interface ReportBatcher {
  /** Queue the report of a settled job for its caller. */
  add(job: ToolJob): void
  /** Sessions holding or batching reports (tests, introspection). */
  pending(): string[]
  /** Forget the reports waiting for one session (it was killed). */
  drop(sessionId: string): void
  /**
   * The session was superseded: its waiting reports (a window still open, held for a question, a retry,
   * or a delivery in flight) now belong to the successor. Returns the ids of those jobs, so the registry
   * can hand their records over too.
   */
  move(fromSessionId: string, toSessionId: string): string[]
  /** Cancel timers and unsubscribe. Held reports are dropped. */
  dispose(): void
}

interface Batch {
  jobs: ToolJob[]
  timer?: ReturnType<typeof setTimeout>
  /** The window elapsed while a question was pending: waiting for its answer. */
  held: boolean
  /** Failed deliveries of this batch so far: one retry, then `onError`. */
  attempt: number
}

export function createReportBatcher(opts: ReportBatcherOptions): ReportBatcher {
  const windowMs = opts.windowMs ?? REPORT_BATCH_WINDOW_MS
  const batches = new Map<string, Batch>()
  const recheckMs = opts.holdRecheckMs ?? 5_000
  /** Bumped by `drop` while a delivery of that session is in flight: a delivery that fails after its
   *  session was dropped is not retried. Entries exist only while a delivery is in flight. */
  const generations = new Map<string, number>()
  const inflight = new Map<string, number>()
  /** The jobs of the deliveries in flight, per session (only while they are). */
  const inflightJobs = new Map<string, Set<ToolJob>>()
  /** Where a session was moved while a delivery of it was in flight: a failure retries there. */
  const redirects = new Map<string, string>()
  const generation = (sessionId: string): number => generations.get(sessionId) ?? 0
  let disposed = false
  let recheck: ReturnType<typeof setInterval> | undefined
  const stopRecheck = (): void => {
    if (recheck) clearInterval(recheck)
    recheck = undefined
  }
  const startRecheck = (): void => {
    if (recheck) return
    recheck = setInterval(() => {
      const held = [...batches.entries()].filter(([, b]) => b.held).map(([id]) => id)
      if (held.length === 0) return stopRecheck()
      for (const id of held) send(id)
    }, recheckMs)
    recheck.unref?.()
  }

  const send = (sessionId: string): void => {
    const batch = batches.get(sessionId)
    if (!batch || batch.jobs.length === 0) return
    if (opts.port.hasPendingQuestion(sessionId)) {
      batch.held = true
      startRecheck()
      return
    }
    batches.delete(sessionId)
    if (batch.timer) clearTimeout(batch.timer)
    const last = batch.jobs[batch.jobs.length - 1]!
    const text = buildReportText(batch.jobs)
    const deliver = (): Promise<void> =>
      opts.port.deliver(sessionId, text, {
        source: `${TOOL_JOB_SOURCE_PREFIX}${last.id}`,
        coalesceKey: `${TOOL_JOB_SOURCE_PREFIX}${sessionId}`,
        queue: true,
        merge: mergeReportText,
      })
    const retryMs = opts.retryMs ?? 10_000
    const gen = generation(sessionId)
    inflight.set(sessionId, (inflight.get(sessionId) ?? 0) + 1)
    const flying = inflightJobs.get(sessionId) ?? new Set<ToolJob>()
    for (const j of batch.jobs) flying.add(j)
    inflightJobs.set(sessionId, flying)
    const landed = (): void => {
      const n = (inflight.get(sessionId) ?? 1) - 1
      for (const j of batch.jobs) flying.delete(j)
      if (n > 0) inflight.set(sessionId, n)
      else {
        inflight.delete(sessionId)
        generations.delete(sessionId)
        inflightJobs.delete(sessionId)
        redirects.delete(sessionId)
      }
    }
    void deliver().then(landed, err => {
      const dropped = generation(sessionId) !== gen
      // The session may have been superseded while the delivery was in flight: retry on its successor.
      const dest = redirects.get(sessionId) ?? sessionId
      landed()
      if (dropped) return
      if (batch.attempt >= 1 || retryMs <= 0 || disposed) return opts.onError?.(dest, err, batch.jobs)
      // Back through the normal batch path: the retry waits for a pending question like any report,
      // and `drop(sessionId)` cancels it with the rest of that session's batch.
      const again = batches.get(dest) ?? { jobs: [], held: false, attempt: 1 }
      again.jobs.unshift(...batch.jobs)
      again.attempt = 1
      batches.set(dest, again)
      if (!again.held && !again.timer) arm(dest, again, retryMs)
    })
  }

  const arm = (sessionId: string, batch: Batch, ms: number): void => {
    batch.timer = setTimeout(() => {
      const b = batches.get(sessionId)
      if (b) b.timer = undefined
      send(sessionId)
    }, ms)
    // Never keep the daemon alive for a report window.
    batch.timer.unref?.()
  }

  const unsubscribe = opts.port.onQuestionResolved(sessionId => {
    const batch = batches.get(sessionId)
    if (batch?.held) send(sessionId)
  })

  return {
    add(job) {
      const sessionId = job.callerSessionId
      let batch = batches.get(sessionId)
      if (!batch) {
        batch = { jobs: [], held: false, attempt: 0 }
        batches.set(sessionId, batch)
      }
      batch.jobs.push(job)
      if (!batch.timer && !batch.held) arm(sessionId, batch, windowMs)
    },
    pending: () => [...batches.keys()],
    drop(sessionId) {
      const b = batches.get(sessionId)
      if (b?.timer) clearTimeout(b.timer)
      batches.delete(sessionId)
      if (inflight.has(sessionId)) generations.set(sessionId, generation(sessionId) + 1)
    },
    move(fromSessionId, toSessionId) {
      if (fromSessionId === toSessionId) return []
      const ids: string[] = []
      const flying = inflightJobs.get(fromSessionId)
      if (flying && flying.size > 0) {
        for (const j of flying) ids.push(j.id)
        redirects.set(fromSessionId, toSessionId)
      }
      const batch = batches.get(fromSessionId)
      if (!batch) return ids
      if (batch.timer) clearTimeout(batch.timer)
      batch.timer = undefined
      batches.delete(fromSessionId)
      for (const j of batch.jobs) ids.push(j.id)
      const target = batches.get(toSessionId)
      const merged: Batch = target ?? { jobs: [], held: false, attempt: 0 }
      // The old reports come first: they settled first.
      merged.jobs.unshift(...batch.jobs)
      merged.held = merged.held || batch.held
      merged.attempt = Math.max(merged.attempt, batch.attempt)
      batches.set(toSessionId, merged)
      // A held batch is re-checked by the backstop and the question hook; an open window is re-armed.
      if (merged.held) startRecheck()
      else if (!merged.timer) arm(toSessionId, merged, windowMs)
      return ids
    },
    dispose() {
      disposed = true
      unsubscribe()
      stopRecheck()
      for (const b of batches.values()) if (b.timer) clearTimeout(b.timer)
      batches.clear()
    },
  }
}
