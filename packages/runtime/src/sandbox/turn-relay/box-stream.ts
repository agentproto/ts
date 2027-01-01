/**
 * Reading a sandbox box's own transcript (`GET /sessions/:id/events/stream`
 * and its finite `/events` sibling): URL construction, SSE framing, the
 * record → `AgentStreamEvent` mapping, and the one piece of turn
 * identification a relay needs — which record OPENS the turn a prompt
 * started.
 *
 * Split out of `sandbox/agent-session-proxy.ts` for the runtime freeze (that
 * file may not grow); the proxy re-exports nothing, it imports from here.
 */

import type { AgentStreamEvent, SandboxReattachProbe } from "../../sessions/types.js"
import { escapeHumanPrompt } from "../../messaging/session-message.js"

/** Record `kind`s the box's transcript writer produces FROM an adapter's
 *  own stream (`transcript-writer.ts`'s `recordEvent` switch) — the exact
 *  set a local session's `send()` can yield. Other on-disk kinds
 *  (`user-prompt`, `system-prompt`, `tool-call-record`, `usage_snapshot`)
 *  are synthesized by the WRITER itself from other call sites, never by
 *  `send()`, so they're skipped rather than re-yielded here. */
const STREAM_EVENT_RECORD_KINDS = new Set([
  "text-delta",
  "thought",
  "tool-call",
  "tool-result",
  "agent-prompt",
  "mode-changed",
  "permission-resolved",
  "turn-end",
  "notice",
  "error",
  "plan",
  "usage_update",
  "available-commands",
])

/**
 * Best-effort extraction of the prompt text from whatever `sessions.ts`'s
 * `runAgentTurn` hands `AgentSessionLike.send()` — today always either a
 * bare string, or the ACP-style `{type:"text", text}` block `runAgentTurn`
 * wraps a string message into before calling `send()`.
 */
export function extractPromptText(message: unknown): string {
  if (typeof message === "string") return message
  if (message && typeof message === "object" && "text" in message) {
    const text = (message as { text?: unknown }).text
    if (typeof text === "string") return text
  }
  return JSON.stringify(message)
}

/** Build the box daemon's own `GET /sessions/:id/events/stream` URL —
 *  same host:port as `mcpUrl` (the daemon's HTTP server serves both), just
 *  a different path. `since` is the PER-SESSION transcript seq to resume
 *  after — a different cursor space than `currentEventsCursor()`'s
 *  daemon-wide event-bus cursor (that one feeds `session_monitor`, this
 *  one feeds the session's own `events.jsonl`). */
function buildEventsStreamUrl(mcpUrl: string, remoteSessionId: string, since: number): string {
  const url = new URL(mcpUrl)
  url.pathname = `/sessions/${encodeURIComponent(remoteSessionId)}/events/stream`
  url.search = `since=${since}`
  return url.toString()
}

function boxSessionUrl(mcpUrl: string, remoteSessionId: string, suffix: string, search = ""): string {
  const url = new URL(mcpUrl)
  url.pathname = `/sessions/${encodeURIComponent(remoteSessionId)}${suffix}`
  url.search = search
  return url.toString()
}

/** Page size for the finite backlog read in `probeReattach`. */
const PROBE_BACKLOG_LIMIT = 500
const PROBE_TIMEOUT_MS = 10_000

/**
 * Classify the box's session for a re-attaching host. Uses only the box
 * daemon's own read routes (`GET /sessions/:id` for liveness + busy, the
 * finite `GET /sessions/:id/events?since=` for the unseen backlog) — never a
 * prompt. Never throws: any transport failure is `unreachable`.
 */
export async function probeBoxSession(
  mcpUrl: string,
  remoteSessionId: string,
  since: number,
  headers?: Record<string, string>,
): Promise<SandboxReattachProbe> {
  const get = async (url: string): Promise<Response> =>
    fetch(url, { ...(headers ? { headers } : {}), redirect: "manual", signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) })
  try {
    const res = await get(boxSessionUrl(mcpUrl, remoteSessionId, ""))
    if (res.status === 404) return { state: "gone" }
    if (!res.ok) return { state: "unreachable", detail: `GET session returned ${res.status}` }
    const desc = (await res.json()) as { busy?: boolean; status?: string }
    const status = desc.status
    const finished = status === "killed" || status === "exited" || status === "error"
    if (desc.busy === true && !finished) return { state: "busy" }
    const evRes = await get(
      boxSessionUrl(mcpUrl, remoteSessionId, "/events", `since=${since}&limit=${PROBE_BACKLOG_LIMIT}`),
    )
    let backlog = false
    if (evRes.ok) {
      const body = (await evRes.json()) as { events?: Array<Record<string, unknown>> }
      backlog = (body.events ?? []).some(
        r => typeof r.kind === "string" && STREAM_EVENT_RECORD_KINDS.has(r.kind),
      )
    }
    if (finished) return { state: "ended", detail: `box session status "${status}"` }
    return { state: backlog ? "backlog" : "idle" }
  } catch (err) {
    return { state: "unreachable", detail: err instanceof Error ? err.message : String(err) }
  }
}

/**
 * Open the box daemon's structured SSE stream. Throws (caller falls back to
 * `pollAgentOutputFallback`) when the box is unreachable or its daemon
 * predates the route (404) — the ONLY case this proxy degrades on, per the
 * module doc.
 */
export async function openBoxEventStream(
  mcpUrl: string,
  remoteSessionId: string,
  since: number,
  signal: AbortSignal,
  headers?: Record<string, string>,
): Promise<ReadableStream<Uint8Array>> {
  const url = buildEventsStreamUrl(mcpUrl, remoteSessionId, since)
  const res = await fetch(url, { headers: { ...headers, accept: "text/event-stream" }, redirect: "manual", signal })
  if (!res.ok || !res.body) {
    throw new Error(`sandbox proxy: GET ${url} returned ${res.status}`)
  }
  return res.body
}

/**
 * Parse `GET /sessions/:id/events/stream`'s `data: <json>\n\n` frames off
 * an already-open SSE body — same framing the CLI's own SSE consumers
 * parse (`cli/src/commands/sessions.ts`'s dashboard `/events` reader).
 * `:`-prefixed comment lines (the route's `: connected`/`: keep-alive`
 * pings) are not `data:` lines and fall out of the filter naturally.
 */
/** Re-yield `records`, but end quietly (`state.quiet = true`) once `ms` pass
 *  with nothing arriving. Used for a re-attach replay of events the box
 *  produced while the host was down, when the box is NOT mid-turn: the
 *  backlog is finite, so silence means it was fully replayed. */
export async function* endAfterQuiet(
  records: AsyncGenerator<Record<string, unknown>>,
  ms: number,
  state: { quiet: boolean },
): AsyncGenerator<Record<string, unknown>> {
  for (;;) {
    let timer: ReturnType<typeof setTimeout> | undefined
    const next = await Promise.race([
      records.next(),
      new Promise<"quiet">(resolve => {
        timer = setTimeout(() => resolve("quiet"), ms)
      }),
    ])
    clearTimeout(timer)
    if (next === "quiet") {
      state.quiet = true
      void records.return(undefined).catch(() => undefined)
      return
    }
    if (next.done) return
    yield next.value
  }
}

export async function* readSseRecords(
  body: ReadableStream<Uint8Array>,
): AsyncGenerator<Record<string, unknown>> {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buf = ""
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) return
      buf += decoder.decode(value, { stream: true })
      let idx = buf.indexOf("\n\n")
      while (idx !== -1) {
        const frame = buf.slice(0, idx)
        buf = buf.slice(idx + 2)
        for (const line of frame.split("\n")) {
          if (!line.startsWith("data:")) continue
          const payload = line.slice("data:".length).trim()
          if (!payload) continue
          try {
            yield JSON.parse(payload) as Record<string, unknown>
          } catch {
            // Malformed frame — tolerate, same as the CLI's own SSE readers.
          }
        }
        idx = buf.indexOf("\n\n")
      }
    }
  } finally {
    await reader.cancel().catch(() => undefined)
  }
}

/**
 * Map an `events.jsonl` record back onto the `AgentStreamEvent` shape
 * `send()` must yield — the inverse of `transcript-writer.ts`'s
 * `recordEvent`, which writes these records FROM an `AgentStreamEvent` in
 * the first place, so every field beyond the bookkeeping ones
 * (`seq`/`ts`/`sessionId`/the debounce-only `partial` marker) carries over
 * unchanged. Returns `undefined` for record kinds `send()` never yields
 * (`user-prompt`, `system-prompt`, `tool-call-record`, `usage_snapshot` —
 * synthesized by the writer's OTHER methods, not `recordEvent`) or for a
 * malformed/unrecognized record.
 */
export function recordToStreamEvent(record: Record<string, unknown>): AgentStreamEvent | undefined {
  const kind = record.kind
  if (typeof kind !== "string" || !STREAM_EVENT_RECORD_KINDS.has(kind)) return undefined
  const { seq: _seq, ts: _ts, sessionId: _sessionId, partial: _partial, ...rest } = record
  return { ...rest, kind } as AgentStreamEvent
}

/** Record kinds that mark the START of a turn in a box's own transcript: the
 *  box's `runAgentTurn` writes a `user-prompt` for a plain prompt and one
 *  `session-message` per typed envelope, before it hands anything to the
 *  adapter. `recordToStreamEvent` skips both — they are bookkeeping, never
 *  relayed — but they are the only marks that say "a new turn begins here",
 *  which is exactly what identifies the turn a prompt started. */
const TURN_START_RECORD_KINDS = new Set(["user-prompt", "session-message"])

/** Above this length a prompt is compared by containment, not equality: the
 *  box records the ask it actually ran, and a fused batch
 *  (`sessions/queue-batch.ts`) embeds each fused prompt verbatim inside a
 *  composed header. Shorter prompts stay strict so a one-word prompt can't
 *  match by accident. */
const PROMPT_TEXT_MATCH_MIN_CHARS = 24

/** Prompt text as both transcripts spell it: the box escapes a line that
 *  opens with the envelope sentinel (`escapeHumanPrompt`), and a box that
 *  received an already-escaped ask escapes what is left, so unescape before
 *  comparing. Line endings are normalized because an envelope render is
 *  free to differ in `\r\n` handling. */
function normalizePromptText(text: string): string {
  return text
    .replace(/\r\n?/g, "\n")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, "\"")
    .replace(/&#39;/gi, "'")
    .replace(/&amp;/gi, "&")
    .trim()
}

/** Text a turn-start record carries, or `undefined` when it carries none. */
function turnStartText(record: Record<string, unknown>): string | undefined {
  if (record.kind === "user-prompt") return typeof record.text === "string" ? record.text : undefined
  const message = record.message as { text?: unknown } | undefined
  return typeof message?.text === "string" ? message.text : undefined
}

export function isTurnStartRecord(record: Record<string, unknown>): boolean {
  return typeof record.kind === "string" && TURN_START_RECORD_KINDS.has(record.kind)
}

/** Whether `record` opens the turn `promptText` started. */
export function recordStartsPromptTurn(record: Record<string, unknown>, promptText: string): boolean {
  if (!isTurnStartRecord(record)) return false
  const recorded = turnStartText(record)
  // A record with no comparable text (a block-only or hand-written one) says
  // nothing about WHICH turn it opens: taking the first such record is how a
  // stale backlog gets relayed as the prompt's answer, the bug this relay
  // exists to prevent. Skip it with the rest of the backlog — the prompt's own
  // mark carries its text and identifies itself. The cost, when a box really
  // writes its own turn-start without text, is a turn that relays nothing and
  // is retried, which is the failure we prefer over answering with someone
  // else's work.
  if (recorded === undefined) return false
  const want = normalizePromptText(promptText)
  const got = normalizePromptText(recorded)
  if (got === want || got === normalizePromptText(escapeHumanPrompt(promptText))) return true
  // The two sides legitimately differ around the ask: the host prepends the
  // spawn system preamble and appends the inbox digest, a fused batch embeds
  // the ask inside a composed header, and a typed-message turn carries the
  // sentinel wrapping. Containment covers all of them, but only when BOTH
  // sides carry enough text to be evidence: "go" is contained in almost any
  // sentence — and contains almost any short word — so a short side proves
  // nothing and must match by equality alone (above).
  if (want.length < PROMPT_TEXT_MATCH_MIN_CHARS || got.length < PROMPT_TEXT_MATCH_MIN_CHARS) {
    return false
  }
  return got.includes(want) || want.includes(got)
}

