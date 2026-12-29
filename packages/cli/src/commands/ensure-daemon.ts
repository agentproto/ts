/**
 * `--ensure-daemon` for `agentproto mcp-bridge` and `agentproto mcp-app`:
 * when the daemon does not answer `GET /health`, launch `agentproto daemon
 * start` once, detached, and wait for the health probe.
 *
 * - One launch per process (a shared in-flight promise) and one per machine
 *   at a time (an exclusive lock file under `~/.agentproto/`, stale after
 *   {@link LOCK_STALE_MS}): several MCP clients starting together launch a
 *   single daemon.
 * - A healthy daemon on the port means no launch at all, so a second daemon
 *   is never started there.
 * - The child is detached (`detached`, `stdio: "ignore"`, `unref`) so it
 *   outlives the MCP host that triggered it.
 */

import { spawn } from "node:child_process"
import { promises as fs } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { hasStopMarker } from "./daemon/contract.js"

/** How long {@link ensureDaemon} waits for `/health` after a launch. */
export const ENSURE_WAIT_MS = 20_000
export const LOCK_STALE_MS = 60_000
const HEALTH_PROBE_TIMEOUT_MS = 1_500
const POLL_MS = 300

export interface EnsureDaemonDeps {
  /** True when `GET <baseUrl>/health` answered 2xx. */
  health: (baseUrl: string) => Promise<boolean>
  /** Launch `agentproto daemon start`, detached. Must not throw on a missing binary. */
  launch: () => void
  /** Take the machine-wide launch lock; false when another process holds it. */
  acquireLock: () => Promise<boolean>
  releaseLock: () => Promise<void>
  sleep: (ms: number) => Promise<void>
  now: () => number
  /** True when `daemon stop` was run and nothing has started the daemon since. */
  stoppedByUser?: () => Promise<boolean>
}

export type EnsureResult = { ok: true; launched: boolean } | { ok: false; message: string }

export async function probeHealth(baseUrl: string): Promise<boolean> {
  try {
    const res = await fetch(`${baseUrl}/health`, { signal: AbortSignal.timeout(HEALTH_PROBE_TIMEOUT_MS) })
    return res.ok
  } catch {
    return false
  }
}

function lockPath(): string {
  return join(process.env.AGENTPROTO_HOME ?? join(homedir(), ".agentproto"), "ensure-daemon.lock")
}

async function acquireFileLock(): Promise<boolean> {
  const path = lockPath()
  await fs.mkdir(dirname(path), { recursive: true }).catch(() => {})
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await fs.writeFile(path, String(process.pid), { flag: "wx" })
      return true
    } catch {
      const age = await fs.stat(path).then(s => Date.now() - s.mtimeMs, () => undefined)
      if (age === undefined) continue // vanished between the two calls: retry once
      if (age < LOCK_STALE_MS) return false
      await fs.rm(path, { force: true }).catch(() => {})
    }
  }
  return false
}

function launchDaemonStart(): void {
  const entry = process.argv[1]
  if (!entry) return
  try {
    const child = spawn(process.execPath, [entry, "daemon", "start"], {
      detached: true,
      stdio: "ignore",
    })
    child.on("error", () => {})
    child.unref()
  } catch {
    // the health wait reports the failure
  }
}

export const STOPPED_BY_USER_MESSAGE =
  "the agentproto daemon was stopped on purpose (agentproto daemon stop), so it is not started automatically. " +
  "Run agentproto daemon start to bring it back."

const defaultDeps: EnsureDaemonDeps = {
  stoppedByUser: () => hasStopMarker(),
  health: probeHealth,
  launch: launchDaemonStart,
  acquireLock: acquireFileLock,
  releaseLock: () => fs.rm(lockPath(), { force: true }).catch(() => {}),
  sleep: ms => new Promise(resolve => setTimeout(resolve, ms)),
  now: () => Date.now(),
}

export function daemonDownMessage(baseUrl: string, waitedMs: number): string {
  return (
    `the agentproto daemon did not answer ${baseUrl}/health within ${Math.round(waitedMs / 1000)}s. ` +
    "Start it: agentproto daemon start (or agentproto serve), then retry."
  )
}

function isLoopback(baseUrl: string): boolean {
  const h = new URL(baseUrl).hostname
  return h === "127.0.0.1" || h === "localhost" || h === "::1" || h === "[::1]"
}

/** Keyed by base URL only: callers in one process share options (production uses the defaults). */
const inFlight = new Map<string, Promise<EnsureResult>>()

/**
 * Make sure the daemon at `baseUrl` is healthy, launching it once when not.
 * Concurrent calls in this process share one run.
 */
export function ensureDaemon(
  baseUrl: string,
  waitMs: number = ENSURE_WAIT_MS,
  deps: EnsureDaemonDeps = defaultDeps,
): Promise<EnsureResult> {
  const running = inFlight.get(baseUrl)
  if (running) return running
  const run = doEnsure(baseUrl, waitMs, deps).finally(() => inFlight.delete(baseUrl))
  inFlight.set(baseUrl, run)
  return run
}

async function doEnsure(baseUrl: string, waitMs: number, deps: EnsureDaemonDeps): Promise<EnsureResult> {
  if (await deps.health(baseUrl)) return { ok: true, launched: false }
  // A remote daemon is not ours to start: `daemon start` only starts the local one.
  if (!isLoopback(baseUrl)) return { ok: false, message: daemonDownMessage(baseUrl, 0).replace("within 0s", "(remote host, not launched locally)") }
  // `daemon stop` is the user's word: an MCP client opening must not undo it.
  if (deps.stoppedByUser && (await deps.stoppedByUser().catch(() => false))) {
    return { ok: false, message: STOPPED_BY_USER_MESSAGE }
  }
  const owner = await deps.acquireLock()
  let launched = false
  try {
    // Another client may have started it between the probe and the lock.
    if (owner && !(await deps.health(baseUrl))) {
      deps.launch()
      launched = true
    }
    const deadline = deps.now() + waitMs
    while (deps.now() < deadline) {
      if (await deps.health(baseUrl)) return { ok: true, launched }
      await deps.sleep(POLL_MS)
    }
    return { ok: false, message: daemonDownMessage(baseUrl, waitMs) }
  } finally {
    if (owner) await deps.releaseLock()
  }
}

/** `http://host:port` of a daemon URL such as `http://127.0.0.1:18790/mcp?surface=x`. */
export function daemonBaseOf(url: string): string {
  return new URL(url).origin
}
