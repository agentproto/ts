/**
 * Which process a session's `pid` named when it was recorded.
 *
 * `process.kill(pid, 0)` only says that SOME process has this pid. After a
 * reboot (or enough process churn) the number belongs to a stranger, and a
 * dead session would read as alive. So the pid is stored with a stamp of its
 * process, and the read-time probe checks the stamp too.
 *
 * Every check is one-way: only positive proof of another process yields
 * "gone". A missing, malformed or unreadable stamp keeps the bare pid answer.
 *
 * Reads are cheap enough for every row of a `list()`: `/proc` files or
 * `os.uptime()`, plus one `sysctl` per daemon lifetime on macOS.
 */
import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { uptime as osUptime } from "node:os"

export interface PidIdentity {
  /** Kernel id of the boot the process was started in (Linux, macOS). */
  bootId?: string
  /** Linux `/proc/<pid>/stat` start time: tells apart two processes of one boot. */
  startTicks?: number
  /** Host uptime in seconds when recorded, on platforms with no boot id
   *  (Windows). Uptime only goes back down across a reboot. Boot TIME is not
   *  used: it moves when the wall clock is corrected. */
  uptimeSec?: number
}

/** The OS reads behind a stamp, injectable for tests. */
export interface PidIdentityProbe {
  bootId(): string | undefined
  startTicks(pid: number): number | undefined
  uptimeSec(): number
}

/** Linux process start time in clock ticks since boot; `undefined` when unreadable. */
export function readProcStartTicks(pid: number): number | undefined {
  try {
    const raw = readFileSync(`/proc/${pid}/stat`, "utf8")
    // The comm field may contain spaces AND parentheses — split on the LAST
    // ')' so field 22 is counted from the right.
    const close = raw.lastIndexOf(")")
    if (close < 0) return undefined
    const fields = raw.slice(close + 2).trim().split(/\s+/)
    // After comm, field 3 is the first entry; starttime is field 22 → index 19.
    const ticks = Number.parseInt(fields[19] ?? "", 10)
    return Number.isFinite(ticks) ? ticks : undefined
  } catch {
    return undefined
  }
}

function readBootId(): string | undefined {
  try {
    if (process.platform === "linux") {
      return readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim() || undefined
    }
    if (process.platform === "darwin") {
      const out = execFileSync("/usr/sbin/sysctl", ["-n", "kern.bootsessionuuid"], {
        encoding: "utf8",
        timeout: 2000,
        stdio: ["ignore", "pipe", "ignore"],
      })
      return out.trim() || undefined
    }
  } catch {
    // Unreadable: no proof either way.
  }
  return undefined
}

// Constant for the daemon's lifetime. A failed read is cached too, so a broken
// `sysctl` never costs a subprocess per row.
let cachedBootId: { value: string | undefined } | undefined

const hostProbe: PidIdentityProbe = {
  bootId: () => (cachedBootId ??= { value: readBootId() }).value,
  startTicks: pid => (process.platform === "linux" ? readProcStartTicks(pid) : undefined),
  uptimeSec: osUptime,
}

/** `pid` + `pidIdentity` descriptor fields for a process just launched (or
 *  re-attached). `pidIdentity` is always a key, so assigning the result over
 *  an existing descriptor also clears the previous process' stamp. */
export function launchedPid(
  pid: number | null | undefined,
  probe: PidIdentityProbe = hostProbe,
): { pid: number | null; pidIdentity: PidIdentity | undefined } {
  if (pid === null || pid === undefined) return { pid: null, pidIdentity: undefined }
  const bootId = probe.bootId()
  const startTicks = probe.startTicks(pid)
  return {
    pid,
    pidIdentity: {
      ...(bootId !== undefined ? { bootId } : { uptimeSec: probe.uptimeSec() }),
      ...(startTicks !== undefined ? { startTicks } : {}),
    },
  }
}

/** True only when `pid` provably no longer names the recorded process. */
export function isPidReused(
  pid: number,
  recorded: PidIdentity | undefined,
  probe: PidIdentityProbe = hostProbe,
): boolean {
  if (!recorded) return false
  if (typeof recorded.bootId === "string") {
    const bootId = probe.bootId()
    if (bootId !== undefined && bootId !== recorded.bootId) return true
  }
  if (typeof recorded.uptimeSec === "number" && probe.uptimeSec() < recorded.uptimeSec) return true
  if (typeof recorded.startTicks === "number") {
    const startTicks = probe.startTicks(pid)
    if (startTicks !== undefined && startTicks !== recorded.startTicks) return true
  }
  return false
}

/** Is the process recorded on a descriptor still running? Signal 0 delivers
 *  nothing; it throws when the pid is gone. */
export function isRecordedProcessAlive(pid: number, recorded: PidIdentity | undefined): boolean {
  try {
    process.kill(pid, 0)
  } catch {
    return false
  }
  return !isPidReused(pid, recorded)
}
