/**
 * The tunnel registry's part of ingress ownership (AIP-73): the `ingress` role
 * on a tunnel, `onChange` (what lets the daemon repoint hooks when the
 * designated address moves) and `connectors()` passed through from the provider.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { TunnelRegistry } from "../tunnels/registry.js"
import type { RemoteProvider, TunnelConnector } from "../remote-providers/types.js"

let tmp: string
const live: TunnelRegistry[] = []

function makeRegistry(connectors?: TunnelConnector[]) {
  const provider: RemoteProvider = {
    id: "mock",
    async start() {
      return { publicUrl: "https://hooks.example.com", pid: 1 }
    },
    async stop() {},
    ...(connectors ? { connectors: async () => connectors } : {}),
  }
  const reg = new (class extends TunnelRegistry {
    protected override async pickProviderForTest(): Promise<RemoteProvider> {
      return provider
    }
  })({ persistPath: join(tmp, "tunnels.json"), workspace: tmp })
  live.push(reg)
  return reg
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "tunnel-ingress-"))
})
afterEach(async () => {
  for (const r of live.splice(0)) await r.shutdown()
  rmSync(tmp, { recursive: true, force: true })
})

describe("TunnelRegistry ingress support", () => {
  it("keeps the `ingress` role on the descriptor", async () => {
    const reg = makeRegistry()
    const d = await reg.create({ targetPort: 7777, public: true, role: "ingress" })
    expect(reg.get(d.id)?.role).toBe("ingress")
    const plain = await reg.create({ targetPort: 7778, public: true })
    expect(reg.get(plain.id)?.role).toBeUndefined()
  })

  it("tells listeners about every change, and stops after unsubscribe", async () => {
    const reg = makeRegistry()
    let n = 0
    const off = reg.onChange(() => void n++)
    const d = await reg.create({ targetPort: 7777, public: true })
    expect(n).toBeGreaterThan(0)
    const seen = n
    await reg.stop(d.id)
    expect(n).toBeGreaterThan(seen)
    off()
    const after = n
    await reg.create({ targetPort: 7779, public: true })
    expect(n).toBe(after)
  })

  it("a throwing listener never breaks a mutation", async () => {
    const reg = makeRegistry()
    reg.onChange(() => {
      throw new Error("boom")
    })
    await expect(reg.create({ targetPort: 7777, public: true })).resolves.toBeTruthy()
  })

  it("passes connectors() through, and says `undefined` when the provider cannot tell", async () => {
    const withApi = makeRegistry([{ id: "a" }, { id: "b" }])
    const d = await withApi.create({ targetPort: 7777, public: true })
    expect((await withApi.connectors(d.id))?.map(c => c.id)).toEqual(["a", "b"])
    expect(await withApi.connectors("nope")).toBeUndefined()

    const without = makeRegistry()
    const e = await without.create({ targetPort: 7777, public: true })
    expect(await without.connectors(e.id)).toBeUndefined()
  })
})
