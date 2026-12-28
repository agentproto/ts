import { spawnSync } from "node:child_process"

/** Install hints shown when the cloudflared binary is missing. */
export const CLOUDFLARED_INSTALL_HINT =
  "cloudflared not found on PATH. Install it first:\n" +
  "  macOS:    brew install cloudflared\n" +
  "  Linux:    https://pkg.cloudflare.com/index.html\n" +
  "  Windows:  winget install --id Cloudflare.cloudflared\n" +
  "Or download a prebuilt binary from https://github.com/cloudflare/cloudflared/releases."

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
    slug === "cloudflare-provisioned"
  )
}

/** True when the daemon URL points at this machine (so its PATH is ours). */
export function isLoopbackDaemonUrl(daemonUrl: string): boolean {
  try {
    const host = new URL(daemonUrl).hostname.toLowerCase()
    return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]"
  } catch {
    return false
  }
}
