/**
 * A stand-in for the provisioning service, for tests only. It is NOT the real
 * service: it states the contract (docs/design/phone-connect-provisioning.md)
 * as executable checks. Nothing here proves a live tunnel.
 */
import { createHash, randomBytes } from "node:crypto"
import { request } from "node:http"

import type { FetchLike } from "../../../remote-providers/cloudflare-api.js"

export const ROOT = "doors.example.test"

const reply = (status: number, body: unknown) => ({
  status,
  ok: status >= 200 && status < 300,
  headers: { get: () => null },
  json: async () => body,
  text: async () => JSON.stringify(body),
})

interface Reservation {
  installation: string
  /** The authorization that wrote it last. */
  token: string
  hostname: string
  service: string | null
  expiresAt: number
}

/** What the edge and the connector do with a request for a door: forward it to the target, with the public host. */
function edge(target: string, url: URL): ReturnType<FetchLike> {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port: new URL(target).port, path: url.pathname, headers: { host: url.host }, setHost: false }, res => {
      let body = ""
      res.on("data", (c: Buffer) => (body += c.toString()))
      res.on("end", () => resolve({ status: res.statusCode!, ok: res.statusCode === 200, headers: { get: () => null }, json: async () => JSON.parse(body) as unknown, text: async () => body }))
    })
    req.on("error", () => resolve(reply(502, { error: "bad_gateway" })))
    req.on("timeout", reject)
    req.end()
  })
}

export class FakeProvisioner {
  private t = 1_000_000
  constructor(private readonly clockFn?: () => number) {}
  get now(): number {
    return this.clockFn ? this.clockFn() : this.t
  }
  /** Every request, for assertions (bodies of exchanges are not kept). */
  readonly requests: Array<{ method: string; path: string; auth?: string }> = []
  readonly reservations = new Map<string, Reservation>() // by installation
  private readonly tokens = new Map<string, { installation: string; expiresAt: number; revoked: boolean }>()
  /** Telegram proofs the service accepts: proof -> { bot, owner installation }. */
  readonly validProofs = new Map<string, { botId: string; installationId: string }>()
  offline = false
  /** A misconfigured service: what the edge forwards to, instead of what the PUT asked for. */
  forwardTo: string | undefined
  /** The `leaseSeconds` of each PUT, as the client sent it (undefined when absent). */
  readonly leasesAsked: Array<number | undefined> = []
  /** The contract: revoking an authorization deletes its reservation. False = a service that does not, yet. */
  revokeFrees = true
  /** Called when a deletion removes a reservation, with the authorization that asked and the one that wrote it. */
  onDeleted: ((by: string, writtenBy: string) => void) | undefined

  fetch: FetchLike = async (input, init) => {
    if (this.offline) throw new TypeError("fetch failed")
    const url = new URL(input)
    // the public address of a door: the edge, not the service
    const door = [...this.reservations.values()].find(r => r.hostname === url.hostname)
    if (door) return edge(this.forwardTo ?? door.service!, url)
    const method = init?.method ?? "GET"
    const auth = init?.headers?.authorization
    this.requests.push({ method, path: url.pathname, ...(auth ? { auth } : {}) })
    this.sweep()

    if (url.pathname === "/v1/authorizations" && method === "POST") {
      const b = JSON.parse(init!.body!) as { botId: string; installationId: string; openingId: string; proof: string; possession: string }
      const known = this.validProofs.get(b.proof)
      const expectedPossession = `sig:${b.installationId}:${b.openingId}.${createHash("sha256").update(b.proof).digest("base64url")}`
      if (!known || known.botId !== b.botId || known.installationId !== b.installationId) return reply(403, { error: "proof_refused" })
      if (b.possession !== expectedPossession) return reply(403, { error: "possession_refused" })
      const token = `pca_${randomBytes(12).toString("hex")}`
      const expiresAt = this.now + 35 * 60_000
      this.tokens.set(token, { installation: b.installationId, expiresAt, revoked: false })
      return reply(200, { authorization: token, expiresAt: new Date(expiresAt).toISOString() })
    }

    const bearer = auth?.startsWith("Bearer ") ? auth.slice(7) : ""
    const t = this.tokens.get(bearer)
    // An authorization may still delete its own reservation for ten minutes after it ends.
    const usable = t && !t.revoked && t.expiresAt > this.now
    const mayDelete = t && !t.revoked && t.expiresAt + 10 * 60_000 > this.now

    if (url.pathname === "/v1/authorizations/current" && method === "DELETE") {
      if (!t) return reply(401, { error: "unauthorized" })
      t.revoked = true
      // only the reservation this authorization wrote, never one a later opening wrote for the same installation
      if (this.revokeFrees && this.reservations.get(t.installation)?.token === bearer) this.reservations.delete(t.installation)
      return reply(204, null)
    }

    if (url.pathname.startsWith("/v1/tunnels/")) {
      const key = decodeURIComponent(url.pathname.split("/").pop()!)
      if (method === "PUT") {
        if (!usable) return reply(401, { error: "unauthorized" })
        if (key !== "phone-connect") return reply(403, { error: "one_tunnel_per_installation" })
        const b = JSON.parse(init!.body!) as { service: string | null; hostnames: string[]; root?: string; leaseSeconds?: number }
        if (b.hostnames.length > 0) return reply(403, { error: "hostname_not_allowed" })
        if (b.root !== undefined && b.root !== ROOT) return reply(403, { error: "root_not_allowed" })
        this.leasesAsked.push(b.leaseSeconds)
        const lease = Math.min(b.leaseSeconds ?? 1800, 1800) * 1000
        const hostname = `d${createHash("sha256").update(t.installation).digest("hex").slice(0, 12)}.${ROOT}`
        this.reservations.set(t.installation, { installation: t.installation, token: bearer, hostname, service: b.service, expiresAt: this.now + lease })
        return reply(200, { tunnelId: `tun-${t.installation}`, hostnames: [hostname], token: "connector-secret" })
      }
      if (method === "DELETE") {
        if (!mayDelete) return reply(401, { error: "unauthorized" })
        const r = this.reservations.get(t.installation)
        if (key !== "phone-connect" || !r) return reply(404, { error: "not_found" })
        this.reservations.delete(t.installation)
        this.onDeleted?.(bearer, r.token)
        return reply(204, null)
      }
    }
    return reply(404, { error: "no_route" })
  }

  /** Time passes for the service: expired reservations disappear on their own. */
  advance(ms: number): void {
    if (!this.clockFn) this.t += ms
    this.sweep()
  }

  private sweep(): void {
    for (const [k, r] of this.reservations) if (r.expiresAt <= this.now) this.reservations.delete(k)
  }

  /** Registers a proof for an installation and returns what the host sends. */
  proofFor(botId: string, installationId: string, proof = `proof-${randomBytes(6).toString("hex")}`): string {
    this.validProofs.set(proof, { botId, installationId })
    return proof
  }
}

/** The installation's signature, as the fake expects it. */
export const signFor = (installationId: string) => async (payload: string): Promise<string> => `sig:${installationId}:${payload}`
