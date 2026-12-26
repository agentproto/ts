import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, utimes, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  daemonRegistryDir,
  readRuntimeMeta,
  sweepStaleRuntimeMetas,
  daemonRegistryHealth,
  REGISTRY_RETRY_MS,
  stopRegistryRetry,
  readDaemonRegistry,
  sweepStaleDaemonRegistry,
  unlinkRuntimeMeta,
  writeRuntimeMeta,
  type RuntimeMeta,
} from "../agentproto-dir.js"
import { buildHealthBody, handleHealth } from "../http/routes/health.js"
import type { IncomingMessage, ServerResponse } from "node:http"

// The per-boot token is kept in the daemon's own home only: its registry entry, and the home's own runtime.json.
// Every directory below is a temp one and every token an invented one.
const TOKEN = "tok-invented-0123456789"
const posix = process.platform !== "win32"

let sandbox: string
let home: string
let workspace: string

function meta(over: Partial<RuntimeMeta> = {}): RuntimeMeta {
  return {
    workspace,
    port: 18790,
    bind: "127.0.0.1",
    pid: process.pid,
    startedAt: "2026-12-24T10:00:00.000Z",
    name: "agentproto-runtime",
    registered: [],
    token: TOKEN,
    ...over,
  }
}

async function filesUnder(dir: string): Promise<string[]> {
  const out: string[] = []
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...(await filesUnder(path)))
    else out.push(path)
  }
  return out
}

beforeEach(async () => {
  sandbox = await mkdtemp(join(tmpdir(), "agp-token-home-"))
  home = join(sandbox, "home")
  workspace = join(sandbox, "ws")
  await mkdir(workspace, { recursive: true })
  vi.stubEnv("AGENTPROTO_HOME", home)
  vi.spyOn(console, "error").mockImplementation(() => undefined)
  vi.spyOn(console, "warn").mockImplementation(() => undefined)
})

afterEach(async () => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  await rm(sandbox, { recursive: true, force: true })
})

describe("the per-boot token is kept in the daemon's own home only", () => {
  it("writes the registry entry with the token and the workspace's runtime.json without it", async () => {
    await writeRuntimeMeta(workspace, meta())
    const [entry] = await readDaemonRegistry()
    expect(entry?.meta.token).toBe(TOKEN)
    const file = JSON.parse(await readFile(join(workspace, ".agentproto", "runtime.json"), "utf8"))
    expect(file).not.toHaveProperty("token")
    expect(file.port).toBe(18790)
    expect(file.pid).toBe(process.pid)
  })

  it("leaves the token in no file of the workspace", async () => {
    await writeRuntimeMeta(workspace, meta())
    for (const path of await filesUnder(workspace)) expect(await readFile(path, "utf8")).not.toContain(TOKEN)
    expect((await filesUnder(home)).length).toBeGreaterThan(0)
  })

  it("keeps the token in the runtime.json of a workspace whose .agentproto is the home itself, also when reached through a link", async () => {
    const user = join(sandbox, "user")
    const ownHome = join(user, ".agentproto")
    await mkdir(ownHome, { recursive: true })
    vi.stubEnv("AGENTPROTO_HOME", ownHome)
    await writeRuntimeMeta(user, meta({ workspace: user }))
    expect(JSON.parse(await readFile(join(ownHome, "runtime.json"), "utf8")).token).toBe(TOKEN)

    // Another workspace holding a link named `.agentproto` to the home: the same file.
    const linked = join(sandbox, "linked-ws")
    await mkdir(linked)
    await symlink(ownHome, join(linked, ".agentproto"))
    await rm(join(ownHome, "runtime.json"))
    await writeRuntimeMeta(linked, meta({ workspace: linked }))
    expect(JSON.parse(await readFile(join(ownHome, "runtime.json"), "utf8")).token).toBe(TOKEN)
  })

  it("rewrites an old runtime.json that carries a token", async () => {
    await mkdir(join(workspace, ".agentproto"), { recursive: true })
    await writeFile(join(workspace, ".agentproto", "runtime.json"), JSON.stringify({ port: 1, token: "tok-old-invented" }), { mode: 0o644 })
    await writeRuntimeMeta(workspace, meta())
    const raw = await readFile(join(workspace, ".agentproto", "runtime.json"), "utf8")
    expect(raw).not.toContain("tok-old-invented")
    expect(raw).not.toContain(TOKEN)
    if (posix) expect((await stat(join(workspace, ".agentproto", "runtime.json"))).mode & 0o777).toBe(0o600)
  })

  it("finds the newest of two live daemons, each with its own token", async () => {
    const wsB = join(sandbox, "ws-b")
    await mkdir(wsB)
    await writeRuntimeMeta(workspace, meta({ port: 18790, token: "tok-first-invented" }))
    await new Promise(r => setTimeout(r, 15))
    await writeRuntimeMeta(wsB, meta({ workspace: wsB, port: 18791, startedAt: "2026-12-24T10:05:00.000Z", token: "tok-second-invented" }))
    const entries = await readDaemonRegistry()
    expect(entries.map(e => [e.meta.port, e.meta.token])).toEqual([
      [18791, "tok-second-invented"],
      [18790, "tok-first-invented"],
    ])
    for (const path of [...(await filesUnder(workspace)), ...(await filesUnder(wsB))]) expect(await readFile(path, "utf8")).not.toMatch(/tok-(first|second)-invented/)
  })

  it("does not remove the files of a newer daemon when an older one on the same port stops", async () => {
    await writeRuntimeMeta(workspace, meta({ pid: 4_000_001, token: "tok-old-daemon" }))
    await writeRuntimeMeta(workspace, meta({ pid: 4_000_002, token: "tok-new-daemon" }))
    await unlinkRuntimeMeta(workspace, 18790, 4_000_001)
    expect((await readDaemonRegistry())[0]?.meta.token).toBe("tok-new-daemon")
    expect(JSON.parse(await readFile(join(workspace, ".agentproto", "runtime.json"), "utf8")).pid).toBe(4_000_002)

    await unlinkRuntimeMeta(workspace, 18790, 4_000_002)
    expect(await readDaemonRegistry()).toEqual([])
    await expect(stat(join(workspace, ".agentproto", "runtime.json"))).rejects.toThrow()
  })

  it("removes its own files at shutdown by default, the home's runtime.json too", async () => {
    const user = join(sandbox, "user")
    const ownHome = join(user, ".agentproto")
    await mkdir(ownHome, { recursive: true })
    vi.stubEnv("AGENTPROTO_HOME", ownHome)
    await writeRuntimeMeta(user, meta({ workspace: user }))
    await unlinkRuntimeMeta(user, 18790)
    expect(await readDaemonRegistry()).toEqual([])
    await expect(stat(join(ownHome, "runtime.json"))).rejects.toThrow()
  })

  it("keeps a file it cannot read as its own", async () => {
    await mkdir(daemonRegistryDir(), { recursive: true })
    await writeFile(join(daemonRegistryDir(), "18790.json"), "")
    await unlinkRuntimeMeta(workspace, 18790)
    expect((await stat(join(daemonRegistryDir(), "18790.json"))).isFile()).toBe(true)
  })

  it("starts degraded, with a clear error and no token in the workspace, when the registry cannot be written", async () => {
    await mkdir(home, { recursive: true })
    await writeFile(join(home, "daemons"), "not a directory")
    await expect(writeRuntimeMeta(workspace, meta())).resolves.toBeUndefined()

    const health = daemonRegistryHealth() as { status: string; daemonRegistry: { ok: boolean; code: string; message: string } }
    expect(health.status).toBe("degraded")
    expect(health.daemonRegistry.ok).toBe(false)
    expect(health.daemonRegistry.code).toBeTruthy()
    expect(JSON.stringify(health)).not.toContain(home)
    expect(JSON.stringify(health)).not.toContain(TOKEN)
    expect(console.error).toHaveBeenCalled()

    const body = buildHealthBody({ workspace, registered: [] }, { startedAt: Date.now(), instanceId: "i-1" })
    expect(body.status).toBe("degraded")
    expect(body.daemonRegistry).toMatchObject({ ok: false })

    const file = await readFile(join(workspace, ".agentproto", "runtime.json"), "utf8")
    expect(file).not.toContain(TOKEN)
    expect(JSON.parse(file).port).toBe(18790)
  })

  it("answers /health with 200 when degraded: every client probes with the HTTP status, so a degraded daemon is never taken for a stopped one", async () => {
    await mkdir(home, { recursive: true })
    await writeFile(join(home, "daemons"), "not a directory")
    await writeRuntimeMeta(workspace, meta())
    let code = 0
    let body = ""
    const res = { writeHead: (c: number) => { code = c }, end: (b: string) => { body = b } } as unknown as ServerResponse
    handleHealth({} as IncomingMessage, res, { workspace, registered: [] }, { startedAt: Date.now(), instanceId: "i-1" })
    expect(code).toBe(200)
    expect(JSON.parse(body).status).toBe("degraded")
  })

  it("reports a healthy registry after a good write", async () => {
    await writeRuntimeMeta(workspace, meta())
    expect(daemonRegistryHealth()).toEqual({ daemonRegistry: { ok: true } })
    const body = buildHealthBody({ workspace, registered: [] }, { startedAt: Date.now(), instanceId: "i-1" })
    expect(body.status).toBe("ok")
  })

  it("never lets a reader see the entry empty or half written while it is rewritten", async () => {
    await writeRuntimeMeta(workspace, meta())
    const path = join(daemonRegistryDir(), "18790.json")
    let stop = false
    const seen: string[] = []
    const reader = (async () => {
      while (!stop) {
        const raw = await readFile(path, "utf8").catch(() => undefined)
        if (raw !== undefined) seen.push(raw)
        await new Promise(r => setImmediate(r))
      }
    })()
    for (let i = 0; i < 60; i++) await writeRuntimeMeta(workspace, meta({ startedAt: `2026-12-24T10:${String(i).padStart(2, "0")}:00.000Z` }))
    stop = true
    await reader
    expect(seen.length).toBeGreaterThan(0)
    for (const raw of seen) expect(() => JSON.parse(raw)).not.toThrow()
    expect((await readdir(daemonRegistryDir())).filter(n => n.endsWith(".tmp"))).toEqual([])
  })
})

describe.skipIf(!posix)("permissions of the registry", () => {
  it("creates daemons/ as 0700 and the entry as 0600", async () => {
    await writeRuntimeMeta(workspace, meta())
    expect((await stat(daemonRegistryDir())).mode & 0o777).toBe(0o700)
    expect((await stat(join(daemonRegistryDir(), "18790.json"))).mode & 0o777).toBe(0o600)
  })

  it("tightens an existing daemons/ and the entries of older daemons at the sweep", async () => {
    await mkdir(daemonRegistryDir(), { recursive: true, mode: 0o755 })
    await chmod(daemonRegistryDir(), 0o755)
    const old = join(daemonRegistryDir(), "18795.json")
    await writeFile(old, JSON.stringify(meta({ port: 18795, pid: process.pid })), { mode: 0o644 })
    await chmod(old, 0o644)
    await sweepStaleDaemonRegistry(18790)
    expect((await stat(daemonRegistryDir())).mode & 0o777).toBe(0o700)
    expect((await stat(old)).mode & 0o777).toBe(0o600)
  })
})

describe("entries nobody can read", () => {
  it("removes, and reports, an empty entry or a leftover temporary file once no writer can be finishing it; keeps a recent one", async () => {
    await mkdir(daemonRegistryDir(), { recursive: true })
    const stale = join(daemonRegistryDir(), "18796.json")
    const leftover = join(daemonRegistryDir(), "18797.json.ab12cd34.tmp")
    const recent = join(daemonRegistryDir(), "18798.json")
    for (const p of [stale, leftover, recent]) await writeFile(p, "")
    const longAgo = new Date(Date.now() - 10 * 60_000)
    await utimes(stale, longAgo, longAgo)
    await utimes(leftover, longAgo, longAgo)

    const cleaned = await sweepStaleDaemonRegistry(18790)
    expect(cleaned.sort()).toEqual([leftover, stale].sort())
    expect(console.warn).toHaveBeenCalledTimes(2)
    expect((await stat(recent)).isFile()).toBe(true)
  })
})

describe("entries that parse but are not an entry, and entries that cannot be opened", () => {
  it("treats `null`, a number and an array as unreadable: the sweep goes on, and removes them once settled", async () => {
    await mkdir(daemonRegistryDir(), { recursive: true })
    await writeRuntimeMeta(workspace, meta({ port: 18790 }))
    const longAgo = new Date(Date.now() - 10 * 60_000)
    const odd = ["18801.json", "18802.json", "18803.json"].map(n => join(daemonRegistryDir(), n))
    await writeFile(odd[0]!, "null")
    await writeFile(odd[1]!, "3")
    await writeFile(odd[2]!, "[]")
    for (const p of odd) await utimes(p, longAgo, longAgo)
    expect((await readDaemonRegistry()).map(e => e.meta.port)).toEqual([18790])
    const cleaned = await sweepStaleDaemonRegistry(18790)
    expect(cleaned.sort()).toEqual([...odd].sort())
    expect((await readDaemonRegistry()).map(e => e.meta.port)).toEqual([18790])
  })

  it("treats a workspace runtime.json that is not an object as absent", async () => {
    await mkdir(join(workspace, ".agentproto"), { recursive: true })
    await writeFile(join(workspace, ".agentproto", "runtime.json"), "null")
    expect(await readRuntimeMeta(workspace)).toBeNull()
    await expect(sweepStaleRuntimeMetas([workspace], join(sandbox, "elsewhere"))).resolves.toEqual([])
  })

  it.skipIf(!posix || process.getuid?.() === 0)("reports an entry it may not read and never removes it", async () => {
    await mkdir(daemonRegistryDir(), { recursive: true })
    const closed = join(daemonRegistryDir(), "18804.json")
    await writeFile(closed, JSON.stringify(meta({ port: 18804, pid: 4_000_003 })))
    await utimes(closed, new Date(Date.now() - 10 * 60_000), new Date(Date.now() - 10 * 60_000))
    await chmod(closed, 0o000)
    try {
      expect(await sweepStaleDaemonRegistry(18790)).toEqual([])
      expect((await stat(closed)).isFile()).toBe(true)
      expect(console.warn).toHaveBeenCalledWith(expect.stringContaining("permission denied"))
    } finally {
      await chmod(closed, 0o600)
    }
  })
})

describe("a registry that could not be written is tried again", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
  })
  afterEach(() => {
    vi.useRealTimers()
  })
  const blockRegistry = async (): Promise<void> => {
    await mkdir(home, { recursive: true })
    await writeFile(join(home, "daemons"), "not a directory")
  }
  const unblockRegistry = (): Promise<void> => rm(join(home, "daemons"), { force: true })

  it("writes the entry with the current token after a minute, and the health is ok again; nothing is left scheduled", async () => {
    await blockRegistry()
    await writeRuntimeMeta(workspace, meta())
    expect(daemonRegistryHealth()).toMatchObject({ status: "degraded" })
    await unblockRegistry()
    await vi.advanceTimersByTimeAsync(REGISTRY_RETRY_MS - 1)
    expect(daemonRegistryHealth()).toMatchObject({ status: "degraded" })
    await vi.advanceTimersByTimeAsync(1)
    await vi.waitFor(async () => expect((await readDaemonRegistry())[0]?.meta.token).toBe(TOKEN))
    expect(daemonRegistryHealth()).toEqual({ daemonRegistry: { ok: true } })
    expect(vi.getTimerCount()).toBe(0)
    expect(JSON.parse(await readFile(join(workspace, ".agentproto", "runtime.json"), "utf8"))).not.toHaveProperty("token")
  })

  it("keeps trying, a minute apart, while it still fails", async () => {
    await blockRegistry()
    await writeRuntimeMeta(workspace, meta())
    await vi.advanceTimersByTimeAsync(REGISTRY_RETRY_MS)
    await vi.waitFor(() => expect(vi.getTimerCount()).toBe(1))
    expect(daemonRegistryHealth()).toMatchObject({ status: "degraded" })
    await unblockRegistry()
    await vi.advanceTimersByTimeAsync(REGISTRY_RETRY_MS)
    await vi.waitFor(async () => expect(await readDaemonRegistry()).toHaveLength(1))
  })

  it("writes nothing once the daemon began to stop, and starts no new timer", async () => {
    await blockRegistry()
    await writeRuntimeMeta(workspace, meta())
    await unblockRegistry()
    await stopRegistryRetry(18790)
    expect(vi.getTimerCount()).toBe(0)
    await vi.advanceTimersByTimeAsync(REGISTRY_RETRY_MS * 3)
    expect(await readDaemonRegistry()).toEqual([])
  })

  it("removes the entry a write in flight at the start of the stop leaves", async () => {
    await blockRegistry()
    await writeRuntimeMeta(workspace, meta())
    await unblockRegistry()
    vi.advanceTimersByTime(REGISTRY_RETRY_MS) // the attempt begins and is writing
    await stopRegistryRetry(18790)
    expect(await readDaemonRegistry()).toEqual([])
  })

  it("lets a daemon started again on the same port retry afresh", async () => {
    await blockRegistry()
    await writeRuntimeMeta(workspace, meta())
    await stopRegistryRetry(18790)
    await writeRuntimeMeta(workspace, meta({ pid: 4_000_009 }))
    expect(vi.getTimerCount()).toBe(1)
    await unblockRegistry()
    await vi.advanceTimersByTimeAsync(REGISTRY_RETRY_MS)
    await vi.waitFor(async () => expect((await readDaemonRegistry())[0]?.meta.pid).toBe(4_000_009))
  })
})

describe.skipIf(!posix || process.getuid?.() === 0)("the sweep says it removed an entry only when it did", () => {
  it("says nothing, and lists nothing, for an unreadable entry it could not remove", async () => {
    await mkdir(daemonRegistryDir(), { recursive: true })
    const stuck = join(daemonRegistryDir(), "18805.json")
    await mkdir(stuck) // cannot be read as a file, nor unlinked
    const longAgo = new Date(Date.now() - 10 * 60_000)
    await utimes(stuck, longAgo, longAgo)
    expect(await sweepStaleDaemonRegistry(18790)).toEqual([])
    expect(console.warn).not.toHaveBeenCalledWith(expect.stringContaining("removed"))
  })
})

describe("the health of the registry is kept per port", () => {
  it("stays degraded while one port fails, whatever another port's good write says, and clears when that port stops", async () => {
    // An entry path that cannot be written over: the write for 18790 fails, the one for 18791 does not.
    await mkdir(join(daemonRegistryDir(), "18790.json"), { recursive: true })
    await writeRuntimeMeta(workspace, meta({ port: 18790 }))
    expect(daemonRegistryHealth()).toMatchObject({ status: "degraded", daemonRegistry: { ok: false } })
    const other = join(sandbox, "ws-other")
    await mkdir(other)
    await writeRuntimeMeta(other, meta({ workspace: other, port: 18791 }))
    expect(daemonRegistryHealth()).toMatchObject({ status: "degraded" })
    await stopRegistryRetry(18790)
    expect(daemonRegistryHealth()).toEqual({ daemonRegistry: { ok: true } })
    await stopRegistryRetry(18791)
    expect(daemonRegistryHealth()).toEqual({})
  })
})

describe.skipIf(!posix)("the sweep tightens the directory whatever it holds", () => {
  it("when it is empty", async () => {
    await mkdir(daemonRegistryDir(), { recursive: true })
    await chmod(daemonRegistryDir(), 0o755)
    await sweepStaleDaemonRegistry(18790)
    expect((await stat(daemonRegistryDir())).mode & 0o777).toBe(0o700)
  })

  it("when it holds only entries that cannot be read", async () => {
    await mkdir(daemonRegistryDir(), { recursive: true })
    await writeFile(join(daemonRegistryDir(), "18806.json"), "")
    await chmod(daemonRegistryDir(), 0o755)
    await sweepStaleDaemonRegistry(18790)
    expect((await stat(daemonRegistryDir())).mode & 0o777).toBe(0o700)
  })
})
