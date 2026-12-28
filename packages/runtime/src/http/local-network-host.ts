/** Local-network name suffixes, including a bare name such as localhost. */
export const LOCAL_HOST_SUFFIX = /\.(localhost|local|internal|localdomain|lan|home|corp|home\.arpa|intranet|private)$/

/** The URL parser has already canonicalized the name, with any IPv6 literal still bracketed. */
export function isLocalNetworkHost(host: string): boolean {
  if (LOCAL_HOST_SUFFIX.test(`.${host}`) || !host.includes(".") && !host.startsWith("[")) return true
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) {
    const [a, b] = host.split(".").map(Number) as [number, number]
    return (
      a === 127 || a === 0 || a === 10 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 198 && (b === 18 || b === 19))
    )
  }
  // Treat IPv6 literals conservatively, including mapped addresses and local ranges.
  return host.startsWith("[")
}
