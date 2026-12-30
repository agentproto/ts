import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { assertTokenTunnelNeedsFixedBearer } from "../tunnels/registry-support.js"
import { TunnelRegistry } from "../tunnels/registry.js"

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tunnel-token-guard-"))
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

describe("cloudflare-token fixed-bearer guard", () => {
  it("refuses cloudflare-token unless the daemon's fixed bearer token is active", () => {
    const desc = { provider: "cloudflare-token" }
    expect(() => assertTokenTunnelNeedsFixedBearer(undefined, desc)).toThrow(/fixed bearer token active/)
    expect(() =>
      assertTokenTunnelNeedsFixedBearer({ port: 18790, isProtected: () => true, fixedBearerActive: () => false }, desc),
    ).toThrow(/fixed bearer token active/)
    expect(() =>
      assertTokenTunnelNeedsFixedBearer({ port: 18790, isProtected: () => true, fixedBearerActive: () => true }, desc),
    ).not.toThrow()
    // Other providers are governed by their own access guard.
    expect(() =>
      assertTokenTunnelNeedsFixedBearer(
        { port: 18790, isProtected: () => true, fixedBearerActive: () => false },
        { provider: "cloudflare-provisioned" },
      ),
    ).not.toThrow()
  })

  it("TunnelRegistry.create/start refuses the provider without a fixed bearer and never calls start", async () => {
    const tokenFile = join(dir, "token")
    writeFileSync(tokenFile, "connector-token-secret-0123456789abcdef\n", { mode: 0o600 })
    const creds = { hostname: "daemon.example.test", connectorTokenFile: tokenFile }
    let started = 0
    let fixed = false
    class Registry extends TunnelRegistry {
      protected override async pickProviderForTest(): Promise<never> {
        return {
          id: "mock",
          async start() {
            started++
            return { publicUrl: "https://daemon.example.test", pid: null, hostnames: ["daemon.example.test"] }
          },
          async stop() {},
        } as never
      }
    }
    const registry = new Registry({
      persistPath: join(dir, "tunnels.json"),
      workspace: dir,
      readCreds: async slug => (slug === "cloudflare-token" ? creds : null),
      gatewayGuard: {
        port: 18790,
        isProtected: () => true,
        fixedBearerActive: () => fixed,
      },
    })
    try {
      await expect(
        registry.create({ provider: "cloudflare-token", targetPort: 18790, hostname: "daemon.example.test" }),
      ).rejects.toThrow(/fixed bearer token active/)
      expect(started).toBe(0)
      expect(registry.list()).toEqual([])

      fixed = true
      const created = await registry.create({
        provider: "cloudflare-token",
        targetPort: 18790,
        hostname: "daemon.example.test",
      })
      expect(started).toBe(1)
      await registry.stop(created.id)

      fixed = false
      await expect(registry.start(created.id)).rejects.toThrow(/fixed bearer token active/)
      expect(started).toBe(1)
      expect(registry.get(created.id)?.status).toBe("error")
    } finally {
      await registry.shutdown()
    }
  })
})
