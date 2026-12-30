import { timingSafeEqual } from "node:crypto"
import { constants } from "node:fs"
import { open } from "node:fs/promises"
import type { IncomingMessage, ServerResponse } from "node:http"
import type { Duplex } from "node:stream"

import type { LauncherSetting } from "../../apps/owner-opening/settings.js"
import { PUBLIC_BASE_HEADER, resolvePublicBase } from "../../public-origins.js"
import { rejectUpgrade } from "../http-pty-websocket.js"
import { readBoundedJson } from "../http-request-body.js"
import type { RuntimeHttpServerOptions } from "../http-server-options.js"
import { isLocalNetworkHost } from "../local-network-host.js"
import { landingSegments, MAX_OPEN_BODY_BYTES, ownerOpeningFor, type OwnerOpeningHost } from "./owner-opening.js"
import { HOST_SCOPE_HEADER } from "./shared.js"

export async function prepareOwnerLauncher(
  opts: RuntimeHttpServerOptions,
  isDirectLoopback: (req: IncomingMessage) => boolean,
) {
  let launcher = await ownerOpeningFor(opts)?.launcherSetting()
  const launcherConflict = launcher && launcherHostConflict(launcher, [
    process.env.AGENTPROTO_PUBLIC_HTTP_ORIGIN ?? "",
    ...(opts.tunnels?.list() ?? []).filter(tunnel => tunnel.targetPort === opts.port &&
      (tunnel.status === "starting" || tunnel.status === "active")).flatMap(tunnel => [
      tunnel.publicUrl,
      ...(tunnel.hostname ? [`https://${tunnel.hostname}`] : []),
      ...(tunnel.hostnames ?? []).map(name => `https://${name}`),
    ]),
  ])
  if (launcherConflict === "local") {
    console.warn("Owner launcher disabled: a dedicated, non-local hostname is required")
    launcher = undefined
  } else if (launcherConflict) {
    console.warn("Owner launcher disabled: hostname conflicts with an app interface hostname")
  }

  return {
    async handleHttp(req: IncomingMessage, res: ServerResponse, path: string): Promise<boolean> {
      if (launcher && reachedLauncherHost(launcher, req)) {
        res.writeHead(421, { "content-type": "application/json", "cache-control": "no-store" })
        res.end(JSON.stringify({ error: "launcher_host_reserved" }))
        return true
      }
      return handleOwnerLauncher(opts, launcherConflict ? undefined : launcher, req, res, path, isDirectLoopback(req))
    },
    rejectUpgrade(req: IncomingMessage, socket: Duplex): boolean {
      if (launcher && reachedLauncherHost(launcher, req)) {
        rejectUpgrade(socket, 403, "launcher_host_reserved")
        return true
      }
      return false
    },
  }
}

function hostname(base: string): string | undefined {
  try {
    return new URL(base).hostname.replace(/\.$/, "")
  } catch {
    return undefined
  }
}

export function launcherHostConflict(launcher: LauncherSetting, bases: readonly string[]): "local" | "public" | undefined {
  const name = hostname(launcher.origin)
  if (!name || isLocalNetworkHost(name)) return "local"
  return bases.some(base => hostname(base) === name) ? "public" : undefined
}

export function reachedLauncherHost(launcher: LauncherSetting, req: IncomingMessage): boolean {
  const name = hostname(launcher.origin)
  return hostname(resolvePublicBase(req.headers, "").origin) === name ||
    hostname(`http://${req.headers.host}`) === name
}

async function credentialMatches(file: string, header: string | undefined): Promise<boolean> {
  const candidate = /^Launcher ([A-Za-z0-9_-]{43})$/.exec(header ?? "")?.[1]
  if (!candidate) return false
  try {
    const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const stat = await handle.stat()
      if (!stat.isFile() || (process.getuid && stat.uid !== process.getuid()) || (stat.mode & 0o777) !== 0o600 || stat.size > 44) return false
      const value = (await handle.readFile("utf8")).replace(/\n$/, "")
      return /^[A-Za-z0-9_-]{43}$/.test(value) && timingSafeEqual(Buffer.from(value), Buffer.from(candidate))
    } finally {
      await handle.close()
    }
  } catch {
    return false
  }
}

export async function handleOwnerLauncher(
  host: OwnerOpeningHost,
  launcher: LauncherSetting | undefined,
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  loopback: boolean,
): Promise<boolean> {
  const exchange = path === "/owner-launcher/exchange"
  if (!exchange && path !== "/owner-launcher/launch") return false
  const route = exchange ? "launcher_exchange" : "launch"
  const send = (status: number, body: object): true => {
    res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", "referrer-policy": "no-referrer" })
    res.end(JSON.stringify(body))
    return true
  }
  const svc = ownerOpeningFor(host)
  const fail = (status: number, error: string) => {
    svc?.audit({ ok: false, route, reason: error, ip: req.socket.remoteAddress })
    return send(status, { ok: false, error })
  }
  if (!svc || !launcher) return fail(404, "launcher_disabled")
  const relay = !loopback || req.headers[HOST_SCOPE_HEADER] !== undefined || req.headers[PUBLIC_BASE_HEADER] !== undefined
  if (relay || req.headers.origin !== launcher.origin) {
    svc.auditLauncherIngressRefusal(route, relay ? "launcher_direct_loopback_required" : "launcher_origin_denied")
    return send(403, { ok: false, error: "launcher_origin_denied" })
  }
  if (req.method !== "POST") return fail(405, "method_not_allowed")
  if (!/^application\/json\b/i.test(req.headers["content-type"] ?? "")) return fail(415, "unsupported_media_type")
  const live = await svc.launcherSetting()
  if (!live || live.origin !== launcher.origin) return fail(404, "launcher_disabled")
  if (!await credentialMatches(live.credentialFile, req.headers.authorization)) return fail(403, "launcher_credential_denied")
  if (!svc.postLimiter.take(exchange ? "owner-launcher-exchange" : "owner-launcher-launch", svc.now())) return fail(429, "rate_limited")
  let body: unknown
  try {
    body = await readBoundedJson(req, MAX_OPEN_BODY_BYTES)
  } catch {
    return fail(400, "bad_request")
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) return fail(400, "bad_request")
  const data = body as Record<string, unknown>
  if (exchange) {
    if (typeof data.proof !== "string") return fail(400, "bad_request")
    const result = await svc.startLauncher(data.proof, live, req.socket.remoteAddress, data.button)
    return send(result.ok ? 200 : result.error === "busy" ? 503 : 403, result)
  }
  if (typeof data.grant !== "string" || typeof data.appId !== "string") return fail(400, "bad_request")
  const result = await svc.launch(data.grant, data.appId, live, req.socket.remoteAddress)
  if (!result.ok) return send(result.error === "launcher_limit" ? 429 : 403, result)
  const landing = landingSegments(host.appRegistry, encodeURIComponent(result.appId))
  const base = resolvePublicBase(req.headers).baseUrl
  const suffix = landing.length ? `/${landing.map(encodeURIComponent).join("/")}` : ""
  const url = `${base}/apps/${encodeURIComponent(result.appId)}/ui${suffix}#ownerCode=${encodeURIComponent(result.code)}`
  return send(200, { ok: true, url, expiresAtMs: result.expiresAtMs, appId: result.appId })
}
