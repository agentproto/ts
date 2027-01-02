import { describe, expect, it, vi } from "vitest"
import { spawnAgentSession } from "../../spawn/session-spawn.js"
import { createHostGrantLauncher } from "../host-grant-gateway.js"
import { createDeviceRegistry } from "../registry.js"

const parentRead = new Error("parent read")
const launchFrom = (registry: object) => spawnAgentSession(
  { registry, callerCredentialSessionId: "sess_parent" } as never,
  { adapter: "fake", cwd: "/", replaces: "sess_replaced" } as never,
).catch((err: unknown) => err)

describe("host grant feature off", () => {
  it("looks up a grant owner at launch only when grants are enabled", async () => {
    const readers = async (options?: { hostGrantsEnabled: boolean }) => {
      const stacks: string[] = []
      const registry = { get: () => { stacks.push(new Error().stack ?? ""); throw parentRead } }
      if (options) createHostGrantLauncher(registry as never, options)
      await launchFrom(registry)
      return stacks.filter(stack => stack.includes("spawnWithHostGrantAdmission") && !stack.includes("spawnAgentSessionOnce"))
    }
    expect(await readers()).toEqual([])
    expect(await readers({ hostGrantsEnabled: false })).toEqual([])
    expect(await readers({ hostGrantsEnabled: true })).toHaveLength(1)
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
