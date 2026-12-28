/**
 * Background drain of the usage-journal backfill.
 *
 * The journal is what lets a windowed `usage_rollup` answer without opening a
 * transcript per session (`usage-rollup-service.ts`, `journalServes`), but only
 * once a COMPLETE import has proved it holds every snapshot that existed
 * (`usage-journal.ts`, `markUsageJournalComplete`). `agentproto usage import`
 * does that in one shot, with the daemon stopped. This module does the same work
 * on a running daemon, in the background, so an installation that never runs the
 * command still gets there.
 *
 * The shape is dictated by one constraint: the daemon must not pay for it.
 *
 *  - **Nothing at boot.** `startUsageJournalBackfill` only arms a timer and
 *    returns — no directory listing, no lock, no transcript. The first tick is
 *    what opens the journal, takes the lock and reads a chunk.
 *  - **Small chunks, with a pause.** Each tick imports at most `chunkSize`
 *    sessions and then waits `pauseMs`, instead of holding the disk (and the
 *    event loop) for minutes the way one full pass would.
 *  - **Resumable across restarts.** The last session walked is written to
 *    `usage/.backfill-cursor`; a pass that was cut short resumes there instead
 *    of starting over, and a session created after the cursor went past its
 *    place is not lost — it is journaled live as it runs. The cursor also
 *    carries whether the pass has already proved it cannot account for every
 *    snapshot, because that verdict must survive the counters that produced it.
 *  - **One journal read per pass.** The chunk importer hands back what it read
 *    from the journal, so the next chunk starts where the last one stopped
 *    instead of streaming every day file again.
 *  - **One instance.** `usage/.backfill.lock` holds the owning pid; a second
 *    daemon (or a second call in the same process) sees it and leaves the work
 *    alone. A lock left by a dead pid is taken over.
 *  - **Never fatal, never blocking shutdown.** A chunk error is reported and
 *    stops the drain with the cursor intact; the timer is `unref`'d, so it can
 *    never hold the process open.
 *
 * The completeness marker is stamped by the LAST chunk of a pass that imported
 * cleanly — a pass that hit a failed append, an unreadable transcript or a
 * snapshot it could not represent proves nothing and leaves the marker alone,
 * so readers keep falling back. The marker is RETRACTED as soon as a chunk turns
 * out dirty, not at the end of the pass: readers must stop trusting the journal
 * before the next chunk, not days later.
 */

import { closeSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import {
  invalidateUsageJournalComplete,
  markUsageJournalComplete,
  usageJournalCompleteThrough,
  usageJournalDir,
  usageJournalHealth,
} from "./usage-journal.js"
import { importUsageJournalChunk, type UsageJournalReader } from "./usage-import.js"

/** Planes of the drain, all overridable from the environment. */
export interface UsageBackfillOptions {
  /** Session directories per tick. */
  chunkSize?: number
  /** Wait between two ticks, ms. */
  pauseMs?: number
  /** Wait before the first tick, ms — the daemon answers `/health` first. */
  initialDelayMs?: number
  transcriptBaseDir?: string
  /** A chunk that threw. The drain stops; the cursor keeps the place. */
  onError?: (error: unknown) => void
  /** A complete pass ended and the journal is now stamped complete. */
  onComplete?: () => void
  /** One chunk finished (progress line; the last one reports `done`). */
  onProgress?: (info: {
    sessions: number
    imported: number
    done: boolean
    clean: boolean
    after?: string
  }) => void
}

export interface UsageBackfillRun {
  /** Stop after the current tick. Safe to call twice. */
  stop(): void
  /** Resolves when the drain stops, completes, or fails. Never rejects. */
  done: Promise<void>
}

/** Nothing at boot: `startUsageJournalBackfill` returns after arming a timer. */
export const DEFAULT_BACKFILL_INITIAL_DELAY_MS = 10_000
export const DEFAULT_BACKFILL_CHUNK_SIZE = 200
export const DEFAULT_BACKFILL_PAUSE_MS = 250

const CURSOR_FILE = ".backfill-cursor"
const LOCK_FILE = ".backfill.lock"

interface Cursor {
  /** Resume strictly after this session id. */
  after?: string
  /** When the pass being resumed started. */
  startedAt?: string
  /**
   * Some chunk of this pass could not account for every snapshot: an unreadable
   * transcript, a diverged snapshot, a failed append. It travels in the cursor
   * because the failure counters do not — they reset with the process, and a
   * pass resumed after a restart must not look clean again.
   */
  dirty?: boolean
}

function cursorPath(): string {
  return join(usageJournalDir(), CURSOR_FILE)
}

function lockPath(): string {
  return join(usageJournalDir(), LOCK_FILE)
}

function readCursor(): Cursor {
  try {
    const parsed = JSON.parse(readFileSync(cursorPath(), "utf8")) as unknown
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return {}
    const raw = parsed as Record<string, unknown>
    return {
      ...(typeof raw.after === "string" && raw.after !== "" ? { after: raw.after } : {}),
      ...(typeof raw.startedAt === "string" ? { startedAt: raw.startedAt } : {}),
      ...(raw.dirty === true ? { dirty: true } : {}),
    }
  } catch {
    return {}
  }
}

function writeCursor(cursor: Cursor): void {
  try {
    writeFileSync(cursorPath(), `${JSON.stringify(cursor)}\n`, "utf8")
  } catch {
    // A cursor that cannot be written only costs a redo of this chunk next boot.
  }
}

function clearCursor(): void {
  try {
    unlinkSync(cursorPath())
  } catch {
    // Already gone.
  }
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    // EPERM means the process exists but belongs to someone else.
    return (error as NodeJS.ErrnoException).code === "EPERM"
  }
}

/** Take the cross-process lock, or return `false` when someone else holds it. */
function takeLock(): boolean {
  // A fresh install has no journal directory yet; creating it belongs to the
  // first tick, never to boot.
  try {
    mkdirSync(usageJournalDir(), { recursive: true })
  } catch {
    return false
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(lockPath(), "wx")
      try {
        writeFileSync(fd, `${JSON.stringify({ pid: process.pid, at: new Date().toISOString() })}\n`)
      } finally {
        closeSync(fd)
      }
      return true
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") return false
      // Held — unless the holder is gone, in which case its lock is stale.
      let holder: number | undefined
      try {
        const raw = JSON.parse(readFileSync(lockPath(), "utf8")) as { pid?: unknown }
        if (typeof raw.pid === "number") holder = raw.pid
      } catch {
        // Unreadable lock: treat it as stale.
      }
      if (holder !== undefined && holder !== process.pid && pidAlive(holder)) return false
      try {
        unlinkSync(lockPath())
      } catch {
        return false
      }
    }
  }
  return false
}

function releaseLock(): void {
  try {
    const raw = JSON.parse(readFileSync(lockPath(), "utf8")) as { pid?: unknown }
    // Only the owner removes it: a slow tick must never drop a lock a newer
    // instance has already taken over.
    if (raw.pid !== process.pid) return
  } catch {
    return
  }
  try {
    unlinkSync(lockPath())
  } catch {
    // Already gone.
  }
}

let running = false

/**
 * Drain the journal in the background: arm the timer and return, nothing else
 * (`undefined` only when this process is already draining). Whether there is
 * work at all is decided by the first tick — a complete journal with no
 * interrupted pass ends the drain there — because answering that question
 * needs the disk, and boot must not touch it. The returned handle's `stop()`
 * ends the drain after the tick in flight.
 */
export function startUsageJournalBackfill(opts?: UsageBackfillOptions): UsageBackfillRun | undefined {
  if (running) return undefined
  running = true
  const chunkSize = Math.max(1, opts?.chunkSize ?? DEFAULT_BACKFILL_CHUNK_SIZE)
  const pauseMs = Math.max(0, opts?.pauseMs ?? DEFAULT_BACKFILL_PAUSE_MS)
  const initialDelayMs = Math.max(0, opts?.initialDelayMs ?? DEFAULT_BACKFILL_INITIAL_DELAY_MS)

  let stopped = false
  // A pass proves the journal complete only if no chunk in it was dirty. The
  // flag is also persisted in the cursor: an interrupted pass resumes dirty.
  let passDirty = false
  // What the journal has been read up to, carried chunk to chunk so a pass
  // streams it once instead of once per chunk.
  let journal: UsageJournalReader | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let settle: () => void = () => {}
  const done = new Promise<void>(resolve => {
    settle = resolve
  })

  const finish = (): void => {
    if (timer !== undefined) clearTimeout(timer)
    timer = undefined
    releaseLock()
    running = false
    settle()
  }

  const schedule = (delayMs: number): void => {
    if (stopped) return finish()
    timer = setTimeout(() => {
      timer = undefined
      void tick()
    }, delayMs)
    // The drain must never keep the process alive.
    timer.unref?.()
  }

  const tick = async (): Promise<void> => {
    if (stopped) return finish()
    try {
      // The first tick is where all the I/O happens: lock, cursor, journal.
      if (!takeLock()) return finish()
      const cursor = readCursor()
      // A pass that already proved it cannot account for every snapshot stays
      // that way across a restart: the cursor carries the verdict.
      if (cursor.dirty === true) passDirty = true
      // A complete journal with no interrupted pass has nothing to drain: new
      // sessions are journaled live by the writer. A dirty cursor is an
      // interrupted pass, not idle state, so it never short-circuits here.
      if (
        cursor.after === undefined &&
        cursor.dirty !== true &&
        usageJournalCompleteThrough() !== undefined
      ) {
        return finish()
      }
      const startedAt = cursor.startedAt ?? new Date().toISOString()
      const chunk = await importUsageJournalChunk({
        ...(opts?.transcriptBaseDir !== undefined ? { transcriptBaseDir: opts.transcriptBaseDir } : {}),
        ...(cursor.after !== undefined ? { after: cursor.after } : {}),
        ...(journal !== undefined ? { journal } : {}),
        limit: chunkSize,
        writtenAt: startedAt,
      })
      journal = chunk.journal
      if (!chunk.clean) {
        passDirty = true
        // Retracted the moment a chunk proves the pass cannot account for every
        // snapshot, not at the end of the pass: a big store takes many chunks,
        // and until then a reader would serve a journal missing exactly the
        // snapshot that made this chunk dirty.
        invalidateUsageJournalComplete()
      }
      opts?.onProgress?.({
        sessions: chunk.sessionIds.length,
        imported: chunk.result.imported,
        done: chunk.done,
        clean: chunk.clean,
        ...(chunk.nextAfter !== undefined ? { after: chunk.nextAfter } : {}),
      })
      if (chunk.done) {
        // Only an entirely clean pass may call the journal complete: one
        // unreadable transcript means snapshots may be missing, and readers
        // must keep falling back. A dirty pass RETRACTS any older claim instead
        // of leaving it standing over a journal it may just have left
        // incomplete. `chunk.clean` already carries the failed-append verdict,
        // and the health check adds the appends this process saw fail anywhere.
        // The cursor is dropped either way, so a later boot starts a fresh pass
        // and retries what failed.
        if (!passDirty && usageJournalHealth().failed === 0) {
          markUsageJournalComplete(startedAt)
          opts?.onComplete?.()
        } else {
          invalidateUsageJournalComplete()
        }
        clearCursor()
        return finish()
      }
      writeCursor({
        ...(chunk.nextAfter !== undefined ? { after: chunk.nextAfter } : {}),
        startedAt,
        ...(passDirty ? { dirty: true } : {}),
      })
      schedule(pauseMs)
    } catch (error) {
      // Stop with the cursor where it is: the next boot picks the pass up.
      opts?.onError?.(error)
      finish()
    }
  }

  schedule(initialDelayMs)

  return {
    stop() {
      stopped = true
      if (timer !== undefined) {
        clearTimeout(timer)
        timer = undefined
        finish()
      }
    },
    done,
  }
}

/** Reset the in-process guard. Tests, and a caller that just stopped a drain. */
export function resetUsageJournalBackfillState(): void {
  running = false
}

/**
 * The daemon's wiring for the drain: read the plan from the environment, start
 * it, and report what it does on the console. It lives here rather than at the
 * call site because `index.ts` is under a line freeze — and the whole point of
 * this feature is that boot pays for one timer, not for a block of wiring.
 * Returns `undefined` when the drain is disabled or this process already runs
 * one.
 */
export function startUsageJournalBackfillInBackground(
  env: NodeJS.ProcessEnv,
): UsageBackfillRun | undefined {
  const plan = usageBackfillOptionsFromEnv(env)
  if (!plan.enabled) return undefined
  return startUsageJournalBackfill({
    chunkSize: plan.chunkSize,
    pauseMs: plan.pauseMs,
    initialDelayMs: plan.initialDelayMs,
    onProgress: info => {
      if (info.done) {
        console.log(
          `[usage-backfill] last chunk: ${info.sessions} session(s), ` +
            `${info.imported} record(s) added`,
        )
      }
    },
    onComplete: () =>
      console.log(
        "[usage-backfill] journal complete: windowed usage rollups read the journal, not transcripts",
      ),
    onError: err =>
      console.warn(
        `[usage-backfill] chunk failed, will resume on next start: ` +
          `${err instanceof Error ? err.message : String(err)}`,
      ),
  })
}

/**
 * The drain's plan, read from the environment the daemon was started with:
 *
 *  - `AGENTPROTO_USAGE_BACKFILL=off` (or `0`) disables it entirely;
 *  - `AGENTPROTO_USAGE_BACKFILL_CHUNK` sessions per tick (default 200);
 *  - `AGENTPROTO_USAGE_BACKFILL_PAUSE_MS` between ticks (default 250);
 *  - `AGENTPROTO_USAGE_BACKFILL_DELAY_MS` before the first tick (default 10 s).
 */
export function usageBackfillOptionsFromEnv(env: NodeJS.ProcessEnv): UsageBackfillOptions & {
  enabled: boolean
} {
  const off = (env.AGENTPROTO_USAGE_BACKFILL ?? "").trim().toLowerCase()
  const enabled = off !== "off" && off !== "0" && off !== "false"
  return {
    enabled,
    chunkSize: positiveInt(env.AGENTPROTO_USAGE_BACKFILL_CHUNK, DEFAULT_BACKFILL_CHUNK_SIZE),
    pauseMs: nonNegativeInt(env.AGENTPROTO_USAGE_BACKFILL_PAUSE_MS, DEFAULT_BACKFILL_PAUSE_MS),
    initialDelayMs: nonNegativeInt(env.AGENTPROTO_USAGE_BACKFILL_DELAY_MS, DEFAULT_BACKFILL_INITIAL_DELAY_MS),
  }
}

function readInt(raw: string | undefined): number | undefined {
  const text = (raw ?? "").trim()
  // `Number("")` is 0: an unset variable must not read as a zero.
  if (text === "") return undefined
  const n = Number(text)
  return Number.isInteger(n) ? n : undefined
}

function positiveInt(raw: string | undefined, fallback: number): number {
  const n = readInt(raw)
  return n !== undefined && n > 0 ? n : fallback
}

function nonNegativeInt(raw: string | undefined, fallback: number): number {
  const n = readInt(raw)
  return n !== undefined && n >= 0 ? n : fallback
}
