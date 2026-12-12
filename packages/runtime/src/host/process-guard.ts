/**
 * Daemon process survival net: the uncaught-exception guard, the synchronous
 * child teardown reachable from the exit path, and the startup reap of a
 * previous instance's orphans.
 *
 * Background: a stray socket error thrown from a callback (Node 24's bundled
 * undici calling an unsupported `setTypeOfService`) crashed the daemon in a
 * loop under a KeepAlive supervisor, and each crash left every adapter and
 * stdio MCP server orphaned under PID 1. The pieces here address that:
 *
 *  - `installProcessCrashGuard` logs the error, ignores the known-benign
 *    best-effort socket-option failures, and otherwise runs the synchronous
 *    cleanup before exiting non-zero (a real bug is never swallowed);
 *  - `killTrackedChildTreesSync` (in `@agentproto/harness`) is the sync
 *    teardown the exit path calls;
 *  - `reapOrphanedProcessGroup` kills processes a PREVIOUS instance left
 *    behind, identified by a recorded pid + process-group id.
 */

import { execFileSync } from "node:child_process"
import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs"
import { uptime as osUptime } from "node:os"
import { join } from "node:path"
import { killTrackedChildTreesSync } from "@agentproto/harness"

/** The shape of the error undici's unguarded socket-option call throws. */
export function isBenignSocketOptionError(err: unknown): boolean {
  if (!(err instanceof Error)) return false
  const e = err as NodeJS.ErrnoException
  const syscall = typeof e.syscall === "string" ? e.syscall : ""
  const message = typeof e.message === "string" ? e.message : ""
  // The best-effort call whose failure carries no signal about the daemon's
  // own health. Matched by syscall name (and message, since the bundled
  // undici error may not set `syscall`) so an unrelated EINVAL still crashes.
  return syscall === "setTypeOfService" || message.includes("setTypeOfService")
}

function formatError(err: unknown): string {
  if (err instanceof Error) return err.stack ?? `${err.name}: ${err.message}`
  return typeof err === "string" ? err : safeJson(err)
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}

export interface CrashGuardHandlers {
  onUncaughtException: (err: unknown) => void
  onUnhandledRejection: (reason: unknown) => void
}

export interface CrashGuardOptions {
  /** Where the stack is written. Default `process.stderr`. */
  log?: (line: string) => void
  /** Synchronous cleanup run before a fatal exit. Default kills children. */
  cleanup?: () => void
  /** Terminate the process. Default `process.exit`. */
  exit?: (code: number) => void
}

/**
 * Build the handler pair without touching `process`, so it can be exercised
 * directly in tests. `installProcessCrashGuard` wires these onto the process.
 */
export function createCrashGuardHandlers(opts: CrashGuardOptions = {}): CrashGuardHandlers {
  const log = opts.log ?? ((line: string) => process.stderr.write(`${line}\n`))
  const cleanup = opts.cleanup ?? (() => void killTrackedChildTreesSync())
  const exit = opts.exit ?? ((code: number) => process.exit(code))

  // Shared by uncaught exceptions AND unhandled rejections: log, tolerate the
  // one best-effort socket-option failure, otherwise clean up and exit non-zero
  // so a genuinely broken promise is not left running in an inconsistent state.
  const handleFatal = (label: string, value: unknown): void => {
    log(`[runtime] ${label}: ${formatError(value)}`)
    if (isBenignSocketOptionError(value)) return
    try {
      cleanup()
    } catch (cleanupErr) {
      log(`[runtime] child cleanup failed: ${formatError(cleanupErr)}`)
    }
    exit(1)
  }

  return {
    onUncaughtException(err) {
      handleFatal("uncaughtException", err)
    },
    onUnhandledRejection(reason) {
      handleFatal("unhandledRejection", reason)
    },
  }
}

/** Install the crash guard on `process`; returns a disposer. */
export function installProcessCrashGuard(opts: CrashGuardOptions = {}): () => void {
  const handlers = createCrashGuardHandlers(opts)
  process.on("uncaughtException", handlers.onUncaughtException)
  process.on("unhandledRejection", handlers.onUnhandledRejection)
  return () => {
    process.off("uncaughtException", handlers.onUncaughtException)
    process.off("unhandledRejection", handlers.onUnhandledRejection)
  }
}

export interface DaemonProcessRecord {
  /** The daemon's own pid when it wrote the record. */
  pid: number
  /** Its process-group id; orphaned children keep it after it dies. */
  pgid: number
  /**
   * Boot time of the machine that wrote the record, in epoch ms, rounded to
   * the minute. Optional so a record written by an older daemon is still
   * readable (and then deliberately NOT reaped: see `reapOrphanedProcessGroup`).
   */
  bootTimeMs?: number
}

/**
 * This machine's boot time in epoch ms, rounded to the minute.
 *
 * Derived from `Date.now() - uptime()` rather than a platform-specific
 * syscall so it works the same on every host. Rounding absorbs the tiny
 * drift between two reads in the same boot while still separating a genuine
 * reboot by far more than a minute. Returns 0 when `uptime()` is unusable.
 */
export function resolveBootTimeMs(
  now: number = Date.now(),
  uptimeSeconds: number = osUptime(),
): number {
  if (!Number.isFinite(uptimeSeconds) || uptimeSeconds < 0) return 0
  return Math.round((now - uptimeSeconds * 1000) / 60_000) * 60_000
}

export interface ProcessGroupRow {
  pid: number
  ppid: number
  pgid: number
}

/** `<stateDir>/daemon-process-<port>.json` , one record per bound daemon. */
export function daemonProcessRecordPath(stateDir: string, port: number): string {
  return join(stateDir, `daemon-process-${port}.json`)
}

export interface WriteDaemonProcessRecordOptions {
  /** Liveness probe, injectable for tests. Default `process.kill(pid, 0)`. */
  isAlive?: (pid: number) => boolean
  /** One line when an existing live record is preserved. Default stderr. */
  log?: (line: string) => void
}

/**
 * Write this daemon's record. Refuses to overwrite a record whose pid is
 * still alive UNLESS that record is from another boot: after a reboot the
 * old pid can name an unrelated live process, so a same-boot liveness check
 * must not protect it. Returns true when written, false when preserved.
 */
export function writeDaemonProcessRecord(
  stateDir: string,
  port: number,
  record: DaemonProcessRecord,
  opts: WriteDaemonProcessRecordOptions = {},
): boolean {
  const isAlive = opts.isAlive ?? defaultIsAlive
  const log = opts.log ?? ((line: string) => process.stderr.write(`${line}\n`))
  const existing = readDaemonProcessRecord(stateDir, port)
  const incomingBootTimeMs = record.bootTimeMs ?? resolveBootTimeMs()
  const fromOtherBoot =
    existing !== undefined &&
    (existing.bootTimeMs === undefined || existing.bootTimeMs !== incomingBootTimeMs)
  if (
    existing &&
    existing.pid !== record.pid &&
    !fromOtherBoot &&
    isAlive(existing.pid)
  ) {
    log(
      `[runtime] not overwriting daemon process record for port ${port}: pid ${existing.pid} is still alive`,
    )
    return false
  }
  try {
    mkdirSync(stateDir, { recursive: true })
    const complete: DaemonProcessRecord = {
      pid: record.pid,
      pgid: record.pgid,
      bootTimeMs: incomingBootTimeMs,
    }
    writeFileSync(
      daemonProcessRecordPath(stateDir, port),
      JSON.stringify(complete, null, 2) + "\n",
      { encoding: "utf8", mode: 0o600 },
    )
    return true
  } catch {
    // best-effort: losing the record only disables the next start's reap
    return false
  }
}

/**
 * Remove this daemon's record on a graceful shutdown. Only unlinks a record
 * whose pid is the caller's own: a daemon that never wrote one (a duplicate
 * that deferred to an incumbent) must not delete the incumbent's record.
 * Missing is a no-op.
 */
export function unlinkDaemonProcessRecord(
  stateDir: string,
  port: number,
  pid: number = process.pid,
): void {
  const existing = readDaemonProcessRecord(stateDir, port)
  if (!existing || existing.pid !== pid) return
  try {
    unlinkSync(daemonProcessRecordPath(stateDir, port))
  } catch {
    // missing, or not ours to remove
  }
}

export function readDaemonProcessRecord(
  stateDir: string,
  port: number,
): DaemonProcessRecord | undefined {
  try {
    const raw = readFileSync(daemonProcessRecordPath(stateDir, port), "utf8")
    const parsed = JSON.parse(raw) as Partial<DaemonProcessRecord>
    if (
      typeof parsed.pid === "number" &&
      Number.isInteger(parsed.pid) &&
      parsed.pid > 0 &&
      typeof parsed.pgid === "number" &&
      Number.isInteger(parsed.pgid) &&
      parsed.pgid > 0
    ) {
      return {
        pid: parsed.pid,
        pgid: parsed.pgid,
        ...(typeof parsed.bootTimeMs === "number" &&
        Number.isFinite(parsed.bootTimeMs)
          ? { bootTimeMs: parsed.bootTimeMs }
          : {}),
      }
    }
  } catch {
    // missing or malformed , nothing to reap
  }
  return undefined
}

/** This process's process-group id, read from `ps`; falls back to its pid. */
export function resolveProcessGroupId(pid: number = process.pid): number {
  try {
    const out = execFileSync("ps", ["-o", "pgid=", "-p", String(pid)], {
      encoding: "utf8",
    }).trim()
    const pgid = Number(out.split(/\s+/)[0])
    if (Number.isInteger(pgid) && pgid > 0) return pgid
  } catch {
    // ps absent / process gone , a launchd/session leader's pid is its pgid
  }
  return pid
}

export interface ReapOptions {
  /** Sync process table, injectable for tests. Default `ps -axo pid,ppid,pgid`. */
  listProcesses?: () => ProcessGroupRow[]
  /** Signal sender, injectable for tests. Default `process.kill`. */
  kill?: (pid: number, signal: NodeJS.Signals) => boolean
  /** Liveness probe, injectable for tests. Default `process.kill(pid, 0)`. */
  isAlive?: (pid: number) => boolean
  /** The running daemon's pid; never killed. Default `process.pid`. */
  currentPid?: number
  /** The running daemon's pgid; a matching previous group is never reaped. */
  currentPgid?: number
  /** This boot's time in epoch ms (rounded to the minute), injectable for tests. */
  currentBootTimeMs?: number
  /** One line per reaped pid. Default `process.stderr`. */
  log?: (line: string) => void
}

/**
 * Kill the orphans a PREVIOUS daemon left behind: processes with no parent
 * (`ppid === 1`) whose process group is the recorded one.
 *
 * Conservative by construction: it never touches the running daemon, its own
 * group, a process outside the recorded group, or one still parented to a
 * live process. It also skips entirely when the recorded daemon pid is still
 * alive (its children are not orphans).
 */
export function reapOrphanedProcessGroup(
  record: DaemonProcessRecord,
  opts: ReapOptions = {},
): number[] {
  const list = opts.listProcesses ?? listProcessesSync
  const kill = opts.kill ?? defaultKill
  const isAlive = opts.isAlive ?? defaultIsAlive
  const currentPid = opts.currentPid ?? process.pid
  const currentPgid = opts.currentPgid ?? resolveProcessGroupId(currentPid)
  const currentBootTimeMs = opts.currentBootTimeMs ?? resolveBootTimeMs()
  const log = opts.log ?? ((line: string) => process.stderr.write(`${line}\n`))

  // A pid/pgid recorded before a reboot can name an unrelated group whose
  // members now happen to have ppid 1. Only reap when the record provably
  // comes from the CURRENT boot; a missing boot time is treated the same as
  // a mismatch and skipped, never guessed.
  if (record.bootTimeMs === undefined) {
    log("[runtime] skipping orphan reap: previous daemon record has no boot time")
    return []
  }
  if (record.bootTimeMs !== currentBootTimeMs) {
    log(
      `[runtime] skipping orphan reap: recorded boot time ${record.bootTimeMs} differs from the current boot ${currentBootTimeMs}`,
    )
    return []
  }

  // A live recorded daemon means any matching group members are not orphans.
  if (record.pid !== currentPid && isAlive(record.pid)) return []
  // Same group as the running daemon: reaping would hit ourselves.
  if (record.pgid === currentPgid) return []

  const reaped: number[] = []
  for (const row of list()) {
    if (row.pid === currentPid) continue
    if (row.pid === record.pid) continue
    if (row.ppid !== 1) continue
    if (row.pgid !== record.pgid) continue
    if (!isAlive(row.pid)) continue
    if (kill(row.pid, "SIGKILL")) {
      reaped.push(row.pid)
      log(`[runtime] reaped orphaned pid ${row.pid} from a previous daemon (group ${record.pgid})`)
    }
  }
  return reaped
}

function defaultKill(pid: number, signal: NodeJS.Signals): boolean {
  try {
    process.kill(pid, signal)
    return true
  } catch {
    return false
  }
}

function defaultIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM"
  }
}

function listProcessesSync(): ProcessGroupRow[] {
  try {
    const out = execFileSync("ps", ["-axo", "pid=,ppid=,pgid="], {
      maxBuffer: 32 * 1024 * 1024,
      encoding: "utf8",
    })
    const rows: ProcessGroupRow[] = []
    for (const line of out.split("\n")) {
      const m = line.match(/^\s*(\d+)\s+(\d+)\s+(\d+)\s*$/)
      if (m) rows.push({ pid: Number(m[1]), ppid: Number(m[2]), pgid: Number(m[3]) })
    }
    return rows
  } catch {
    return []
  }
}
