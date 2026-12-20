import { type IncomingMessage, type ServerResponse } from "node:http"
import type { TunnelRegistry } from "../../tunnels/registry.js"
import { setupTunnelProvider, tunnelLogin, tunnelLoginState } from "../../tunnels/adapters.js"
import { readJsonBody } from "../http-request-body.js"

/**
 * /tunnels routes — create, list, get, and stop public tunnels.
 * Returns `true` when it handled the request so the dispatcher
 * skips the 404 path.
 *
 *   GET    /tunnels              → { tunnels: TunnelDescriptor[] }
 *   POST   /tunnels              → TunnelDescriptor (creates a new tunnel)
 *   GET    /tunnels/:id          → TunnelDescriptor
 *   DELETE /tunnels/:id          → { ok, tunnelId }  (stop)
 *   DELETE /tunnels/:id?purge=true → { ok, tunnelId, deleted } (stop + delete remote state)
 *   POST   /tunnels/:id/revoke   → TunnelDescriptor (fresh signed link, tunnel stays up)
 *   POST   /tunnels/:id/start    → TunnelDescriptor (start/restart an existing tunnel in place)
 *   POST   /tunnels/login        { slug, logout? } → device-login prompt / state (no token)
 *   GET    /tunnels/login?slug=  → login state, never starts a login
 *   PUT    /tunnels/providers/:slug  { …fields } → setup_tunnel_provider over HTTP
 *   POST   /tunnels/:id/hostnames            → TunnelDescriptor (swap: add `hostname`)
 *   DELETE /tunnels/:id/hostnames/:hostname  → TunnelDescriptor (swap: retire it)
 */
export async function handleTunnels(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  registry: TunnelRegistry,
): Promise<boolean> {
  const json = (status: number, body: unknown): void => {
    res.writeHead(status, { "content-type": "application/json" })
    res.end(JSON.stringify(body))
  }

  if (path === "/tunnels" && req.method === "GET") {
    const urlStr = req.url ?? ""
    const qs = urlStr.includes("?")
      ? new URLSearchParams(urlStr.slice(urlStr.indexOf("?") + 1))
      : new URLSearchParams()
    const onlyActive = qs.get("onlyActive") === "true"
    let tunnels = registry.list()
    if (onlyActive) {
      tunnels = tunnels.filter(
        t => t.status === "starting" || t.status === "active",
      )
    }
    json(200, { tunnels })
    return true
  }

  if (path === "/tunnels" && req.method === "POST") {
    const body = await readJsonBody(req)
    if (!body || typeof body !== "object") {
      json(400, { error: "invalid_body" })
      return true
    }
    const b = body as Record<string, unknown>
    const targetPort =
      typeof b.targetPort === "number" && b.targetPort > 0
        ? Math.floor(b.targetPort)
        : null
    if (!targetPort) {
      json(400, {
        error: "missing_targetPort",
        message: "body must include `targetPort` (integer 1-65535)",
      })
      return true
    }
    try {
      const desc = await registry.create({
        targetPort,
        // Any provider slug (built-in, legacy alias, or third-party) — the
        // registry resolves/validates it and surfaces an unknown slug as a
        // create_failed error below.
        ...(typeof b.provider === "string" ? { provider: b.provider } : {}),
        ...(typeof b.name === "string" ? { name: b.name } : {}),
        ...(typeof b.label === "string" ? { label: b.label } : {}),
        ...(typeof b.targetHost === "string" ? { targetHost: b.targetHost } : {}),
        ...(typeof b.autostart === "boolean" ? { autostart: b.autostart } : {}),
        ...(b.role === "ingress" ? { role: "ingress" as const } : {}),
        ...(typeof b.hostname === "string" ? { hostname: b.hostname } : {}),
        ...(typeof b.root === "string" ? { root: b.root } : {}),
        ...(typeof b.tunnelId === "string" ? { tunnelId: b.tunnelId } : {}),
        ...(typeof b.credentialsFile === "string"
          ? { credentialsFile: b.credentialsFile }
          : {}),
        ...(typeof b.ttl === "string" ? { ttl: b.ttl } : {}),
        ...(b.public === true ? { public: true } : {}),
      })
      json(201, desc)
    } catch (err) {
      json(500, {
        error: "create_failed",
        message: err instanceof Error ? err.message : String(err),
      })
    }
    return true
  }

  // Device login for providers that act on the user's behalf
  // (cloudflare-provisioned). Same logic as the `tunnel_login` MCP tool;
  // returns the prompt / state, never a token. POST begins (or continues)
  // a login; GET only reads the state.
  if (path === "/tunnels/login" && req.method === "POST") {
    const body = (await readJsonBody(req)) as Record<string, unknown> | null
    const slug = typeof body?.slug === "string" ? body.slug : ""
    if (!slug) {
      json(400, { error: "missing_slug", message: "body must include `slug`" })
      return true
    }
    const result = await tunnelLogin(slug, { ...(body?.logout === true ? { logout: true } : {}) })
    json("error" in result ? 400 : 200, result)
    return true
  }
  if (path === "/tunnels/login" && req.method === "GET") {
    const slug = new URL(req.url ?? "/", "http://localhost").searchParams.get("slug") ?? ""
    if (!slug) {
      json(400, { error: "missing_slug", message: "query must include `slug`" })
      return true
    }
    const result = await tunnelLoginState(slug)
    json("error" in result ? 400 : 200, result)
    return true
  }

  // Same as the `setup_tunnel_provider` MCP tool: fields are validated by the
  // provider and stored 0600; the response never echoes a value. Behind the
  // same gate as every other route (`tunnelBearerAllowed` runs before any
  // dispatch): loopback, or the tunnel bearer once remote mode is on.
  const providerSetup = path.match(/^\/tunnels\/providers\/([^/]+)$/)
  if (providerSetup && req.method === "PUT") {
    let slug: string
    try {
      slug = decodeURIComponent(providerSetup[1] ?? "")
    } catch {
      json(400, { error: "bad_slug", message: "malformed provider slug" })
      return true
    }
    const body = (await readJsonBody(req)) as Record<string, unknown> | null
    const fields: Record<string, string> = {}
    for (const [k, v] of Object.entries(body ?? {})) if (typeof v === "string") fields[k] = v
    const result = await setupTunnelProvider(slug, fields)
    json(result.ok ? 200 : 400, result)
    return true
  }

  const startMatch = path.match(/^\/tunnels\/([^/]+)\/start$/)
  if (startMatch && req.method === "POST") {
    const rawIdOrName = decodeURIComponent(startMatch[1] ?? "")
    try {
      json(200, await registry.start(rawIdOrName))
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      if (/no tunnel\b/.test(message)) {
        json(404, { error: "tunnel_not_found", id: rawIdOrName, message })
      } else if (/already active/.test(message)) {
        json(409, { error: "tunnel_already_active", message })
      } else {
        json(500, { error: "start_failed", message })
      }
    }
    return true
  }

  const revokeMatch = path.match(/^\/tunnels\/([^/]+)\/revoke$/)
  if (revokeMatch && req.method === "POST") {
    const rawIdOrName = decodeURIComponent(revokeMatch[1] ?? "")
    try {
      const desc = registry.revoke(rawIdOrName)
      json(200, desc)
    } catch (err) {
      json(404, {
        error: "revoke_failed",
        message: err instanceof Error ? err.message : String(err),
      })
    }
    return true
  }

  const hostnamesMatch = path.match(/^\/tunnels\/([^/]+)\/hostnames(?:\/([^/]+))?$/)
  if (hostnamesMatch) {
    const idOrName = decodeURIComponent(hostnamesMatch[1] ?? "")
    try {
      if (req.method === "POST" && !hostnamesMatch[2]) {
        const body = (await readJsonBody(req)) as Record<string, unknown> | null
        const hostname = typeof body?.hostname === "string" ? body.hostname : ""
        if (!hostname) {
          json(400, { error: "missing_hostname", message: "body must include `hostname`" })
          return true
        }
        json(200, await registry.addHostname(idOrName, hostname))
        return true
      }
      if (req.method === "DELETE" && hostnamesMatch[2]) {
        json(
          200,
          await registry.removeHostname(idOrName, decodeURIComponent(hostnamesMatch[2])),
        )
        return true
      }
    } catch (err) {
      json(400, {
        error: "hostname_change_failed",
        message: err instanceof Error ? err.message : String(err),
      })
      return true
    }
    return false
  }

  const tunnelMatch = path.match(/^\/tunnels\/([^/]+)$/)
  if (!tunnelMatch) return false
  const rawIdOrName = decodeURIComponent(tunnelMatch[1] ?? "")

  if (req.method === "GET") {
    const desc = registry.findByIdOrName(rawIdOrName)
    if (!desc) {
      json(404, { error: "tunnel_not_found", id: rawIdOrName })
      return true
    }
    json(200, desc)
    return true
  }

  if (req.method === "DELETE") {
    const urlStr = req.url ?? ""
    const purge =
      urlStr.includes("?") &&
      new URLSearchParams(urlStr.slice(urlStr.indexOf("?") + 1)).get("purge") === "true"
    if (purge) {
      try {
        const deleted = await registry.delete(rawIdOrName)
        if (!deleted) {
          json(404, { error: "tunnel_not_found", id: rawIdOrName })
          return true
        }
        json(200, { ok: true, tunnelId: rawIdOrName, deleted: true })
      } catch (err) {
        json(500, {
          error: "delete_failed",
          message: err instanceof Error ? err.message : String(err),
        })
      }
      return true
    }
    const ok = await registry.stop(rawIdOrName)
    if (!ok) {
      json(404, { error: "tunnel_not_found", id: rawIdOrName })
      return true
    }
    json(200, { ok, tunnelId: rawIdOrName })
    return true
  }

  return false
}
