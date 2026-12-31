/**
 * Per-session structured event capture — one append-only JSONL file per
 * agent-cli session, written at the same tap point where `projectEvent`
 * (sessions.ts) flattens `StreamEvent`s into the ANSI ring buffer, but
 * BEFORE that flattening happens. Gives agentproto the Claude-Code
 * property: a daemon-owned structured transcript that survives a daemon
 * restart (the ring buffer doesn't) and that any frontend can render,
 * not just the two adapters `transcript-export.ts` knows how to re-read
 * from their own native stores.
 *
 * File layout: `~/.agentproto/sessions/<sessionId>/events.jsonl` (the
 * root is overridable via the daemon config's `sessions.eventsDir` — see
 * `setDefaultSessionsBaseDir`), one JSON object per line: `{seq, ts, kind, ...fields}`.
 *
 * PTY (`terminal`) and `command` sessions never call into this writer —
 * they have no structured event source (see report-transcript-
 * architecture.md finding C.17), so this module is only ever driven from
 * `agent-cli` sessions' `runAgentTurn`.
 */

import { agentprotoHome, expandHomePath } from "../agentproto-home.js"
import { createHash } from "node:crypto"
import {
  createWriteStream,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  type WriteStream,
} from "node:fs"
import { homedir } from "node:os"
import { isAbsolute, join } from "node:path"
import type { SessionMessageSentRecord, SessionObserver } from "../sessions/observer.js"
import type { SessionMessage } from "../messaging/session-message.js"
import type { AgentStreamEvent } from "../sessions/types.js"
import { extractCommandArgs } from "../tools/tool-call-record.js"
import { detectShellPrCreate, detectShellWorkflowDispatch } from "../git/provenance.js"
import { pickUsageDetail, type GenerationUsage, type SessionUsage } from "../accounts/usage.js"
import { ensurePrivateFileModeSync } from "../durable-file.js"
import { appendUsageJournal } from "../accounts/usage-journal.js"
import type { SessionDescriptor } from "../sessions/descriptor.js"
import type { McpAppToolCallRecord } from "../mcp/apps-host.js"

/** Debounce window for flushing a buffered text-delta/thought fragment
 *  that hasn't hit a newline yet. Keeps a long no-newline stream from
 *  sitting in memory indefinitely without also spamming one record per
 *  token — mirrors the "coalesce, don't spam" rule `projectEvent`
 *  already applies to the ring buffer, just with a disk-durability
 *  angle added. */
const DEBOUNCE_MS = 250

/** The one default root every per-session transcript directory resolves
 *  against. Overridable so tests (and the daemon's `sessions.eventsDir`
 *  config key) can redirect writes away from the real home directory
 *  instead of mocking `node:os`. Explicit `baseDir` arguments (tests,
 *  the registry's `transcriptDir` option) always win over this. */
let defaultSessionsBaseDir: string | undefined

/** Point the no-`baseDir` path resolution at `dir`. Called once at daemon
 *  boot from the loaded config (`sessions.eventsDir`); `undefined` restores
 *  the hardcoded `~/.agentproto/sessions` default. Relative paths are
 *  resolved against the home directory. */
export function setDefaultSessionsBaseDir(dir: string | undefined): void {
  if (!dir) {
    defaultSessionsBaseDir = undefined
    return
  }
  const expanded = expandHomePath(dir)
  defaultSessionsBaseDir = isAbsolute(expanded) ? expanded : join(homedir(), expanded)
}

/** The effective default base dir — the configured one, or the hardcoded
 *  `~/.agentproto/sessions`. */
export function defaultTranscriptBaseDir(): string {
  return defaultSessionsBaseDir ?? join(agentprotoHome(), "sessions")
}

export function sessionTranscriptDir(sessionId: string, baseDir?: string): string {
  return join(baseDir ?? defaultTranscriptBaseDir(), sessionId)
}

/** Longest message body kept on a `session-message-sent` record, in UTF-16
 *  code units. Longer bodies are cut and flagged `textTruncated`. */
export const SENT_MESSAGE_TEXT_MAX = 4000

/** `text` (and `textTruncated` when cut) for a sent record; nothing for an
 *  absent or empty body. A cut never splits a surrogate pair. */
export function boundSentText(text: string | undefined): { text?: string; textTruncated?: true } {
  if (!text) return {}
  if (text.length <= SENT_MESSAGE_TEXT_MAX) return { text }
  let end = SENT_MESSAGE_TEXT_MAX
  const last = text.charCodeAt(end - 1)
  if (last >= 0xd800 && last <= 0xdbff) end -= 1
  return { text: text.slice(0, end), textTruncated: true }
}

export function sessionEventsPath(sessionId: string, baseDir?: string): string {
  return join(sessionTranscriptDir(sessionId, baseDir), "events.jsonl")
}

export function sessionAttachmentsDir(sessionId: string, baseDir?: string): string {
  return join(sessionTranscriptDir(sessionId, baseDir), "attachments")
}

/**
 * One content-addressed attachment materialized from an inline-bytes
 * content block (a pasted image, a document sent as base64 rather than a
 * `POST /files/upload` path reference). Deliberately mirrors AIP-58's
 * `ArtifactEntry` (`packages/workflow-runtime/src/types.ts`) field-for-field
 * — `path` here is relative to the SESSION dir the same way `ArtifactEntry.
 * path` is relative to the run dir — so a later "promote this attachment to
 * an artifact" step is a metadata copy, never a data migration.
 */
export interface AttachmentEntry {
  /** Caller-supplied name when the block carried one, else the content-
   *  addressed filename — the same value as the last path segment of `path`. */
  key: string
  /** `"attachments/<sha256>.<ext>"`, relative to `sessionTranscriptDir`. */
  path: string
  sha256: string
  size: number
  contentType?: string
  /** Display name for the UI (file chip / image alt text) — the block's own
   *  name/filename/uri when present, else the same value as `key`. */
  name: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null
}

/** Extensions this daemon actually sees on attachments — covers the ACP
 *  image wire shapes and common document types a print-arm/path-reference
 *  fallback wouldn't otherwise route through here. Unknown mime types fall
 *  back to `bin` rather than guessing. */
const EXTENSION_BY_MIME_TYPE: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
  "image/svg+xml": "svg",
  "application/pdf": "pdf",
  "text/plain": "txt",
  "text/csv": "csv",
  "text/markdown": "md",
  "application/json": "json",
}

/** Reverse of `EXTENSION_BY_MIME_TYPE`, for serving a materialized attachment
 *  back with a correct `Content-Type` (`GET /sessions/:id/attachments/:file`
 *  in http-server.ts) — the extension is all that's on disk, the mime type
 *  it was written with isn't persisted separately. */
export function mimeTypeForExtension(ext: string): string {
  for (const [mimeType, candidateExt] of Object.entries(EXTENSION_BY_MIME_TYPE)) {
    if (candidateExt === ext) return mimeType
  }
  return "application/octet-stream"
}

function extensionFor(mimeType: string | undefined, name: string | undefined): string {
  const dot = name?.lastIndexOf(".") ?? -1
  if (name && dot > 0 && dot < name.length - 1) {
    return name.slice(dot + 1).toLowerCase().slice(0, 10)
  }
  if (mimeType && EXTENSION_BY_MIME_TYPE[mimeType]) return EXTENSION_BY_MIME_TYPE[mimeType]
  return "bin"
}

/** Inline-bytes payload recovered from a content block, or `undefined` when
 *  the block carries no bytes of its own (a text block, or a path/uri
 *  reference with nothing to materialize). Recognizes the two inline-bytes
 *  shapes this codebase actually produces:
 *   - `{type:"image", data, mimeType, name?}` — the ACP wire shape (see
 *     CLAUDE-CODE.md, opencode's adapter) hosts send a pasted image as.
 *   - `{type:"resource", resource:{blob, mimeType, uri?}}` — MCP's embedded-
 *     resource shape, for a document sent as bytes rather than a
 *     `POST /files/upload` path reference. */
function extractInlineBytes(
  block: Record<string, unknown>,
): { data: string; mimeType?: string; name?: string } | undefined {
  if (typeof block.data === "string" && block.data.length > 0) {
    const name =
      typeof block.name === "string"
        ? block.name
        : typeof block.filename === "string"
          ? block.filename
          : undefined
    return {
      data: block.data,
      mimeType: typeof block.mimeType === "string" ? block.mimeType : undefined,
      name,
    }
  }
  const resource = isRecord(block.resource) ? block.resource : undefined
  if (resource && typeof resource.blob === "string" && resource.blob.length > 0) {
    const uri = typeof resource.uri === "string" ? resource.uri : undefined
    return {
      data: resource.blob,
      mimeType: typeof resource.mimeType === "string" ? resource.mimeType : undefined,
      name: uri?.split("/").pop(),
    }
  }
  return undefined
}

/** Writes an inline-bytes attachment to this session's content-addressed
 *  attachment store (`<sessionDir>/attachments/<sha256>.<ext>`) and returns
 *  its metadata. Content-addressed so re-sending the same bytes (a retry, a
 *  quoted-back image) reuses the existing file instead of duplicating it.
 *  Returns `undefined` on a decode/write failure — the caller falls back to
 *  keeping the block's raw shape in the transcript rather than losing the
 *  reference entirely (recording must never throw and fail the turn). */
function materializeAttachment(
  sessionId: string,
  baseDir: string | undefined,
  inline: { data: string; mimeType?: string; name?: string },
): AttachmentEntry | undefined {
  try {
    const bytes = Buffer.from(inline.data, "base64")
    const sha256 = createHash("sha256").update(bytes).digest("hex")
    const ext = extensionFor(inline.mimeType, inline.name)
    const filename = `${sha256}.${ext}`
    const dir = sessionAttachmentsDir(sessionId, baseDir)
    const absPath = join(dir, filename)
    if (!existsSync(absPath)) {
      mkdirSync(dir, { recursive: true })
      writeFileSync(absPath, bytes)
    }
    return {
      key: inline.name ?? filename,
      path: join("attachments", filename),
      sha256,
      size: bytes.length,
      ...(inline.mimeType ? { contentType: inline.mimeType } : {}),
      name: inline.name ?? filename,
    }
  } catch (err) {
    console.warn(
      `[transcript-writer] materializeAttachment: failed to write attachment for session ` +
        `${sessionId}: ${err instanceof Error ? err.message : String(err)}`,
    )
    return undefined
  }
}

/** Highest `seq` already durably on disk for a session, or 0 when the file
 *  is absent/empty. A fresh writer instance (e.g. after a daemon restart)
 *  opens the existing events.jsonl in append mode, so its first record must
 *  continue from this cursor rather than restarting at 1 — otherwise a
 *  restart mid-session emits duplicate seq numbers and any `since`-based
 *  reader (GET /sessions/:id/events) silently drops the post-restart tail.
 *  Records are written in ascending `seq`, so the max is on the last valid
 *  line, but a truncated/partial final line is tolerated by scanning every
 *  parseable line rather than trusting the tail. */
function highestSeqOnDisk(path: string): number {
  let raw: string
  try {
    raw = readFileSync(path, "utf8")
  } catch {
    // ENOENT (fresh session) or any read error — start from 0.
    return 0
  }
  let max = 0
  for (const line of raw.split("\n")) {
    const trimmed = line.trim()
    if (!trimmed) continue
    try {
      const rec = JSON.parse(trimmed) as { seq?: unknown }
      if (typeof rec.seq === "number" && rec.seq > max) max = rec.seq
    } catch {
      // Ignore a malformed/partial line (e.g. a torn final write).
    }
  }
  return max
}

export interface TranscriptWriter extends SessionObserver {
  /** Record the outgoing message for a new turn. Not an ACP `StreamEvent`
   *  kind (ACP's own "agent-prompt" means the agent asking the human a
   *  question, the opposite direction) — recorded under its own
   *  "user-prompt" kind so turns stay reconstructable without overloading
   *  that name. `opts.source` (provenance, e.g. `agent:<sessionId>` for a
   *  supervisor-injected prompt) rides onto the record's `source` field.
   *
   *  `opts.system`, when present, is the daemon-composed SYSTEM slice of
   *  `message` (role disposition + AGENTS.md + lineage — the preamble the
   *  daemon prepended to a spawned child's prompt, which the ADAPTER still
   *  receives as one string). It is recorded as its own `system-prompt`
   *  record AHEAD of the `user-prompt`, and that user-prompt carries only
   *  the CALLER's own ask (the preamble stripped) — so viewers can fold
   *  the synthesized text instead of showing it as a user bubble. Recording-
   *  only; never alters what the adapter receives or how the turn runs.
   *
   *  When `message` is a content block or block array (a multimodal turn),
   *  the record's `text` field carries only its text blocks joined by "\n"
   *  (never a JSON dump); the full blocks ride on a `blocks` field, with any
   *  inline-bytes block (a pasted image) materialized to this session's
   *  content-addressed attachment store and swapped for a lightweight
   *  `{attachmentKey, attachmentPath}` reference — see `materializeAttachment`
   *  — so events.jsonl never carries raw base64. Materialized attachments
   *  also collect onto a top-level `attachments` field (`AttachmentEntry[]`). */
  recordPrompt(
    sessionId: string,
    message: unknown,
    opts?: { source?: string; system?: string; messages?: readonly SessionMessage[]; userPrompt?: unknown; via?: string }
  ): void
  /** Sender-side `session-message-sent` record — see SessionObserver. */
  recordSessionMessageSent(sessionId: string, record: SessionMessageSentRecord): void
  /** Standalone `session-message` record (a message surfaced outside a turn
   *  prompt, e.g. as an `inbox_wait` result) — see SessionObserver. */
  recordSessionMessage(sessionId: string, message: SessionMessage): void
  /** Record one structured stream event, ahead of `projectEvent`'s
   *  flattening. Coalesces consecutive text-delta/thought chunks the same
   *  way the ring buffer does. */
  recordEvent(sessionId: string, evt: AgentStreamEvent): void
  /** BOOTSTRAP P7b — append PRE-SHAPED mirror records (from
   *  `device-mirror.ts`) verbatim, each already carrying its own `kind`,
   *  `origin: "device"`, `hostSeq`, and `sourceRef`. Bypasses `recordEvent`'s
   *  kind-specific logic and coalescing entirely: a mirrored replay must be
   *  recorded exactly as it was computed. Still stamps the controller-local
   *  `seq`/`ts` ordering fields and notifies live subscribers, same as any
   *  write. A no-op for an empty list. */
  recordMirrorEvents(
    sessionId: string,
    records: readonly Record<string, unknown>[],
  ): void
  /** Record a durable `usage_snapshot` recap at a turn boundary or on
   *  session exit — the cumulative cost/token/context view resolved by
   *  `deriveSessionUsage`. Distinct from the high-frequency `usage_update`
   *  stream: this is the aggregable turn-boundary durable record, so a
   *  daemon restart doesn't lose the session's accumulated usage. */
  /** The optional descriptor supplies the attribution the usage JOURNAL copies
   *  (parent, depth, account, harness, workspace) — the transcript line itself
   *  does not carry it. Omit it and the journal record simply has fewer fields;
   *  nothing is guessed. */
  recordUsageSnapshot(sessionId: string, usage: SessionUsage, descriptor?: SessionDescriptor): void
  /** Record a `tools/call` an MCP App iframe made through the daemon
   *  (`mcp_app_tool_call`, mcp/apps-host.ts) — a side-channel call the
   *  model didn't make, so it gets its own `kind: "mcp_app_tool_call"`
   *  record ("called from app UI") rather than a harness `tool-call`.
   *  Carries no args and no result. */
  recordMcpAppToolCall(sessionId: string, record: McpAppToolCallRecord): void
  /** Flush buffers and close the session's append stream. Safe to call
   *  more than once (subsequent calls are no-ops) and safe to call for a
   *  session that never wrote anything (also a no-op). Production call
   *  sites treat this as fire-and-forget (same as `agentSession.close()`);
   *  the returned promise exists so tests can await the on-disk flush. */
  close(sessionId: string): Promise<void>
  /** Close every open session stream — called from the registry's
   *  synchronous shutdown path (fire-and-forget there too). */
  closeAll(): Promise<void>
  /** Subscribe to every record as it's written for one session — the
   *  live-push half of `GET /sessions/:id/events/stream`'s replay-then-
   *  subscribe handoff (http-server.ts). Delivers the exact object shape
   *  written to disk (`{seq, ts, kind, ...}`, pre-JSON.stringify), so a
   *  consumer already reducing the poll route's `events` array can reduce
   *  this stream with identical logic. No backfill here — history is a
   *  file read the caller does itself; this only wires the live tap.
   *  Notification happens synchronously, in the same call that appends the
   *  record, so a caller that subscribes before doing its own disk read is
   *  guaranteed to observe (via this callback) every record from that
   *  point on, even ones the read might otherwise race. Returns an
   *  unsubscribe fn; safe to call more than once. */
  subscribe(sessionId: string, onRecord: (record: Record<string, unknown>) => void): () => void
}

interface WriterState {
  stream: WriteStream
  seq: number
  textBuf: string
  thoughtBuf: string
  textDebounce: ReturnType<typeof setTimeout> | null
  thoughtDebounce: ReturnType<typeof setTimeout> | null
  /**
   * Latest un-written tool-call ENRICHMENT per toolCallId — the same
   * coalescing textBuf/thoughtBuf do, for the same reason.
   *
   * An ACP agent streams a tool's `rawInput` as the model types it, so one
   * call arrives as a run of growing updates:
   *   {} → {adapter} → {adapter,cwd} → {adapter,cwd,role} → {…,prompt} → …
   * Writing each would put six records on disk for one `agent_start`, and
   * only the last is true. They're superseding snapshots, not increments:
   * keep the newest and write it once, when something else needs ordering
   * around it (see flushBuffers).
   */
  toolUpdates: Map<string, Record<string, unknown>>
  /** Fingerprint of the row last written per generation id. The reader that
   *  supplies them polls its harness journal every few seconds, so it
   *  re-reports what it already handed over — but it also reports a generation
   *  once when it opens and again when it closes, and the closed row (final
   *  boundaries, final tokens) is the one that must land. Dedupe is therefore
   *  on content: identical rows write nothing, a changed one is appended and
   *  the last row wins on read. */
  generationRows?: Map<string, string>
  /**
   * Latest known {toolName, arguments} + announce time per in-flight
   * toolCallId, kept across BOTH the announcement and any enrichment
   * updates (not just the held/coalesced ones above) — the "tool-result"
   * handler consumes this to emit ONE normalized `tool-call-record` line
   * (see tool-call-record.ts) per finished call, since a bare "tool-result"
   * event carries neither the tool's name nor its input.
   */
  toolCallMeta: Map<string, { toolName: string; arguments: unknown; startedAt: number }>
}

export function createTranscriptWriter(opts?: {
  baseDir?: string
  /** Fired the moment a successful shell `gh pr create` result is seen, i.e.
   *  mid-turn — the registry uses it to record the PR (and so arm the
   *  sentinel auto-link) without waiting for the turn-end reconciler. */
  onPrCreated?: (sessionId: string, pr: { url: string; number: number }) => void
  /** Fired when a successful shell `gh workflow run` result is seen. `repo` is
   *  set only when the command named one (`-R owner/name`). */
  onWorkflowDispatched?: (sessionId: string, dispatch: { repo?: string }) => void
}): TranscriptWriter {
  const baseDir = opts?.baseDir
  const states = new Map<string, WriterState>()
  const listeners = new Map<string, Set<(record: Record<string, unknown>) => void>>()
  // Set by closeAll() (the registry shutdown path): once the daemon has closed
  // every stream, a turn loop still unwinding must not recreate a session
  // directory or reopen an events.jsonl after teardown. Unlike close(id),
  // which is also used mid-life (crash notice, context hard-stop) where a
  // later record legitimately reopens the stream, closeAll() is final.
  let sealed = false

  const getState = (sessionId: string): WriterState => {
    const existing = states.get(sessionId)
    if (existing) return existing
    mkdirSync(sessionTranscriptDir(sessionId, baseDir), { recursive: true })
    const eventsPath = sessionEventsPath(sessionId, baseDir)
    // Resume the seq counter from what's already durable so a restart
    // mid-session keeps events.jsonl monotonic in append mode.
    const resumeSeq = highestSeqOnDisk(eventsPath)
    const stream = createWriteStream(eventsPath, { flags: "a", mode: 0o600 })
    stream.once("open", fd => {
      try {
        ensurePrivateFileModeSync(fd)
      } catch (err) {
        stream.destroy(err as Error)
      }
    })
    stream.on("error", err => {
      console.warn(`[transcript-writer] session ${sessionId}: ${err.message}`)
    })
    const state: WriterState = {
      stream,
      seq: resumeSeq,
      textBuf: "",
      thoughtBuf: "",
      textDebounce: null,
      thoughtDebounce: null,
      toolUpdates: new Map(),
      toolCallMeta: new Map(),
    }
    states.set(sessionId, state)
    return state
  }

  const writeRecord = (
    sessionId: string,
    state: WriterState,
    record: Record<string, unknown>
  ): { seq: number; ts: string } => {
    state.seq += 1
    const full = { seq: state.seq, ts: new Date().toISOString(), ...record }
    state.stream.write(JSON.stringify(full) + "\n")
    const subs = listeners.get(sessionId)
    if (subs) {
      for (const onRecord of subs) onRecord(full)
    }
    return { seq: full.seq, ts: full.ts }
  }

  const flushTextBuf = (sessionId: string, state: WriterState): void => {
    if (state.textDebounce) {
      clearTimeout(state.textDebounce)
      state.textDebounce = null
    }
    if (!state.textBuf) return
    const text = state.textBuf
    state.textBuf = ""
    writeRecord(sessionId, state, { kind: "text-delta", sessionId, text })
  }

  const flushThoughtBuf = (sessionId: string, state: WriterState): void => {
    if (state.thoughtDebounce) {
      clearTimeout(state.thoughtDebounce)
      state.thoughtDebounce = null
    }
    if (!state.thoughtBuf) return
    const text = state.thoughtBuf
    state.thoughtBuf = ""
    writeRecord(sessionId, state, { kind: "thought", sessionId, text })
  }

  /** Write the newest held enrichment for each in-flight tool call. */
  const flushToolUpdates = (sessionId: string, state: WriterState): void => {
    if (state.toolUpdates.size === 0) return
    const held = [...state.toolUpdates.values()]
    state.toolUpdates.clear()
    for (const record of held) writeRecord(sessionId, state, record)
  }

  /** Flush every coalescing buffer as FINAL (non-partial) records — called
   *  before any other event so on-disk order matches wall-clock order even
   *  when a partial line, or a still-growing tool input, was still held. */
  const flushBuffers = (sessionId: string, state: WriterState): void => {
    flushThoughtBuf(sessionId, state)
    flushTextBuf(sessionId, state)
    flushToolUpdates(sessionId, state)
  }

  const scheduleTextDebounce = (sessionId: string, state: WriterState): void => {
    if (state.textDebounce) clearTimeout(state.textDebounce)
    state.textDebounce = setTimeout(() => {
      state.textDebounce = null
      if (!state.textBuf) return
      const text = state.textBuf
      state.textBuf = ""
      writeRecord(sessionId, state, { kind: "text-delta", sessionId, text, partial: true })
    }, DEBOUNCE_MS)
  }

  const scheduleThoughtDebounce = (sessionId: string, state: WriterState): void => {
    if (state.thoughtDebounce) clearTimeout(state.thoughtDebounce)
    state.thoughtDebounce = setTimeout(() => {
      state.thoughtDebounce = null
      if (!state.thoughtBuf) return
      const text = state.thoughtBuf
      state.thoughtBuf = ""
      writeRecord(sessionId, state, { kind: "thought", sessionId, text, partial: true })
    }, DEBOUNCE_MS)
  }

  return {
    recordPrompt(sessionId, message, opts) {
      if (sealed) return
      const state = getState(sessionId)
      flushBuffers(sessionId, state)
      // `userPrompt` is the caller's own ask when host decorations (the
      // daemon-attested sender envelope, an inbox digest appended after the
      // prompt) live in `message`: the adapter still receives `message`, while
      // the transcript records the ask itself.
      const subject = opts?.userPrompt !== undefined ? opts.userPrompt : message
      // Content blocks (image/resource) — `opts.system` is only ever set for
      // a plain-string composed prompt (a block-shaped `agent_start` prompt
      // SKIPS preamble composition entirely, see `SpawnAgentSessionInput.
      // prompt`'s doc), so the string-based preamble-stripping below stays
      // string-only and untouched by the block case.
      const blocks: unknown[] | undefined =
        typeof subject === "string" ? undefined : Array.isArray(subject) ? subject : [subject]
      // Readable text for downstream consumers (session-titler, transcript
      // previews) that just want a string — pulled from `text` blocks only,
      // same convention as `session-title.ts`'s own extraction. Non-text
      // blocks are never stringified into this field; they're recorded
      // structurally below instead (`blocks`/`attachments`).
      const text =
        typeof subject === "string"
          ? subject
          : (blocks ?? [])
              .filter((b): b is Record<string, unknown> => isRecord(b) && typeof b.text === "string")
              .map(b => b.text as string)
              .join("\n")
      // The daemon-composed SYSTEM slice of a spawned child's initial
      // prompt is recorded apart from the caller's ask. The user-prompt
      // text is the composed string with that preamble stripped (the
      // preamble was prepended verbatim at composition, joined by "\n\n").
      if (opts?.system) {
        writeRecord(sessionId, state, { kind: "system-prompt", sessionId, text: opts.system })
      }
      // Strip the system preamble off the front of `text` to get the
      // caller's own ask. Guarded by an explicit prefix check (not just a
      // length comparison) so a future change to the composition format
      // (session-spawn.ts's `composedPreamble`/`effectivePrompt` join) can't
      // silently slice the wrong bytes here — if the invariant doesn't
      // hold, fall back to recording the FULL text rather than producing
      // corrupted output.
      let userText = text
      if (opts?.system && opts.userPrompt === undefined) {
        if (text.startsWith(opts.system)) {
          userText = text.slice(opts.system.length).replace(/^\n\n/, "")
        } else {
          console.warn(
            `[transcript-writer] recordPrompt: system preamble is not a prefix of the composed ` +
              `prompt for session ${sessionId} — composition invariant violated (see ` +
              `session-spawn.ts's composedPreamble), recording the full text as user-prompt ` +
              `instead of risking a bad slice.`,
          )
        }
      }
      // A typed-message turn is recorded as one `session-message` record per
      // delivered message — the daemon-attested envelope — and NEVER as a
      // `user-prompt`, so no reader can mistake it for the human.
      if (opts?.messages?.length) {
        for (const message of opts.messages) {
          writeRecord(sessionId, state, { kind: "session-message", sessionId, message })
        }
        return
      }
      // Materialize any inline-bytes block (a pasted image, a document sent
      // as base64 rather than a `POST /files/upload` path reference) to this
      // session's content-addressed attachment store, and swap the block's
      // heavy inline bytes for a lightweight `{attachmentKey, attachmentPath,
      // mimeType}` reference before it reaches events.jsonl — keeps the
      // durable transcript bounded regardless of how big an attachment was,
      // and gives the UI a stable path to re-render from after reload. A
      // block with no bytes of its own (text, or an already-path-based
      // reference) passes through unchanged. See `materializeAttachment`'s
      // doc for the AIP-58 `ArtifactEntry` parity this is designed for.
      const attachments: AttachmentEntry[] = []
      const blocksForTranscript = blocks?.map(block => {
        if (!isRecord(block)) return block
        const inline = extractInlineBytes(block)
        if (!inline) return block
        const entry = materializeAttachment(sessionId, baseDir, inline)
        if (!entry) return block
        attachments.push(entry)
        const rest: Record<string, unknown> = { ...block }
        delete rest.data
        delete rest.resource
        return {
          ...rest,
          attachmentKey: entry.key,
          attachmentPath: entry.path,
          ...(entry.contentType ? { mimeType: entry.contentType } : {}),
        }
      })
      writeRecord(sessionId, state, {
        kind: "user-prompt",
        sessionId,
        text: userText,
        ...(blocksForTranscript ? { blocks: blocksForTranscript } : {}),
        ...(attachments.length ? { attachments } : {}),
        ...(opts?.source ? { source: opts.source } : {}),
        ...(opts?.via ? { via: opts.via } : {}),
      })
    },
    recordSessionMessage(sessionId, message) {
      if (sealed) return
      const state = getState(sessionId)
      flushBuffers(sessionId, state)
      writeRecord(sessionId, state, { kind: "session-message", sessionId, message })
    },
    recordSessionMessageSent(sessionId, record) {
      if (sealed) return
      const state = getState(sessionId)
      flushBuffers(sessionId, state)
      // `messageKind`, not `kind` — the record's own `kind` is the record type.
      writeRecord(sessionId, state, {
        kind: "session-message-sent",
        sessionId,
        messageId: record.messageId,
        to: record.to,
        messageKind: record.kind,
        urgency: record.urgency,
        ...(record.replyAddress ? { replyAddress: record.replyAddress } : {}),
        ...boundSentText(record.text),
      })
    },
    recordMirrorEvents(sessionId, records) {
      if (sealed || records.length === 0) return
      const state = getState(sessionId)
      for (const record of records) writeRecord(sessionId, state, record)
    },
    recordEvent(sessionId, evt) {
      if (sealed) return
      const state = getState(sessionId)
      switch (evt.kind) {
        case "text-delta": {
          if (!evt.text) break
          const combined = state.textBuf + evt.text
          const lines = combined.split(/\r?\n/)
          state.textBuf = lines.pop() ?? ""
          // `split` consumes each line's terminator — reappend it so the
          // on-disk record stays byte-for-byte reconstructable (a blank
          // line becomes "\n" rather than a lossy "").
          for (const line of lines) {
            writeRecord(sessionId, state, { kind: "text-delta", sessionId, text: `${line}\n` })
          }
          if (state.textBuf) scheduleTextDebounce(sessionId, state)
          break
        }
        case "thought": {
          if (!evt.text) break
          const combined = state.thoughtBuf + evt.text
          const lines = combined.split(/\r?\n/)
          state.thoughtBuf = lines.pop() ?? ""
          for (const line of lines) {
            writeRecord(sessionId, state, { kind: "thought", sessionId, text: `${line}\n` })
          }
          if (state.thoughtBuf) scheduleThoughtDebounce(sessionId, state)
          break
        }
        case "tool-call": {
          // Remember the latest name/input for this call regardless of
          // whether this frame is an announcement or an enrichment — the
          // eventual "tool-result" needs both and carries neither itself.
          // An enrichment's `toolName` is `""` when the update carried no
          // title (see toolCallEnrichment in @agentproto/acp); keep the
          // prior name in that case rather than overwriting it with blank.
          if (evt.toolCallId) {
            const existing = state.toolCallMeta.get(evt.toolCallId)
            state.toolCallMeta.set(evt.toolCallId, {
              toolName: evt.toolName || existing?.toolName || "",
              arguments: evt.arguments !== undefined ? evt.arguments : existing?.arguments,
              startedAt: existing?.startedAt ?? Date.now(),
            })
          }
          const record = {
            kind: "tool-call",
            sessionId,
            toolCallId: evt.toolCallId,
            toolName: evt.toolName,
            arguments: evt.arguments,
            // Carried through so a replay can tell an ENRICHMENT of an
            // announced call from a genuine second call. Readers merge by
            // toolCallId either way, but a record that silently drops the
            // distinction can't be reasoned about after the fact.
            ...(evt.isUpdate ? { isUpdate: true } : {}),
          }
          // An enrichment is a superseding SNAPSHOT of the call's input, and
          // the agent emits one per token as the model types it. Hold the
          // newest instead of writing all of them — flushBuffers puts it on
          // disk the moment anything else needs ordering around it (the
          // tool-result, the next call, a text delta, turn-end). Deliberately
          // no flushBuffers here: that's what lets consecutive updates for the
          // same call collapse into one record.
          if (evt.isUpdate && evt.toolCallId) {
            state.toolUpdates.set(evt.toolCallId, record)
            break
          }
          // The announcement is written at once — it's what makes the step
          // appear, and a pending row the user can see is the whole point.
          flushBuffers(sessionId, state)
          writeRecord(sessionId, state, record)
          break
        }
        case "tool-result": {
          flushBuffers(sessionId, state)
          writeRecord(sessionId, state, {
            kind: "tool-result",
            sessionId,
            toolCallId: evt.toolCallId,
            result: evt.result,
            isError: evt.isError ?? false,
          })
          // Normalized ToolCallRecord (see tool-call-record.ts) — the same
          // shape the command_execute proxy path writes via
          // `writeToolCallRecord`, so `tool_calls_list` reads one unified
          // log regardless of which path produced the call.
          const meta = evt.toolCallId ? state.toolCallMeta.get(evt.toolCallId) : undefined
          if (evt.toolCallId) state.toolCallMeta.delete(evt.toolCallId)
          const { command, args } = extractCommandArgs(meta?.arguments)
          // Exact PR-creation provenance, captured at the only moment both
          // halves exist together (command + result text) — see the
          // `createdPrUrl` field's doc in tool-call-record.ts. Some harnesses
          // surface the shell string as the tool NAME rather than in
          // arguments, so fall back to that.
          const createdPr =
            (evt.isError ?? false)
              ? null
              : detectShellPrCreate(
                  command ?? meta?.toolName,
                  typeof evt.result === "string" ? evt.result : undefined,
                )
          writeRecord(sessionId, state, {
            kind: "tool-call-record",
            sessionId,
            tool: meta?.toolName || "unknown",
            ...(command !== undefined ? { command } : {}),
            ...(args !== undefined ? { args } : {}),
            isError: evt.isError ?? false,
            ...(meta ? { durationMs: Date.now() - meta.startedAt } : {}),
            ...(createdPr ? { createdPrUrl: createdPr.url, createdPrNumber: createdPr.number } : {}),
          })
          const dispatched =
            (evt.isError ?? false) ? null : detectShellWorkflowDispatch(command ?? meta?.toolName)
          if (dispatched) {
            try {
              opts?.onWorkflowDispatched?.(sessionId, dispatched)
            } catch {
              // best-effort: never break transcript writing
            }
          }
          if (createdPr) {
            try {
              opts?.onPrCreated?.(sessionId, createdPr)
            } catch {
              // best-effort: never break transcript writing
            }
          }
          break
        }
        case "agent-prompt":
          flushBuffers(sessionId, state)
          writeRecord(sessionId, state, {
            kind: "agent-prompt",
            sessionId,
            toolCallId: evt.toolCallId,
            options: evt.options,
            // AIP-45 typed request: kept so a reader (and a sandbox relay
            // re-yielding this record) still knows what was asked.
            ...(evt.request !== undefined ? { request: evt.request } : {}),
            ...(evt.question !== undefined ? { question: evt.question } : {}),
            ...(evt.planApproval !== undefined ? { planApproval: evt.planApproval } : {}),
          })
          break
        case "mode-changed":
          flushBuffers(sessionId, state)
          writeRecord(sessionId, state, {
            kind: "mode-changed",
            sessionId,
            modeId: evt.modeId,
            previousModeId: evt.previousModeId,
            cause: evt.cause,
            ...(evt.reason !== undefined ? { reason: evt.reason } : {}),
          })
          break
        // Durable counterpart to "agent-prompt" — recorded when
        // `respondPermission` (or a dying session's cancel-in-flight sweep)
        // resolves the ask, keyed by the same `toolCallId` so a reader can
        // tell an answered request from a still-pending one without relying
        // on the in-memory pending-permissions map (see sessions.ts's
        // `resolvePendingPermission` / `cancelPendingPermissionsForSession`).
        case "permission-resolved":
          flushBuffers(sessionId, state)
          writeRecord(sessionId, state, {
            kind: "permission-resolved",
            sessionId,
            toolCallId: evt.toolCallId,
            decision: evt.decision,
            ...(evt.optionId ? { optionId: evt.optionId } : {}),
          })
          break
        case "turn-end":
          flushBuffers(sessionId, state)
          writeRecord(sessionId, state, { kind: "turn-end", sessionId, reason: evt.reason })
          break
        case "notice":
          // A daemon-side system notice (not agent output) — e.g. the
          // interrupted-turn banner written on resume of a session that died
          // mid-turn under a daemon restart. Durable in events.jsonl so the
          // warning survives beyond the in-memory ring buffer; readers render
          // it as a system message (see transcript-export's "notice" case).
          if (!evt.text) break
          flushBuffers(sessionId, state)
          writeRecord(sessionId, state, {
            kind: "notice",
            sessionId,
            text: evt.text,
            ...(evt.severity ? { severity: evt.severity } : {}),
          })
          break
        case "error":
          flushBuffers(sessionId, state)
          writeRecord(sessionId, state, { kind: "error", sessionId, error: evt.error })
          break
        case "plan":
          flushBuffers(sessionId, state)
          writeRecord(sessionId, state, {
            kind: "plan",
            sessionId,
            ...(evt.title ? { title: evt.title } : {}),
            entries: evt.entries ?? [],
          })
          break
        case "usage_update":
          flushBuffers(sessionId, state)
          writeRecord(sessionId, state, {
            kind: "usage_update",
            sessionId,
            size: evt.size,
            used: evt.used,
            ...(evt.cost ? { cost: evt.cost } : {}),
            // Persist cumulative token counts when the adapter reports them
            // (claude-code over ACP, hermes via its state.db reader,
            // mastracode via its native usage_update) so the transcript can
            // price/aggregate a session even without a `cost` block.
            ...(evt.tokensIn !== undefined ? { tokensIn: evt.tokensIn } : {}),
            ...(evt.tokensOut !== undefined ? { tokensOut: evt.tokensOut } : {}),
            ...(evt.cacheReadTokens !== undefined ? { cacheReadTokens: evt.cacheReadTokens } : {}),
            ...(evt.cacheWriteTokens !== undefined ? { cacheWriteTokens: evt.cacheWriteTokens } : {}),
            ...(evt.reasoningTokens !== undefined ? { reasoningTokens: evt.reasoningTokens } : {}),
            // The model the usage belongs to, and — when the daemon corrected
            // an inferred window (see context-window.ts) — the size the
            // adapter itself reported, so the correction stays auditable.
            ...(evt.model ? { model: evt.model } : {}),
            ...(evt.reportedSize !== undefined ? { reportedSize: evt.reportedSize } : {}),
          })
          break
        case "background-task":
          // The agent's background-task lifecycle (started / updated /
          // settled) — durable so a reader can tell "idle, waiting on a
          // task" from "idle, done", and what a later wake was about.
          if (!evt.task) break
          flushBuffers(sessionId, state)
          writeRecord(sessionId, state, {
            kind: "background-task",
            sessionId,
            phase: evt.phase,
            task: evt.task,
          })
          break
        case "available-commands":
          flushBuffers(sessionId, state)
          writeRecord(sessionId, state, {
            kind: "available-commands",
            sessionId,
            commands: evt.commands ?? [],
          })
          break
        default:
          // Unknown kind — drop, same as `projectEvent`'s implicit
          // no-op for anything it doesn't switch on.
          break
      }
    },
    recordUsageSnapshot(sessionId, usage, desc) {
      if (sealed) return
      const state = getState(sessionId)
      // Order after any buffered text/thought so on-disk order matches
      // wall-clock order.
      flushBuffers(sessionId, state)
      // Reserve this record's sequence and timestamp, then write the JOURNAL
      // first. The pair (transcript line, journal mirror) cannot be atomic, and
      // a kill between the two must not leave a transcript snapshot the journal
      // never saw: the journal is what a windowed rollup reads once it is proven
      // complete, so a journal-ahead record is a real spend that still counts,
      // while a transcript-ahead one would be dropped from the total.
      const seq = state.seq + 1
      const ts = new Date().toISOString()
      // Synchronous append — a caller that returns has handed the kernel its
      // bytes. Failures are counted inside, never thrown at the turn.
      appendUsageJournal({ sessionId, transcriptSeq: seq, ts, usage, ...(desc ? { descriptor: desc } : {}) })
      writeRecord(sessionId, state, {
        kind: "usage_snapshot",
        seq,
        ts,
        sessionId,
        // Omit absent fields so a missing value never reads as a measured 0.
        ...(usage.model !== undefined ? { model: usage.model } : {}),
        ...(usage.costUsd !== undefined ? { costUsd: usage.costUsd } : {}),
        ...(usage.tokensIn !== undefined ? { tokensIn: usage.tokensIn } : {}),
        ...(usage.tokensOut !== undefined ? { tokensOut: usage.tokensOut } : {}),
        ...pickUsageDetail(usage),
        ...(usage.outputIncludesReasoning !== undefined ? { outputIncludesReasoning: usage.outputIncludesReasoning } : {}),
        ...(usage.textTokens !== undefined ? { textTokens: usage.textTokens } : {}),
        ...(usage.contextSize !== undefined ? { contextSize: usage.contextSize } : {}),
        ...(usage.contextUsed !== undefined ? { contextUsed: usage.contextUsed } : {}),
        ...(usage.billing !== undefined ? { billing: usage.billing } : {}),
        ...(usage.paidCostUsd !== undefined ? { paidCostUsd: usage.paidCostUsd } : {}),
        source: usage.source,
      })
    },
    recordUsageGeneration(sessionId, generations) {
      if (sealed) return
      if (generations.length === 0) return
      const state = getState(sessionId)
      const seen = (state.generationRows ??= new Map<string, string>())
      // After any buffered text/thought, so on-disk order matches wall-clock
      // order — same reason `recordUsageSnapshot` flushes first.
      flushBuffers(sessionId, state)
      for (const generation of generations) {
        const row = {
          kind: "usage_generation",
          sessionId,
          id: generation.id,
          // Omit absent fields: a boundary this harness could not see must not
          // read as a 0-width generation.
          ...(generation.startedAtMs !== undefined ? { startedAtMs: generation.startedAtMs } : {}),
          ...(generation.finishedAtMs !== undefined ? { finishedAtMs: generation.finishedAtMs } : {}),
          ...(generation.tokensOut !== undefined ? { tokensOut: generation.tokensOut } : {}),
          ...(generation.reasoningTokens !== undefined
            ? { reasoningTokens: generation.reasoningTokens }
            : {}),
          ...(generation.outputIncludesReasoning !== undefined
            ? { outputIncludesReasoning: generation.outputIncludesReasoning }
            : {}),
          ...(generation.firstTextAtMs !== undefined ? { firstTextAtMs: generation.firstTextAtMs } : {}),
          ...(generation.lastTextAtMs !== undefined ? { lastTextAtMs: generation.lastTextAtMs } : {}),
          ...(generation.firstReasoningAtMs !== undefined
            ? { firstReasoningAtMs: generation.firstReasoningAtMs }
            : {}),
          ...(generation.lastReasoningAtMs !== undefined
            ? { lastReasoningAtMs: generation.lastReasoningAtMs }
            : {}),
        }
        const fingerprint = JSON.stringify(row)
        if (seen.get(generation.id) === fingerprint) continue
        seen.set(generation.id, fingerprint)
        writeRecord(sessionId, state, row)
      }
    },
    recordMcpAppToolCall(sessionId, record) {
      if (sealed) return
      const state = getState(sessionId)
      flushBuffers(sessionId, state)
      writeRecord(sessionId, state, {
        kind: "mcp_app_tool_call",
        sessionId,
        server: record.server,
        tool: record.tool,
        originToolCallId: record.originToolCallId,
        isError: record.isError,
        durationMs: record.durationMs,
      })
    },
    drain(sessionId) {
      const state = states.get(sessionId)
      if (!state) return Promise.resolve()
      flushBuffers(sessionId, state)
      // Writes complete in order: the callback of an empty trailing write
      // fires once every record queued before it has reached the file.
      return new Promise<void>(resolve => {
        state.stream.write("", () => resolve())
      })
    },
    close(sessionId) {
      const state = states.get(sessionId)
      if (!state) return Promise.resolve()
      flushBuffers(sessionId, state)
      states.delete(sessionId)
      return new Promise<void>(resolve => {
        state.stream.end(() => resolve())
      })
    },
    closeAll() {
      const closings: Promise<void>[] = []
      for (const sessionId of Array.from(states.keys())) {
        const state = states.get(sessionId)
        if (!state) continue
        flushBuffers(sessionId, state)
        closings.push(new Promise<void>(resolve => state.stream.end(() => resolve())))
      }
      states.clear()
      sealed = true
      return Promise.all(closings).then(() => undefined)
    },
    subscribe(sessionId, onRecord) {
      let subs = listeners.get(sessionId)
      if (!subs) {
        subs = new Set()
        listeners.set(sessionId, subs)
      }
      subs.add(onRecord)
      return () => {
        const current = listeners.get(sessionId)
        if (!current) return
        current.delete(onRecord)
        if (current.size === 0) listeners.delete(sessionId)
      }
    },
  }
}
