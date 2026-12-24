import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  writeDaemonRegistryEntry,
  type RuntimeMeta,
} from "@agentproto/runtime"
import { hostname } from "node:os"
import { discoverDaemon, isLocalAddress } from "../commands/_daemon-helpers.js"

// discoverDaemon resolves everything under os.homedir(), which libuv
// derives from $HOME on POSIX — so a temp HOME + cleared env fully
// isolates these tests from the developer's real ~/.agentproto.
let prevHome: string | undefined
let prevUrl: string | undefined
let prevToken: string | undefined
let home: string

function meta(over: Partial<RuntimeMeta>): RuntimeMeta {
  return {
    workspace: "/ws",
    port: 18790,
    bind: "127.0.0.1",
    pid: process.pid, // alive by default
    startedAt: "2026-07-23T00:00:00.000Z",
    name: "agentproto-serve",
    registered: [],
    token: "tok",
    ...over,
  }
}

async function writeConfig(daemon: Record<string, unknown>): Promise<void> {
  await mkdir(join(home, ".agentproto"), { recursive: true })
  await writeFile(
    join(home, ".agentproto", "config.json"),
    JSON.stringify({ version: 1, daemon }),
    "utf8",
  )
}

async function writeHomeRuntimeJson(m: Partial<RuntimeMeta>): Promise<void> {
  await mkdir(join(home, ".agentproto"), { recursive: true })
  await writeFile(
    join(home, ".agentproto", "runtime.json"),
    JSON.stringify(meta(m)),
    "utf8",
  )
}

const tick = () => new Promise(r => setTimeout(r, 12))

beforeEach(async () => {
  prevHome = process.env.HOME
  prevUrl = process.env.AGENTPROTO_DAEMON_URL
  prevToken = process.env.AGENTPROTO_DAEMON_TOKEN
  delete process.env.AGENTPROTO_DAEMON_URL
  delete process.env.AGENTPROTO_DAEMON_TOKEN
  home = await mkdtemp(join(tmpdir(), "agp-disc-"))
  process.env.HOME = home
})

afterEach(async () => {
  if (prevHome === undefined) delete process.env.HOME
  else process.env.HOME = prevHome
  if (prevUrl === undefined) delete process.env.AGENTPROTO_DAEMON_URL
  else process.env.AGENTPROTO_DAEMON_URL = prevUrl
  if (prevToken === undefined) delete process.env.AGENTPROTO_DAEMON_TOKEN
  else process.env.AGENTPROTO_DAEMON_TOKEN = prevToken
  await rm(home, { recursive: true, force: true })
})

describe("discoverDaemon", () => {
  it("prefers the config-declared serve daemon over a newer transient entry", async () => {
    await writeConfig({ port: 18790 })
    // Live serve daemon on the declared port, written FIRST (older mtime).
    await writeDaemonRegistryEntry(
      meta({ port: 18790, token: "serve-tok", name: "agentproto-serve" }),
    )
    await tick()
    // Newer, still-live transient runtime on an ephemeral port — newest by
    // mtime, so the old newest-first logic would have grabbed this one.
    await writeDaemonRegistryEntry(
      meta({ port: 55190, token: "transient-tok", name: "agentproto-runtime" }),
    )

    const report = await discoverDaemon()
    expect(report.found?.url).toBe("http://127.0.0.1:18790")
    expect(report.found?.token).toBe("serve-tok")
  })

  it("falls through to a live entry when the config-declared port is dead", async () => {
    const deadPid = 2_147_483_646 // unused high pid → isPidAlive false
    await writeConfig({ port: 18790 })
    await writeDaemonRegistryEntry(meta({ port: 18790, pid: deadPid }))
    await tick()
    await writeDaemonRegistryEntry(
      meta({ port: 55190, token: "live-tok", pid: process.pid }),
    )

    const report = await discoverDaemon()
    expect(report.found?.url).toBe("http://127.0.0.1:55190")
    expect(report.found?.token).toBe("live-tok")
    expect(report.stale.map(s => s.pid)).toContain(deadPid)
  })

  it("honors ~/.agentproto/runtime.json when present and live", async () => {
    // A registry entry exists, but the explicit home runtime.json wins.
    await writeConfig({ port: 18790 })
    await writeDaemonRegistryEntry(meta({ port: 18790, token: "registry-tok" }))
    await writeHomeRuntimeJson({ port: 22222, token: "pinned-tok" })

    const report = await discoverDaemon()
    expect(report.found?.url).toBe("http://127.0.0.1:22222")
    expect(report.found?.token).toBe("pinned-tok")
  })

  it("a ~/.agentproto/runtime.json with no token takes the token of the registry entry for its port, and no other", async () => {
    await writeHomeRuntimeJson({ token: undefined as unknown as string })
    await writeDaemonRegistryEntry(meta({ port: 18791, token: "other-daemon" }))
    expect((await discoverDaemon()).found?.token).toBeUndefined()
    await writeDaemonRegistryEntry(meta({ port: 18790, token: "own-daemon" }))
    expect((await discoverDaemon()).found).toMatchObject({ url: "http://127.0.0.1:18790", token: "own-daemon" })
  })

  it("with AGENTPROTO_DAEMON_URL and no token, a local address takes the registry entry of its port; a remote address takes none", async () => {
    await writeDaemonRegistryEntry(meta({ port: 18790, token: "own-daemon" }))
    process.env.AGENTPROTO_DAEMON_URL = "http://127.0.0.1:18790"
    expect((await discoverDaemon()).found).toEqual({ url: "http://127.0.0.1:18790", token: "own-daemon" })
    process.env.AGENTPROTO_DAEMON_URL = "http://203.0.113.9:18790"
    expect((await discoverDaemon()).found).toEqual({ url: "http://203.0.113.9:18790" })
    process.env.AGENTPROTO_DAEMON_URL = "http://127.0.0.1:18795"
    expect((await discoverDaemon()).found).toEqual({ url: "http://127.0.0.1:18795" })
  })

  it("a daemon bound to every interface is found by this machine's name, a loopback bind is not", async () => {
    const byName = `http://${hostname()}:18790`
    await writeDaemonRegistryEntry(meta({ port: 18790, bind: "0.0.0.0", token: "wide" }))
    process.env.AGENTPROTO_DAEMON_URL = byName
    expect((await discoverDaemon()).found?.token).toBe("wide")
    process.env.AGENTPROTO_DAEMON_URL = "http://192.0.2.77:18790"
    expect((await discoverDaemon()).found?.token).toBeUndefined()
    await writeDaemonRegistryEntry(meta({ port: 18790, bind: "127.0.0.1", token: "narrow" }))
    process.env.AGENTPROTO_DAEMON_URL = byName
    expect((await discoverDaemon()).found?.token).toBeUndefined()
  })

  it("isLocalAddress: the machine's addresses and name (with or without .local) for a wildcard bind, never another", () => {
    const machine = { addresses: ["192.168.1.20", "fe80::1%en0"], hostname: "Studio.local" }
    for (const host of ["192.168.1.20", "studio", "studio.local", "[fe80::1]", "127.0.0.1", "localhost"]) expect(isLocalAddress(host, "0.0.0.0", machine), host).toBe(true)
    for (const host of ["192.168.1.21", "other.local", "203.0.113.9"]) expect(isLocalAddress(host, "::", machine), host).toBe(false)
    expect(isLocalAddress("192.168.1.20", "127.0.0.1", machine)).toBe(false)
    expect(isLocalAddress("192.168.1.20", "192.168.1.20", machine)).toBe(true)
  })

  it("an entry whose pid is dead hands back no token for its port", async () => {
    await writeDaemonRegistryEntry(meta({ port: 18790, token: "stale", pid: 2 ** 22 + 12345 }))
    process.env.AGENTPROTO_DAEMON_URL = "http://127.0.0.1:18790"
    expect((await discoverDaemon()).found).toEqual({ url: "http://127.0.0.1:18790" })
  })

  it("reads the registry under AGENTPROTO_HOME", async () => {
    const own = join(home, "elsewhere")
    const prev = process.env.AGENTPROTO_HOME
    process.env.AGENTPROTO_HOME = own
    try {
      await writeDaemonRegistryEntry(meta({ port: 18790, token: "own-home" }))
      expect((await discoverDaemon()).found).toMatchObject({ token: "own-home" })
    } finally {
      if (prev === undefined) delete process.env.AGENTPROTO_HOME
      else process.env.AGENTPROTO_HOME = prev
    }
  })

  it("ignores a stale ~/.agentproto/runtime.json (dead PID) and uses the registry", async () => {
    const deadPid = 2_147_483_646
    await writeConfig({ port: 18790 })
    await writeDaemonRegistryEntry(meta({ port: 18790, token: "registry-tok" }))
    await writeHomeRuntimeJson({ port: 22222, pid: deadPid })

    const report = await discoverDaemon()
    expect(report.found?.url).toBe("http://127.0.0.1:18790")
    expect(report.found?.token).toBe("registry-tok")
    expect(report.stale.some(s => s.pid === deadPid)).toBe(true)
  })
})
