/**
 * Request-id dedupe for the HTTP tool-call bridges.
 *
 * A page that posts a tool call and loses the connection before the reply
 * gets the same POST re-sent by the browser on a fresh connection. Without a
 * handle the daemon cannot tell that from a second, deliberate click, and the
 * tool runs twice. The page now mints one `requestId` per `callTool`, before
 * the first send; a browser retry carries the same id, a second click a new
 * one.
 *
 * Contract of {@link ToolCallDedupe.run}:
 *  - same id, same caller scope, same fingerprint (tool + arguments): the tool
 *    runs once. A second request that arrives while it is running waits for
 *    it and gets the same reply; one that arrives after it finished within
 *    the TTL gets the kept reply, an error reply included;
 *  - same id and caller scope but another fingerprint: refused (`conflict`),
 *    nothing runs;
 *  - the caller scope is part of the key, so one caller's id never yields
 *    another caller's reply;
 *  - memory is bounded in entries, bytes and time (see {@link DEFAULT_LIMITS});
 *  - the store lives in the process: a restart forgets every id.
 *
 * Disconnect: the call is not aborted the moment its client goes away, since a
 * retry is about to ask for the same reply. It is aborted only when no client
 * has been attached for `abandonGraceMs`.
 */
import { createHash } from "node:crypto"

export interface StoredReply {
  status: number
  /** The serialized JSON body, as written to the wire. */
  body: string
}

export interface DedupeLimits {
  /** Entries kept (running or finished). */
  maxEntries: number
  /** Sum of the kept reply bodies, in UTF-8 bytes. */
  maxTotalBytes: number
  /** One reply body above this is not kept (a retry is told so instead of re-running). */
  maxReplyBytes: number
  /** How long a finished reply is kept, from the moment it finished. */
  ttlMs: number
  /** How long a running call outlives its last attached client. */
  abandonGraceMs: number
}

export const DEFAULT_LIMITS: DedupeLimits = {
  maxEntries: 256,
  maxTotalBytes: 8 * 1024 * 1024,
  maxReplyBytes: 1024 * 1024,
  ttlMs: 120_000,
  abandonGraceMs: 5_000,
}

export type DedupeOutcome =
  | { kind: "reply"; reply: StoredReply; replayed: boolean }
  | { kind: "conflict" }

/** Longest accepted request id, and the characters it may carry. */
export const MAX_REQUEST_ID_LENGTH = 128
const REQUEST_ID_RE = /^[A-Za-z0-9_.:-]+$/

/** A request id as the page sent it: `undefined` when absent, `null` when present but not usable. */
export function parseRequestId(raw: unknown): string | undefined | null {
  if (raw === undefined) return undefined
  if (typeof raw !== "string" || raw.length === 0 || raw.length > MAX_REQUEST_ID_LENGTH || !REQUEST_ID_RE.test(raw)) return null
  return raw
}

function canonical(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null"
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`
  const o = value as Record<string, unknown>
  return `{${Object.keys(o)
    .filter(k => o[k] !== undefined)
    .sort()
    .map(k => `${JSON.stringify(k)}:${canonical(o[k])}`)
    .join(",")}}`
}

export function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex")
}

/** What a call is, for the "same id, other content" check. */
export function fingerprintOf(...parts: unknown[]): string {
  return sha256(canonical(parts))
}

interface Entry {
  fingerprint: string
  /** Set once the call has finished. */
  reply?: StoredReply
  finishedAt?: number
  bytes: number
  done: Promise<StoredReply>
  waiters: number
  controller: AbortController
  abandonTimer?: ReturnType<typeof setTimeout>
}

export class ToolCallDedupe {
  private readonly entries = new Map<string, Entry>()
  private totalBytes = 0

  constructor(
    private readonly limits: DedupeLimits = DEFAULT_LIMITS,
    private readonly now: () => number = Date.now,
  ) {}

  get size(): number {
    return this.entries.size
  }

  /**
   * @param scope identity of the caller (an opaque string already derived from
   *   whatever proves who the caller is); never compared across callers.
   * @param clientGone aborts when this request's client disconnects.
   * @param exec runs the tool; gets a signal that fires when the call has been
   *   abandoned. Must resolve to the reply to send (an error reply too).
   */
  async run(
    scope: string,
    requestId: string,
    fingerprint: string,
    clientGone: AbortSignal,
    exec: (signal: AbortSignal) => Promise<StoredReply>,
  ): Promise<DedupeOutcome> {
    this.sweep()
    const key = `${sha256(scope)}:${requestId}`
    let entry = this.entries.get(key)
    if (entry) {
      if (entry.fingerprint !== fingerprint) return { kind: "conflict" }
      if (entry.reply) return { kind: "reply", reply: entry.reply, replayed: true }
      return { kind: "reply", reply: await this.attach(entry, clientGone), replayed: true }
    }
    if (!this.makeRoom()) {
      // Every slot holds a call still running: do not dedupe, run as before.
      return { kind: "reply", reply: await exec(clientGone), replayed: false }
    }
    const controller = new AbortController()
    const created: Entry = {
      fingerprint,
      bytes: 0,
      waiters: 0,
      controller,
      done: Promise.resolve().then(() => exec(controller.signal)).then(
        reply => this.finish(key, created, reply),
        err => this.finish(key, created, { status: 500, body: JSON.stringify({ error: "tool_call_failed", message: err instanceof Error ? err.message : String(err) }) }),
      ),
    }
    entry = created
    this.entries.set(key, created)
    return { kind: "reply", reply: await this.attach(created, clientGone), replayed: false }
  }

  private finish(key: string, entry: Entry, reply: StoredReply): StoredReply {
    if (entry.abandonTimer) clearTimeout(entry.abandonTimer)
    const bytes = Buffer.byteLength(reply.body, "utf8")
    // A reply too large to keep still answers whoever is waiting; a later retry is told, not re-run.
    entry.reply = bytes > this.limits.maxReplyBytes
      ? { status: 409, body: JSON.stringify({ error: "result_not_kept", message: "the call finished but its reply was too large to keep; it was not run again." }) }
      : reply
    entry.finishedAt = this.now()
    entry.bytes = Buffer.byteLength(entry.reply.body, "utf8")
    if (this.entries.get(key) === entry) this.totalBytes += entry.bytes
    return reply
  }

  private attach(entry: Entry, clientGone: AbortSignal): Promise<StoredReply> {
    entry.waiters++
    if (entry.abandonTimer) {
      clearTimeout(entry.abandonTimer)
      entry.abandonTimer = undefined
    }
    const detach = (): void => {
      entry.waiters--
      if (entry.waiters > 0 || entry.reply) return
      entry.abandonTimer = setTimeout(() => {
        if (entry.waiters === 0 && !entry.reply) entry.controller.abort()
      }, this.limits.abandonGraceMs)
      entry.abandonTimer.unref?.()
    }
    if (clientGone.aborted) detach()
    else clientGone.addEventListener("abort", detach, { once: true })
    return entry.done
  }

  private sweep(): void {
    const t = this.now()
    for (const [key, e] of this.entries) {
      if (e.finishedAt !== undefined && t - e.finishedAt > this.limits.ttlMs) this.drop(key, e)
    }
  }

  /** Make room for one more entry by dropping the oldest finished ones. False when only running calls remain. */
  private makeRoom(): boolean {
    for (const [key, e] of this.entries) {
      if (this.entries.size < this.limits.maxEntries && this.totalBytes <= this.limits.maxTotalBytes) return true
      if (e.finishedAt !== undefined) this.drop(key, e)
    }
    return this.entries.size < this.limits.maxEntries && this.totalBytes <= this.limits.maxTotalBytes
  }

  private drop(key: string, e: Entry): void {
    this.entries.delete(key)
    this.totalBytes -= e.bytes
  }
}

let shared: ToolCallDedupe | undefined

/** The process-wide store the bridge routes share. */
export function toolCallDedupe(): ToolCallDedupe {
  return (shared ??= new ToolCallDedupe())
}
