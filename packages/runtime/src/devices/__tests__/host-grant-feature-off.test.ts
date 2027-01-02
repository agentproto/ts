import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { readDeviceSpawnAllow } from "../host-grant-gateway.js"
import { createDeviceRegistry } from "../registry.js"

const dirs: string[] = []
afterEach(async () => { await Promise.all(dirs.splice(0).map(d => rm(d, { recursive: true, force: true }))) })

describe("host grant feature off", () => {
  it("reads deviceSpawnAllow once with selected profile precedence", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cfg-")); dirs.push(dir)
    const path = join(dir, "config.json")
    await writeFile(path, JSON.stringify({ features: { deviceSpawnAllow: true }, profiles: { p: { features: { deviceSpawnAllow: false } } } }))
    expect(await readDeviceSpawnAllow("p", path)).toBe(false)
    await writeFile(path, JSON.stringify({ features: { deviceSpawnAllow: false }, profiles: { p: { features: { deviceSpawnAllow: true } } } }))
    expect(await readDeviceSpawnAllow("p", path)).toBe(true)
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
