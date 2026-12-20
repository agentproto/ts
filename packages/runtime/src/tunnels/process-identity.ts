/**
 * Connector process identity — guards orphan adoption and signals against
 * PID reuse after a crash or reboot.
 *
 * When a tunnel starts, the registry persists an opaque hash of the child's
 * command line plus its OS start time. At the next boot the same hash must
 * match before the persisted pid is adopted or signalled. Descriptors saved
 * before those fingerprints existed fall back to a provider-aware executable
 * check (`cloudflared` for the Cloudflare providers, `ngrok` for ngrok, the
 * provider slug for adapters). Neither path keeps raw command lines on disk.
 */
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"

interface ProcessInfo {
  argv: string[]
  started: string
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
  try {
    // Fallback for non-/proc platforms: lstart is stable for the process
    // lifetime, unlike etime.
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

/** Provider-aware executable name for legacy descriptors without a fingerprint. */
export function expectedConnectorExecutable(provider: string): string {
  const raw = provider.trim().toLowerCase()
  const tail = (raw.split("/").pop() ?? raw).replace(/^agentproto-(?:adapter|harness)-/, "")
  if (tail === "quick" || tail === "named" || tail.startsWith("cloudflare-")) return "cloudflared"
  if (tail === "ngrok") return "ngrok"
  return tail
}

function basename(token: string): string {
  return token.split(/[\\/]/).pop()?.toLowerCase() ?? ""
}

/** Pure argv matcher, exported for tests. */
export function commandLineMatchesProvider(argv: readonly string[], provider: string): boolean {
  const expected = expectedConnectorExecutable(provider)
  if (!expected) return false
  return argv.some(arg => {
    const lower = arg.toLowerCase()
    return basename(lower) === expected || lower.includes(expected)
  })
}

/** Hash of command line + process start time; null when unreadable. */
export function fingerprintProcess(pid: number): string | null {
  const info = readProcessInfo(pid)
  if (!info) return null
  return createHash("sha256")
    .update(info.argv.join("\0"))
    .update("\0")
    .update(info.started)
    .digest("hex")
    .slice(0, 32)
}

/** Whether a live pid's command line identifies the expected provider. */
export function processMatchesProvider(pid: number, provider: string): boolean {
  const info = readProcessInfo(pid)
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
