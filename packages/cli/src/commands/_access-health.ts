/**
 * `cloudflared access` (SSH over Cloudflare Access) can expire silently: every
 * `ssh <alias>` then times out, and the monitoring that rides those aliases goes
 * blind. This module is the pure core of a periodic probe: it builds the
 * `ssh -o BatchMode=yes <host> true` argv and classifies the result, so a
 * caller can decide between "fine", "the Access login expired — try a relogin",
 * and "the host is unreachable for another reason".
 *
 * It never touches the network or a process itself: the CLI/daemon runs the
 * argv. Kept I/O-free so the classification is unit-testable.
 */

export type AccessProbeVerdict =
  /** The command succeeded: the Access login is valid and the host answers. */
  | "ok"
  /** The SSH client failed in a way that looks like an expired/denied Access
   *  token (rather than a dead host): a relogin may fix it. */
  | "auth_expired"
  /** Timeout, DNS failure, connection refused, … — a relogin would not help. */
  | "unreachable"

export interface AccessProbeResult {
  /** Process exit code, or null when it could not run / was killed. */
  status: number | null
  /** True when the probe hit its own timeout and was killed. */
  timedOut: boolean
  /** Captured stderr (lower-cased matching happens inside). */
  stderr?: string
  /** Captured stdout, for diagnostics. */
  stdout?: string
}

/**
 * The argv of a non-interactive probe: `BatchMode=yes` makes ssh fail instead
 * of prompting (a probe must never hang on a password), and `true` is the
 * cheapest remote command. The alias's own `~/.ssh/config` still applies.
 */
export function sshProbeArgs(host: string, timeoutSec = 15): string[] {
  if (!host.trim()) throw new Error("sshProbeArgs: a host (or configured ssh alias) is required")
  return ["-o", "BatchMode=yes", "-o", `ConnectTimeout=${Math.max(1, Math.floor(timeoutSec))}`, host, "true"]
}

/** Signals that the failure is an Access/SSH auth problem, not a dead host. */
const AUTH_HINT_RE =
  /(access|login|log in|token|unauthor|forbidden|denied|expired|no such identity|permission denied|401|403)/i

/** Connection-level failures where a relogin cannot help. */
const TRANSPORT_HINT_RE =
  /(timed out|timeout|connection refused|could not resolve|name or service not known|no route to host|network is unreachable|connection reset)/i

/**
 * Turn a probe result into a verdict. Success wins first; then an explicit
 * transport failure (timeout / refused / DNS) is `unreachable` even if the
 * message also mentions a login, because the host never answered. Anything
 * else — a non-zero exit with no transport signal — is treated as an auth
 * problem, which is the safe default for a silent Access expiry: probing again
 * after a relogin is cheap, and a relogin on a genuinely dead host is
 * harmless.
 */
export function classifyAccessProbe(result: AccessProbeResult): AccessProbeVerdict {
  if (result.status === 0 && !result.timedOut) return "ok"
  const text = `${result.stderr ?? ""}\n${result.stdout ?? ""}`
  if (result.timedOut || TRANSPORT_HINT_RE.test(text)) return "unreachable"
  if (AUTH_HINT_RE.test(text)) return "auth_expired"
  return "auth_expired"
}

/** Does this verdict call for a relogin attempt (when one is configured)? */
export function shouldRelogin(verdict: AccessProbeVerdict): boolean {
  return verdict === "auth_expired"
}
