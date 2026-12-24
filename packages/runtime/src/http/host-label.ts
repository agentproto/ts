/** The two small readings of a `Host` header both the MCP App sandbox and the apps served on their own origin share. */

/** `Host` header → name and port (the port is `""` when the header has none). */
export function splitHost(hostHeader: string | undefined): { name: string; port: string } | null {
  if (!hostHeader) return null
  const host = hostHeader.toLowerCase()
  const m = /^(\[[^\]]+\]|[^:]+)(?::(\d+|\*))?$/.exec(host)
  if (!m) return null
  return { name: m[1] ?? "", port: m[2] ?? "" }
}

/** Lowercase, no trailing dot (`a.example.com.` and `a.example.com` are the same host). */
export function canonName(name: string): string {
  return name.toLowerCase().replace(/\.+$/, "")
}
