import { type IncomingMessage, type ServerResponse } from "node:http"
import type { PairingRegistry } from "../../devices/pairing-registry.js"
import { readJsonBody } from "../../http-request-body.js"

/**
 * /pairings routes — E2E daemon pairing (design: DESIGN §6):
 *   POST   /pairings/offer         → { ttlMinutes?, rendezvous? } mint offer
 *                                    → { url, fingerprint, rendezvous,
 *                                        rendezvousIsHostedDefault, expiresAt }
 *   GET    /pairings               → { pairings: [...] } (persisted only)
 *   GET    /pairings/pending       → { pending: [...] } (awaiting confirm)
 *   POST   /pairings/confirm       → { target } promote a pending pairing
 *   POST   /pairings/decline       → { target } drop a pending pairing
 *   DELETE /pairings/:fingerprint  → revoke by fingerprint (or name);
 *                                    `?force=1` keeps no tombstone
 *   POST   /pairings/purge-revoked → { target? } drop tombstones now (one, or all)
 *   POST   /pairings/reconnect     → re-dial the standing loops of offline pairings
 *
 * Mirrors the MCP `pair_offer` / `pair_list` / `pair_revoke` tools over the same
 * registry. Imitates the /permissions surface from #308.
 */
export async function handlePairings(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  registry: PairingRegistry,
): Promise<boolean> {
  const json = (status: number, body: unknown): void => {
    res.writeHead(status, { "content-type": "application/json" })
    res.end(JSON.stringify(body))
  }

  if (path === "/pairings/offer" && req.method === "POST") {
    const body = await readJsonBody(req)
    const b = body && typeof body === "object" ? (body as Record<string, unknown>) : {}
    const ttlMinutes = typeof b.ttlMinutes === "number" ? b.ttlMinutes : undefined
    const rendezvous = typeof b.rendezvous === "string" ? b.rendezvous : undefined
    const host = b.host === true
    try {
      const offer = await registry.createOffer({
        ...(ttlMinutes ? { ttlMs: ttlMinutes * 60_000 } : {}),
        ...(rendezvous ? { rendezvousUrl: rendezvous } : {}),
        ...(host ? { scope: "host" } : {}),
      })
      json(200, {
        url: offer.url,
        fingerprint: offer.fingerprint,
        rendezvous: offer.rendezvousUrl,
        rendezvousIsHostedDefault: offer.rendezvousIsHostedDefault,
        expiresAt: new Date(offer.exp * 1000).toISOString(),
        ...(offer.scope ? { scope: offer.scope } : {}),
      })
    } catch (err) {
      json(400, {
        error: "offer_failed",
        message: err instanceof Error ? err.message : String(err),
      })
    }
    return true
  }

  if (path === "/pairings" && req.method === "GET") {
    const pairings = (await registry.list()).map(p => ({
      name: p.name,
      fingerprint: p.fingerprint,
      createdAt: p.createdAt,
      lastSeen: p.lastSeen,
      rendezvous: p.rendezvousUrl,
      ...(p.legacy ? { legacy: true } : {}),
      ...(p.scope ? { scope: p.scope } : {}),
    }))
    json(200, { pairings })
    return true
  }

  if (path === "/pairings/pending" && req.method === "GET") {
    json(200, { pending: await registry.listPending() })
    return true
  }

  if ((path === "/pairings/confirm" || path === "/pairings/decline") && req.method === "POST") {
    const body = await readJsonBody(req)
    const b = body && typeof body === "object" ? (body as Record<string, unknown>) : {}
    const target = typeof b.target === "string" ? b.target : ""
    if (!target) {
      json(400, {
        error: "missing_target",
        message: "pass { target } (short code or full fingerprint; never a client name)",
      })
      return true
    }
    const result =
      path === "/pairings/confirm"
        ? await registry.confirmPending(target)
        : await registry.declinePending(target)
    if (!result.ok) {
      json(
        result.reason === "ambiguous" ? 409 : 404,
        { error: result.reason, message: result.message },
      )
      return true
    }
    json(
      200,
      path === "/pairings/confirm"
        ? { ok: true, confirmed: target }
        : { ok: true, declined: target },
    )
    return true
  }

  if (path === "/pairings/purge-revoked" && req.method === "POST") {
    if (!registry.purgeRevoked) {
      json(501, { error: "not_supported", message: "this pairing registry cannot purge revoked pairings" })
      return true
    }
    const body = await readJsonBody(req)
    const b = body && typeof body === "object" ? (body as Record<string, unknown>) : {}
    const target = typeof b.target === "string" && b.target.trim() ? b.target.trim() : undefined
    const purged = await registry.purgeRevoked(target)
    if (target && purged.length === 0) {
      json(404, { error: "not_found", message: `no revoked pairing matched "${target}"` })
      return true
    }
    json(200, { ok: true, purged })
    return true
  }

  if (path === "/pairings/reconnect" && req.method === "POST") {
    if (!registry.reconnect) {
      json(501, { error: "not_supported", message: "this pairing registry cannot reconnect" })
      return true
    }
    json(200, { ok: true, ...(await registry.reconnect()) })
    return true
  }

  const fpMatch = path.match(/^\/pairings\/([^/]+)$/)
  if (fpMatch && req.method === "DELETE") {
    const target = decodeURIComponent(fpMatch[1] ?? "")
    const forceParam = new URL(req.url ?? "/", "http://localhost").searchParams.get("force")
    const force = forceParam === "1" || forceParam === "true"
    const revoked = await registry.revoke(target, force ? { force: true } : undefined)
    if (!revoked) {
      json(404, { error: "not_found", message: `no pairing matched "${target}"` })
      return true
    }
    json(200, { ok: true, revoked: target, ...(force ? { force: true } : {}) })
    return true
  }

  if (
    path === "/pairings" ||
    path === "/pairings/offer" ||
    path === "/pairings/pending" ||
    path === "/pairings/confirm" ||
    path === "/pairings/decline" ||
    fpMatch
  ) {
    json(405, {
      error: "method_not_allowed",
      message:
        "POST /pairings/offer · GET /pairings · GET /pairings/pending · " +
        "POST /pairings/confirm · POST /pairings/decline · DELETE /pairings/:fingerprint[?force=1] · POST /pairings/purge-revoked · POST /pairings/reconnect",
    })
    return true
  }
  return false
}
