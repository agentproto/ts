/**
 * HTTP write routes go through one browser-origin check by default (`guardBrowserOrigin`, applied in `http-server.ts`
 * next to the cross-origin read gate). A route is exempt only when it has its own gate and a contract that gate keeps
 * (its own status codes), so the check in front of it would change what a caller sees. Each entry says why. A route not
 * listed here, including one added later, is checked.
 */

export interface WriteOriginExemption {
  /** A path, matched as itself or as a parent of the request path (`/mcp` covers `/mcp/caller/x`). */
  readonly path: string
  readonly reason: string
}

const OWN_TOKEN_GATE = "every write served under it calls the per-boot token check before any effect, and answers 401"

export const WRITE_ORIGIN_EXEMPTIONS: readonly WriteOriginExemption[] = [
  { path: "/mcp", reason: "the MCP endpoints run their own origin check and their own authorization" },
  { path: "/apps", reason: "app routes are gated by app call tokens, link sessions and per-app origin rules, and panels call them from their own origin" },
  { path: "/approvals", reason: "the approvals routes run the browser-origin check themselves, with the link-session and web-origin rules" },
  { path: "/sessions", reason: OWN_TOKEN_GATE },
  { path: "/files/upload", reason: OWN_TOKEN_GATE },
  { path: "/mcp-app-sandbox/views", reason: OWN_TOKEN_GATE },
  { path: "/host", reason: OWN_TOKEN_GATE },
  { path: "/workspaces", reason: OWN_TOKEN_GATE },
  { path: "/config", reason: OWN_TOKEN_GATE },
  { path: "/mcps", reason: OWN_TOKEN_GATE },
  { path: "/user-presets", reason: OWN_TOKEN_GATE },
  { path: "/bundles", reason: OWN_TOKEN_GATE },
  { path: "/sandboxes", reason: OWN_TOKEN_GATE },
  { path: "/permissions", reason: OWN_TOKEN_GATE },
  { path: "/pairings", reason: OWN_TOKEN_GATE },
  { path: "/devices", reason: OWN_TOKEN_GATE },
  { path: "/providers", reason: OWN_TOKEN_GATE },
  { path: "/inbound", reason: "inbound webhooks are called by providers and bridges, which may send an Origin; the daemon bearer or the per-endpoint signature is the credential" },
  { path: "/sudo", reason: "the sudo routes demand the daemon bearer and refuse any request that carries an Origin" },
  { path: "/debug", reason: "heap diagnostics demand the daemon bearer or a local call with no Origin, and answer 401 otherwise" },
]

const covers = (exempt: string, path: string): boolean => path === exempt || path.startsWith(`${exempt}/`)

/** Must this request pass the browser-origin check before any route sees it? Every method but GET, HEAD and OPTIONS, unless the route is exempt. */
export function writeNeedsOriginCheck(method: string | undefined, path: string): boolean {
  const m = (method ?? "GET").toUpperCase()
  if (m === "GET" || m === "HEAD" || m === "OPTIONS") return false
  return !WRITE_ORIGIN_EXEMPTIONS.some(e => covers(e.path, path))
}
