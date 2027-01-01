/**
 * Bind-address classification for the startup auth guard.
 *
 * The daemon refuses to bind a non-loopback address without effective auth.
 * This module answers the only question that guard needs: is this bind host
 * loopback-only?
 */

function normalizeBindHost(bind: string): string {
  let host = bind.trim().toLowerCase()
  // Bracketed IPv6 (e.g. "[::1]"); keep the inner host.
  if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1)
  // Strip a trailing zone id (fe80::1%lo0) — zone ids are not loopback.
  const zone = host.indexOf("%")
  if (zone !== -1) host = host.slice(0, zone)
  return host
}

function parseIpv4(host: string): [number, number, number, number] | undefined {
  const parts = host.split(".")
  if (parts.length !== 4) return undefined
  const nums: number[] = []
  for (const part of parts) {
    if (!/^\d+$/.test(part)) return undefined
    const n = Number(part)
    if (!Number.isInteger(n) || n < 0 || n > 255) return undefined
    // Reject non-canonical leading-zero forms like "01" (except "0") to avoid
    // ambiguity; bind addresses come from config/flags so be strict.
    if (part.length > 1 && part.startsWith("0")) return undefined
    nums.push(n)
  }
  return nums as [number, number, number, number]
}

function parseIpv4MappedIpv6(host: string): [number, number, number, number] | undefined {
  // Dotted form: ::ffff:127.0.0.1 (also expanded 0:0:0:0:0:ffff:127.0.0.1)
  const dotted = host.match(/^(?:[0-9a-f]{0,4}:)*ffff:(\d+\.\d+\.\d+\.\d+)$/i)
  if (dotted) return parseIpv4(dotted[1]!)

  // Hex form: ::ffff:7f00:1 (two 16-bit groups encoding the IPv4)
  const hex = host.match(/^(?:[0-9a-f]{0,4}:)*ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i)
  if (hex) {
    const hi = parseInt(hex[1]!, 16)
    const lo = parseInt(hex[2]!, 16)
    return [(hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff]
  }
  return undefined
}

/** True when `bind` names a loopback-only address (localhost, 127.0.0.0/8, ::1, or an IPv4-mapped loopback IPv6). */
export function isLoopbackBindAddress(bind: string): boolean {
  const host = normalizeBindHost(bind)
  if (host === "localhost" || host === "localhost.") return true
  if (host === "::1" || host === "0:0:0:0:0:0:0:1") return true
  const v4 = parseIpv4(host)
  if (v4) return v4[0] === 127
  const mapped = parseIpv4MappedIpv6(host)
  if (mapped) return mapped[0] === 127
  return false
}

export interface NonLoopbackBindAuthOptions {
  bind: string
  /** Whether an effective auth mechanism is configured at startup. */
  authConfigured: boolean
  /** Command to fix (shown in the error). */
  fixCommand: string
  /** Config key to fix (shown in the error). */
  fixConfigKey: string
}

/**
 * Returns an error message when a non-loopback bind is configured without
 * effective auth, else `undefined`. The message states what is missing and the
 * exact command/setting to fix it (no attack recipe).
 */
export function nonLoopbackBindAuthError(opts: NonLoopbackBindAuthOptions): string | undefined {
  if (isLoopbackBindAddress(opts.bind)) return undefined
  if (opts.authConfigured) return undefined
  return (
    `Refusing to bind agentproto serve to non-loopback address ${JSON.stringify(opts.bind)} without authentication. ` +
    `Set an auth token before binding beyond loopback: ${opts.fixCommand} ` +
    `(or set ${opts.fixConfigKey}).`
  )
}
