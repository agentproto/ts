import { describe, expect, it, vi } from "vitest"
import { spawnWithHostGrantAdmission } from "../../spawn/session-spawn/host-grant.js"
import { createHostGrantLauncher } from "../host-grant-gateway.js"
import { createDeviceRegistry } from "../registry.js"

describe("host grant feature off", () => {
  it("looks up a grant owner at launch only when grants are enabled", async () => {
    const launch = async (options?: { hostGrantsEnabled: boolean }) => {
      const registry = { get: vi.fn(() => ({ hostGrantFingerprint: "host-1" })) }
      if (options) createHostGrantLauncher(registry as never, options)
      const spawnOnce = vi.fn(async () => ({ ok: false, code: "agent_spawn_failed", message: "stub" }) as const)
      const result = await spawnWithHostGrantAdmission(
        { registry, callerCredentialSessionId: "sess_parent" } as never,
        { adapter: "fake", replaces: "sess_replaced" } as never,
        spawnOnce as never,
        vi.fn() as never,
      )
      return { result, reads: registry.get.mock.calls.length, started: spawnOnce.mock.calls.length }
    }
    for (const options of [undefined, { hostGrantsEnabled: false }]) {
      expect(await launch(options)).toMatchObject({ reads: 0, started: 1, result: { code: "agent_spawn_failed" } })
    }
    expect(await launch({ hostGrantsEnabled: true })).toMatchObject({ reads: 1, started: 0, result: { code: "delegation_denied" } })
  })

  it("does not launch for a pairing when grants are off", async () => {
    const launch = createHostGrantLauncher({} as never, {})
    expect(await launch({} as never, {} as never)).toMatchObject({ ok: false, code: "delegation_denied" })
  })

  it("device list makes no host-grant status calls when feature is off", async () => {
    const pairing = { list: async () => [], isOnline: () => false }
    const forwardHttp = vi.fn(async () => ({ status: 200, body: new Uint8Array() }))
    const hosts = {
      list: async () => [{ fingerprint: "h1", name: "host", rendezvous: "r", createdAt: "t", lastSeen: "t" }],
      isOnline: () => true,
      forwardHttp,
    }
    const reg = createDeviceRegistry(pairing as never, hosts as never)
    const list = await reg.list()
    expect(forwardHttp).not.toHaveBeenCalled()
    expect(list[0]?.hostGrant).toBeUndefined()
  })
})
