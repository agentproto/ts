/**
 * Process-wide registry of the OS children the daemon spawned (agent
 * adapters and stdio MCP servers), and a synchronous teardown for them.
 *
 * The async `terminateChildTree` used on the normal session-close path
 * awaits a grace period and is therefore unusable from the process `exit`
 * handler (Node does not await it). A daemon that dies from an uncaught
 * exception must still take its children with it, or every adapter and MCP
 * server survives as an orphan under PID 1. This module records each root
 * pid at spawn time and offers a sync teardown that snapshots the process
 * table with `ps`, sends SIGTERM to each tracked tree, briefly waits with a
 * synchronous sleep, then SIGKILLs whatever is still alive.
 *
 * Tracking is deliberately per-root (not per-descendant): descendants are
 * discovered from the live process table at teardown time, which also
 * catches a wrapper's real adapter, its MCP servers, and a headless Chrome.
 */

import { execFileSync } from "node:child_process"
import { descendantsOf, type ProcessRow } from "./process-tree.js"

const tracked = new Set<number>()

/** Record a spawned child's root pid. No-op for a failed spawn (no pid). */
export function registerChildPid(pid: number | null | undefined): void {
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return
  if (pid === process.pid) return
  tracked.add(pid)
}

/** Forget a child root pid (on its `exit`, so a reused pid is never hit). */
export function unregisterChildPid(pid: number | null | undefined): void {
  if (typeof pid !== "number") return
  tracked.delete(pid)
}

/** Snapshot of the currently tracked root pids. */
export function registeredChildPids(): number[] {
  return [...tracked]
}

export interface KillTrackedChildrenOptions {
  /** How long SIGTERM gets before survivors are SIGKILLed. Default 200ms. */
  graceMs?: number
  /** Process table source , injectable for tests. Default a sync `ps`. */
  listProcesses?: () => ProcessRow[]
  /** Signal sender , injectable for tests. Default `process.kill`. */
  kill?: (pid: number, signal: NodeJS.Signals) => boolean
  /** Liveness probe , injectable for tests. Default `process.kill(pid, 0)`. */
  isAlive?: (pid: number) => boolean
}

export interface KillTrackedChildrenResult {
  /** Root pids that were tracked and actually signalled. */
  roots: number[]
  /** Every pid (roots + descendants) SIGKILLed after the grace period. */
  killed: number[]
}

/**
 * Synchronously SIGTERM then SIGKILL every tracked child process tree.
 *
 * Safe to call more than once and from a Node `exit` handler: it never
 * awaits. A pid that already exited is skipped, so it cannot signal an
 * unrelated process that later reused the number.
 */
export function killTrackedChildTreesSync(
  opts: KillTrackedChildrenOptions = {},
): KillTrackedChildrenResult {
  const graceMs = opts.graceMs ?? 200
  const list = opts.listProcesses ?? listProcessesSync
  const kill = opts.kill ?? defaultKill
  const isAlive = opts.isAlive ?? defaultIsAlive

  // Snapshot every tracked root. Entries are dropped from the registry no
  // matter whether they were alive: a dead-but-still-tracked pid (an `exit`
  // that never reached us) must not survive to be signalled if the number is
  // later reused.
  const snapshot = registeredChildPids()
  const roots = snapshot.filter(pid => pid !== process.pid && isAlive(pid))
  if (roots.length === 0) {
    for (const pid of snapshot) tracked.delete(pid)
    return { roots: [], killed: [] }
  }

  const rows = list()
  const members = new Set<number>()
  for (const root of roots) {
    members.add(root)
    for (const pid of descendantsOf(root, rows)) {
      if (pid !== process.pid) members.add(pid)
    }
  }

  for (const pid of members) {
    if (pid !== process.pid) kill(pid, "SIGTERM")
  }

  if (graceMs > 0) sleepSync(graceMs)

  // Re-walk from whatever survived the grace period: a descendant spawned
  // inside that window is no longer under a pid we snapshotted, so it would
  // otherwise escape. Cheap, and the process is already blocked here.
  const survivors = [...members].filter(pid => pid !== process.pid && isAlive(pid))
  if (survivors.length > 0) {
    const fresh = list()
    for (const pid of survivors) {
      for (const child of descendantsOf(pid, fresh)) {
        if (child !== process.pid) members.add(child)
      }
    }
  }

  const killed: number[] = []
  for (const pid of members) {
    if (pid === process.pid) continue
    if (isAlive(pid)) {
      if (kill(pid, "SIGKILL")) killed.push(pid)
    }
  }

  // Every tracked root from the snapshot is dealt with (killed or already
  // gone), so drop them all and never signal a reused pid on a later call.
  for (const pid of snapshot) tracked.delete(pid)

  return { roots, killed }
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

/** Block the current thread for `ms` without an async timer. */
function sleepSync(ms: number): void {
  const sab = new SharedArrayBuffer(4)
  Atomics.wait(new Int32Array(sab), 0, 0, ms)
}

/** `ps` is absent on Windows , resolve empty, degrading to root-only. */
function listProcessesSync(): ProcessRow[] {
  try {
    const out = execFileSync("ps", ["-axo", "pid=,ppid="], {
      maxBuffer: 32 * 1024 * 1024,
      encoding: "utf8",
    })
    const rows: ProcessRow[] = []
    for (const line of out.split("\n")) {
      const m = line.match(/^\s*(\d+)\s+(\d+)\s*$/)
      if (m) rows.push({ pid: Number(m[1]), ppid: Number(m[2]) })
    }
    return rows
  } catch {
    return []
  }
}
