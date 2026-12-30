/**
 * Connector process identity — guards orphan adoption and signals against
 * PID reuse after a crash or reboot.
 *
 * When a tunnel starts, the registry persists an opaque hash of the child's
 * command line plus its OS start time. At the next boot the same hash must
 * match before the persisted pid is adopted or signalled. Without a recorded
 * hash nothing is adopted or signalled: a descriptor saved before fingerprints
 * existed is left alone. No path keeps raw command lines on disk. If the OS
 * process data cannot be read, the checks fail closed (no adoption, no signal)
 * rather than trusting a bare liveness probe.
 */
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"

export interface ProcessInfo {
  argv: string[]
  started: string
}

export type ProcessInfoReader = (pid: number) => ProcessInfo | null

function splitWindowsCommandLine(line: string): string[] {
  const argv: string[] = []
  let current = ""
  let quoted = false
  for (const ch of line) {
    if (ch === '"') quoted = !quoted
    else if (/\s/.test(ch) && !quoted) {
      if (current) {
        argv.push(current)
        current = ""
      }
    } else current += ch
  }
  if (current) argv.push(current)
  return argv
}

function readProcessInfo(pid: number): ProcessInfo | null {
  if (process.platform === "linux") {
    try {
      const raw = readFileSync(`/proc/${pid}/cmdline`)
      const argv = raw.toString("utf8").split("\0").filter(Boolean)
      if (argv.length === 0) return null
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8")
      const close = stat.lastIndexOf(")")
      if (close < 0) return null
      // Field 22 (starttime) is index 19 after the comm field's closing ")".
      const started = stat.slice(close + 2).trim().split(/\s+/)[19]
      return started ? { argv, started } : null
    } catch {
      return null
    }
  }
  if (process.platform === "win32") {
    try {
      // CommandLine + CreationDate from CIM; stable process start time.
      const script =
        `$p = Get-CimInstance Win32_Process -Filter "ProcessId = ${pid}"; ` +
        `if ($p -and $p.CommandLine) { [Console]::Out.Write("$($p.CreationDate.ToFileTimeUtc())|$($p.CommandLine)") }`
      const out = execFileSync(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-Command", script],
        { encoding: "utf8", timeout: 3_000, stdio: ["ignore", "pipe", "ignore"], windowsHide: true },
      ).trim()
      const bar = out.indexOf("|")
      if (bar <= 0) return null
      const argv = splitWindowsCommandLine(out.slice(bar + 1))
      return argv.length > 0 ? { argv, started: out.slice(0, bar) } : null
    } catch {
      return null
    }
  }
  try {
    // POSIX fallback without /proc (macOS/BSD): lstart is stable for the
    // process lifetime, unlike etime.
    const out = execFileSync("ps", ["-p", String(pid), "-o", "lstart=", "-o", "args="], {
      encoding: "utf8",
      timeout: 1_000,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim()
    const match = out.match(/^(\S+\s+\S+\s+\S+\s+\S+\s+\S+)\s+(.*)$/)
    if (!match) return null
    const argv = match[2]!.trim().split(/\s+/).filter(Boolean)
    return argv.length > 0 ? { argv, started: match[1]! } : null
  } catch {
    return null
  }
}

function providerParts(provider: string): { expected: string; adapter: boolean } {
  const raw = provider.trim().toLowerCase()
  const hasAdapterPrefix = /(?:^|[/\\@])agentproto-(?:adapter|harness)-/.test(raw)
  const tail = (raw.split("/").pop() ?? raw).replace(/^agentproto-(?:adapter|harness)-/, "")
  if (tail === "quick" || tail === "named" || tail.startsWith("cloudflare-")) {
    return { expected: "cloudflared", adapter: false }
  }
  if (tail === "ngrok") return { expected: "ngrok", adapter: false }
  return { expected: tail, adapter: hasAdapterPrefix || !raw.includes("cloudflare") }
}

/** Provider-aware executable name for legacy descriptors without a fingerprint. */
export function expectedConnectorExecutable(provider: string): string {
  return providerParts(provider).expected
}

function matchesExecutable(name: string, expected: string): boolean {
  return name === expected || name === `${expected}.exe`
}

/** Pure argv matcher, exported for tests. */
export function commandLineMatchesProvider(argv: readonly string[], provider: string): boolean {
  const { expected, adapter } = providerParts(provider)
  if (!expected) return false
  return argv.some(arg => {
    const segments = arg.toLowerCase().split(/[\\/]+/).filter(Boolean)
    const base = segments[segments.length - 1] ?? ""
    if (matchesExecutable(base, expected)) return true
    if (!adapter) return false
    // Adapter packages may run through node; require an adapter package path
    // segment, never a bare substring or a random file name containing the slug.
    return segments.some(seg =>
      seg === `agentproto-adapter-${expected}` ||
      seg === `agentproto-harness-${expected}` ||
      seg.startsWith(`agentproto-adapter-${expected}@`) ||
      seg.startsWith(`agentproto-harness-${expected}@`),
    )
  })
}

/** Hash of command line + process start time; null when unreadable. */
export function fingerprintProcess(
  pid: number,
  readInfo: ProcessInfoReader = readProcessInfo,
): string | null {
  const info = readInfo(pid)
  if (!info) return null
  return createHash("sha256")
    .update(info.argv.join("\0"))
    .update("\0")
    .update(info.started)
    .digest("hex")
    .slice(0, 32)
}

export const IDENTITY_RETRY_DELAYS_MS = [50, 100, 200, 400, 800, 1_600] as const
export const IDENTITY_RETRY_WINDOW_MS = 5_000

export interface IdentityRetryHandle {
  cancel(): void
}

export interface IdentityRetryDeps<T> {
  /** Read once per attempt; return null when unreadable to try again. */
  read: () => T | null
  /** Called once with the first readable value. */
  onRead: (value: T) => void
  /** Called once when the attempts end without a value (not on cancel). */
  onGiveUp?: () => void
  /** Checked before each attempt and each retry; false cancels. */
  isWanted?: () => boolean
  /** Schedules one retry and returns its cancel function. Defaults to an unref'd timer. */
  after?: (ms: number, fn: () => void) => () => void
  /** Clock for the time budget. Defaults to `Date.now`. */
  now?: () => number
  /** Delays between attempts. Defaults to 50, 100, 200, 400, 800 and 1600ms. */
  retryDelaysMs?: readonly number[]
  /** Total time budget. Defaults to 5000ms. */
  retryWindowMs?: number
}

const defaultAfter = (ms: number, fn: () => void): (() => void) => {
  const t = setTimeout(fn, ms)
  t.unref?.()
  return () => clearTimeout(t)
}

/**
 * Reads an identity now, then retries with growing delays within a bounded
 * time window. The first read is synchronous; later reads run on an unref'd
 * timer, so the caller never waits and the timer never keeps the daemon alive.
 */
export function readIdentityWithRetry<T>(deps: IdentityRetryDeps<T>): IdentityRetryHandle {
  const after = deps.after ?? defaultAfter
  const now = deps.now ?? Date.now
  const retryDelaysMs = deps.retryDelaysMs ?? IDENTITY_RETRY_DELAYS_MS
  const retryWindowMs = deps.retryWindowMs ?? IDENTITY_RETRY_WINDOW_MS
  const startedAt = now()
  let cancelled = false
  let cancelTimer: (() => void) | null = null
  let retryIndex = 0

  const cancel = (): void => {
    cancelled = true
    if (cancelTimer) {
      cancelTimer()
      cancelTimer = null
    }
  }
  const giveUp = (): void => {
    if (cancelled) return
    cancel()
    deps.onGiveUp?.()
  }
  const attempt = (): void => {
    if (cancelled) return
    if (deps.isWanted && !deps.isWanted()) return cancel()
    if (now() - startedAt >= retryWindowMs) return giveUp()
    const value = deps.read()
    if (value !== null && value !== undefined) {
      cancel()
      deps.onRead(value)
      return
    }
    if (now() - startedAt >= retryWindowMs) return giveUp()
    const delay = retryDelaysMs[retryIndex++]
    if (delay === undefined) return giveUp()
    cancelTimer = after(delay, () => {
      cancelTimer = null
      attempt()
    })
  }
  attempt()
  return { cancel }
}

/**
 * Whether a live pid's command line identifies the expected provider.
 * Kept exported for tests; no production path adopts or signals on it.
 */
export function processMatchesProvider(
  pid: number,
  provider: string,
  readInfo: ProcessInfoReader = readProcessInfo,
): boolean {
  const info = readInfo(pid)
  return info ? commandLineMatchesProvider(info.argv, provider) : false
}

export function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM"
  }
}

export function killPid(pid: number, signal: NodeJS.Signals = "SIGTERM"): void {
  try {
    process.kill(pid, signal)
  } catch {
    // already gone / permission denied — nothing to do
  }
}
