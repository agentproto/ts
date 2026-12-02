/**
 * `connectors()` of the Cloudflare tunnel provider (AIP-73): the edge's own list
 * of connectors for a tunnel, read through the API (a simulated one here, no
 * network). More than one is a CERTAIN conflict; the provider hands the list to
 * the ingress guard, which decides.
 */
import { describe, expect, it } from "vitest"

import { makeTokenResolver, type ManagedZoneConfig } from "../remote-providers/cloudflare-managed-config.js"
import { ManagedTunnelEngine } from "../remote-providers/cloudflare-managed-engine.js"
import { cloudflareManagedTunnelProvider } from "../remote-providers/cloudflare-managed.js"
import { FakeCloudflare } from "./helpers/fake-cloudflare.js"

const ZONES: ManagedZoneConfig[] = [{ zone: "example.com", accountId: "acct-a", tokenRef: "stored:ex" }]
const SERVICE = "http://127.0.0.1:8081"
const SPEC = { key: "hooks", hostnames: ["hooks.example.com"] }

function setup() {
  const cf = new FakeCloudflare([{ id: "zone-ex", name: "example.com", account: "acct-a", token: "tok" }])
  const engine = new ManagedTunnelEngine({ zones: ZONES, resolveToken: makeTokenResolver({ storedTokens: { ex: "tok" } }), fetch: cf.fetch })
  return { cf, engine }
}

describe("ManagedTunnelEngine.connectors", () => {
  it("lists the connectors Cloudflare registered, with their origin ip and start time", async () => {
    const { cf, engine } = setup()
    await engine.reconcile(SPEC, SERVICE)
    cf.tunnels[0]!.connectors = [
      { id: "c1", run_at: "2026-01-01T00:00:00Z", conns: [{ origin_ip: "203.0.113.7" }] },
      { id: "c2", conns: [{}] },
    ]
    expect(await engine.connectors(SPEC)).toEqual([
      { id: "c1", originIp: "203.0.113.7", startedAt: "2026-01-01T00:00:00Z" },
      { id: "c2" },
    ])
  })

  it("is read-only: an unknown tunnel has no connector and nothing gets created", async () => {
    const { cf, engine } = setup()
    expect(await engine.connectors(SPEC)).toEqual([])
    expect(cf.requests.every(r => r.method === "GET")).toBe(true)
    expect(cf.liveTunnels()).toHaveLength(0)
  })

  it("surfaces an API failure instead of reporting no connector", async () => {
    const { cf, engine } = setup()
    await engine.reconcile(SPEC, SERVICE)
    cf.failures.push({ method: "GET", path: /connections$/, status: 500, once: true })
    await expect(engine.connectors(SPEC)).rejects.toThrow(/500/)
  })
})

describe("cloudflare-managed provider connectors()", () => {
  it("is part of the provider contract and reads the same list", async () => {
    const cf = new FakeCloudflare([{ id: "zone-ex", name: "example.com", account: "acct-a", token: "tok" }])
    const provider = cloudflareManagedTunnelProvider(
      { zones: JSON.stringify(ZONES), zoneTokens: JSON.stringify({ ex: "tok" }) },
      { fetch: cf.fetch },
    )
    const engine = new ManagedTunnelEngine({ zones: ZONES, resolveToken: makeTokenResolver({ storedTokens: { ex: "tok" } }), fetch: cf.fetch })
    await engine.reconcile(SPEC, SERVICE)
    cf.tunnels[0]!.connectors = [{ id: "a" }, { id: "b" }]
    expect((await provider.connectors!(SPEC)).map(c => c.id)).toEqual(["a", "b"])
  })
})
