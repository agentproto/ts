import { spawnSync } from "node:child_process"
import { CLOUDFLARED_MISSING } from "@agentproto/runtime/cloudflare-tunnel-engine"

/** Install hints shown when the cloudflared binary is missing (shared with the runtime providers). */
export const CLOUDFLARED_INSTALL_HINT = CLOUDFLARED_MISSING

/** True when `cloudflared` is executable on this machine's PATH. */
export function cloudflaredOnPath(): boolean {
  const r = spawnSync("cloudflared", ["--version"], { timeout: 3_000, stdio: "ignore" })
  return r.status === 0 && !r.error
}

/** Built-in provider slugs whose tunnel is carried by local cloudflared. */
export function providerNeedsCloudflared(provider: string | undefined): boolean {
  const slug = (provider ?? "quick").toLowerCase()
  return (
    slug === "quick" ||
    slug === "cloudflare-quick" ||
    slug === "named" ||
    slug === "cloudflare-named" ||
    slug === "cloudflare-managed" ||
    slug === "cloudflare-provisioned" ||
    slug === "cloudflare-token"
  )
}

/**
 * True when the daemon URL points at this machine. A loopback URL can still
 * be an SSH port-forward to a remote daemon; set
 * AGENTPROTO_TUNNEL_SKIP_BINARY_CHECK=1 to skip the local binary preflight.
 */
export function isLoopbackDaemonUrl(daemonUrl: string): boolean {
  try {
    const host = new URL(daemonUrl).hostname.toLowerCase()
    return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]"
  } catch {
    return false
  }
}

/** The caller opted out of the local binary preflight (forwarded/remote daemon). */
export function skipLocalBinaryCheck(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = env.AGENTPROTO_TUNNEL_SKIP_BINARY_CHECK
  return value === "1" || value === "true"
}
