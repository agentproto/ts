/**
 * Read-only liveness lookup for "is a daemon process recorded for this
 * home/port?" — used by `app install`'s offline fallback to tell a daemon
 * that is not running from one that is still starting (its pid file or
 * per-port process record exists, but /mcp did not answer within the wait).
 */

import { readFile } from "node:fs/promises"
import { uptime as osUptime } from "node:os"
import { join } from "node:path"
import { agentprotoHome } from "@agentproto/runtime/agentproto-home"

export type DaemonProcessState =
  | { running: true; pid: number; source: "record" | "pidfile" }
  | { running: false }

export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    // EPERM means the process exists but belongs to someone else.
    return (err as NodeJS.ErrnoException).code === "EPERM"
  }
}

async function readPidfile(path: string): Promise<number | null> {
  try {
    const raw = await readFile(path, "utf8")
    const pid = Number.parseInt(raw.trim(), 10)
    return Number.isFinite(pid) && pid > 0 ? pid : null
  } catch {
    return null
  }
}

/**
 * Read `<stateDir>/daemon-process-<port>.json` without importing the full
 * runtime graph. Mirrors the runtime's reader: `{pid, pgid, bootTimeMs?}`,
 * where a boot time from an earlier boot makes the pid unrelated.
 */
async function readDaemonRecord(
  stateDir: string,
  port: number,
): Promise<{ pid: number; bootTimeMs?: number } | null> {
  try {
    const raw = await readFile(join(stateDir, `daemon-process-${port}.json`), "utf8")
    const parsed = JSON.parse(raw) as { pid?: unknown; pgid?: unknown; bootTimeMs?: unknown }
    if (
      typeof parsed.pid !== "number" ||
      !Number.isInteger(parsed.pid) ||
      parsed.pid <= 0 ||
      typeof parsed.pgid !== "number" ||
      !Number.isInteger(parsed.pgid) ||
      parsed.pgid <= 0
    ) {
      return null
    }
    return {
      pid: parsed.pid,
      ...(typeof parsed.bootTimeMs === "number" && Number.isFinite(parsed.bootTimeMs)
        ? { bootTimeMs: parsed.bootTimeMs }
        : {}),
    }
  } catch {
    return null
  }
}

function sameBoot(bootTimeMs: number | undefined): boolean {
  if (bootTimeMs === undefined) return true
  const seconds = osUptime()
  if (!Number.isFinite(seconds) || seconds < 0) return true
  const current = Math.round((Date.now() - seconds * 1000) / 60_000) * 60_000
  return bootTimeMs === current
}

export async function findDaemonProcessForPort(
  port: number,
  opts: {
    stateDir?: string
    isAlive?: (pid: number) => boolean
  } = {},
): Promise<DaemonProcessState> {
  const stateDir = opts.stateDir ?? agentprotoHome()
  const isAlive = opts.isAlive ?? isProcessAlive
  const record = await readDaemonRecord(stateDir, port)
  if (record !== null && sameBoot(record.bootTimeMs) && isAlive(record.pid)) {
    return { running: true, pid: record.pid, source: "record" }
  }
  const pid = await readPidfile(join(stateDir, "agentproto-daemon.pid"))
  if (pid !== null && isAlive(pid)) {
    return { running: true, pid, source: "pidfile" }
  }
  return { running: false }
}
