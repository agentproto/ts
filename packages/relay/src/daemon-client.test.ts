import { readFileSync } from "node:fs"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { fileURLToPath } from "node:url"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { checkSessionAlive, createPublicTunnel, isLocalAddress, resolveDaemonToken } from "./daemon-client.js"

function fakeFetch(
  handler: (url: string, init?: RequestInit) => { status: number; body?: unknown },
): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString()
    const { status, body } = handler(url, init)
    return new Response(body === undefined ? null : JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    })
  }) as typeof fetch
}

describe("checkSessionAlive", () => {
  it("returns ok for a running session", async () => {
    const fetchImpl = fakeFetch(() => ({
      status: 200,
      body: { id: "sess_abc", status: "running", processAlive: true },
    }))
    const result = await checkSessionAlive("http://daemon.local", "my-session", fetchImpl)
    expect(result).toEqual({ ok: true, id: "sess_abc", status: "running" })
  })

  it("returns not-ok for a 404", async () => {
    const fetchImpl = fakeFetch(() => ({ status: 404 }))
    const result = await checkSessionAlive("http://daemon.local", "ghost", fetchImpl)
    expect(result.ok).toBe(false)
    expect(result.reason).toMatch(/no session/)
  })

  it("returns not-ok for an exited session", async () => {
    const fetchImpl = fakeFetch(() => ({
      status: 200,
      body: { id: "sess_abc", status: "exited", processAlive: false },
    }))
    const result = await checkSessionAlive("http://daemon.local", "my-session", fetchImpl)
    expect(result.ok).toBe(false)
    expect(result.id).toBe("sess_abc")
    expect(result.reason).toMatch(/exited/)
  })

  it("returns not-ok for processAlive:false even with a live-looking status", async () => {
    const fetchImpl = fakeFetch(() => ({
      status: 200,
      body: { id: "sess_abc", status: "running", processAlive: false },
    }))
    const result = await checkSessionAlive("http://daemon.local", "my-session", fetchImpl)
    expect(result.ok).toBe(false)
  })

  it("returns not-ok when the daemon is unreachable", async () => {
    const fetchImpl = (async () => {
      throw new Error("ECONNREFUSED")
    }) as typeof fetch
    const result = await checkSessionAlive("http://daemon.local", "my-session", fetchImpl)
    expect(result.ok).toBe(false)
    expect(result.reason).toMatch(/could not reach daemon/)
  })

  it("returns not-ok on a non-2xx, non-404 status", async () => {
    const fetchImpl = fakeFetch(() => ({ status: 500 }))
    const result = await checkSessionAlive("http://daemon.local", "my-session", fetchImpl)
    expect(result.ok).toBe(false)
    expect(result.reason).toMatch(/500/)
  })
})

describe("resolveDaemonToken", () => {
  let homeDir: string

  let prevAgentprotoHome: string | undefined

  beforeEach(async () => {
    homeDir = await mkdtemp(join(tmpdir(), "agentproto-relay-test-"))
    // A machine that exports AGENTPROTO_HOME must not make these tests read its real home: cleared here, put back below.
    prevAgentprotoHome = process.env["AGENTPROTO_HOME"]
    delete process.env["AGENTPROTO_HOME"]
  })

  afterEach(async () => {
    if (prevAgentprotoHome === undefined) delete process.env["AGENTPROTO_HOME"]
    else process.env["AGENTPROTO_HOME"] = prevAgentprotoHome
    await rm(homeDir, { recursive: true, force: true })
  })

  it("reads the token from the central registry keyed by port", async () => {
    await mkdir(join(homeDir, ".agentproto", "daemons"), { recursive: true })
    await writeFile(
      join(homeDir, ".agentproto", "daemons", "18790.json"),
      JSON.stringify({ pid: process.pid, token: "registry-token" }),
    )
    const token = await resolveDaemonToken("http://127.0.0.1:18790", { homeDir })
    expect(token).toBe("registry-token")
  })

  it("ignores a registry entry whose pid is dead", async () => {
    await mkdir(join(homeDir, ".agentproto", "daemons"), { recursive: true })
    // pid 999999 is very unlikely to be alive in a test sandbox.
    await writeFile(
      join(homeDir, ".agentproto", "daemons", "18790.json"),
      JSON.stringify({ pid: 999999, token: "stale-token" }),
    )
    const fetchImpl = fakeFetch(() => ({ status: 500 }))
    const token = await resolveDaemonToken("http://127.0.0.1:18790", { homeDir, fetchImpl })
    expect(token).toBeUndefined()
  })

  it("falls back to /health + workspace runtime.json when the registry is absent", async () => {
    const workspace = join(homeDir, "workspace")
    await mkdir(join(workspace, ".agentproto"), { recursive: true })
    await writeFile(
      join(workspace, ".agentproto", "runtime.json"),
      JSON.stringify({ port: 18790, token: "workspace-token" }),
    )
    const fetchImpl = fakeFetch(() => ({ status: 200, body: { workspace } }))
    const token = await resolveDaemonToken("http://127.0.0.1:18790", { homeDir, fetchImpl })
    expect(token).toBe("workspace-token")
  })

  const entry = async (dir: string, port: number, meta: Record<string, unknown>) => {
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, `${port}.json`), JSON.stringify({ port, pid: process.pid, ...meta }))
  }

  it("takes the token of the registry entry even when the workspace file carries none", async () => {
    await entry(join(homeDir, ".agentproto", "daemons"), 18790, { token: "registry-token" })
    const workspace = join(homeDir, "workspace")
    await mkdir(join(workspace, ".agentproto"), { recursive: true })
    await writeFile(join(workspace, ".agentproto", "runtime.json"), JSON.stringify({ port: 18790 }))
    const fetchImpl = fakeFetch(() => ({ status: 200, body: { workspace } }))
    expect(await resolveDaemonToken("http://127.0.0.1:18790", { homeDir, fetchImpl })).toBe("registry-token")
  })

  it("a workspace file without a token gives none, and one that names another port gives none", async () => {
    const workspace = join(homeDir, "workspace")
    await mkdir(join(workspace, ".agentproto"), { recursive: true })
    const fetchImpl = fakeFetch(() => ({ status: 200, body: { workspace } }))
    await writeFile(join(workspace, ".agentproto", "runtime.json"), JSON.stringify({ port: 18790 }))
    expect(await resolveDaemonToken("http://127.0.0.1:18790", { homeDir, fetchImpl })).toBeUndefined()
    await writeFile(join(workspace, ".agentproto", "runtime.json"), JSON.stringify({ port: 19999, token: "other-daemon" }))
    expect(await resolveDaemonToken("http://127.0.0.1:18790", { homeDir, fetchImpl })).toBeUndefined()
  })

  it("two daemons: each URL gets the token of its own port", async () => {
    const dir = join(homeDir, ".agentproto", "daemons")
    await entry(dir, 18790, { token: "first" })
    await entry(dir, 18791, { token: "second" })
    expect(await resolveDaemonToken("http://127.0.0.1:18790", { homeDir })).toBe("first")
    expect(await resolveDaemonToken("http://localhost:18791", { homeDir })).toBe("second")
  })

  it("an entry that names another port, or a remote address, hands back nothing", async () => {
    const dir = join(homeDir, ".agentproto", "daemons")
    await entry(dir, 18790, { port: 19999, token: "misfiled" })
    const fetchImpl = fakeFetch(() => ({ status: 500 }))
    expect(await resolveDaemonToken("http://127.0.0.1:18790", { homeDir, fetchImpl })).toBeUndefined()
    await entry(dir, 18792, { token: "local-only" })
    expect(await resolveDaemonToken("http://203.0.113.9:18792", { homeDir, fetchImpl })).toBeUndefined()
  })

  const machine = { addresses: ["192.168.1.20", "fe80::1%en0"], hostname: "Studio.local" }

  it("a remote address on the port of a local daemon: the workspace fallback is never asked, and gives nothing", async () => {
    const workspace = join(homeDir, "workspace")
    await mkdir(join(workspace, ".agentproto"), { recursive: true })
    await writeFile(join(workspace, ".agentproto", "runtime.json"), JSON.stringify({ port: 18790, token: "local-token", pid: process.pid }))
    let asked = 0
    const fetchImpl = fakeFetch(() => { asked++; return { status: 200, body: { workspace } } })
    expect(await resolveDaemonToken("http://203.0.113.9:18790", { homeDir, fetchImpl, machine })).toBeUndefined()
    expect(asked).toBe(0)
  })

  it("the workspace fallback also needs a live pid", async () => {
    const workspace = join(homeDir, "workspace")
    await mkdir(join(workspace, ".agentproto"), { recursive: true })
    await writeFile(join(workspace, ".agentproto", "runtime.json"), JSON.stringify({ port: 18790, token: "stale", pid: 999999 }))
    const fetchImpl = fakeFetch(() => ({ status: 200, body: { workspace } }))
    expect(await resolveDaemonToken("http://127.0.0.1:18790", { homeDir, fetchImpl, machine })).toBeUndefined()
  })

  it("a daemon bound to every interface: the machine's addresses and name are accepted, and only those", async () => {
    await entry(join(homeDir, ".agentproto", "daemons"), 18790, { bind: "0.0.0.0", token: "wide" })
    const get = (url: string) => resolveDaemonToken(url, { homeDir, fetchImpl: fakeFetch(() => ({ status: 500 })), machine })
    expect(await get("http://192.168.1.20:18790")).toBe("wide")
    expect(await get("http://studio.local:18790")).toBe("wide")
    expect(await get("http://Studio:18790")).toBe("wide")
    expect(await get("http://127.0.0.1:18790")).toBe("wide")
    expect(await get("http://192.168.1.99:18790")).toBeUndefined()
    expect(await get("http://other.local:18790")).toBeUndefined()
  })

  it("a daemon bound to loopback is not reached by the machine's network address", async () => {
    await entry(join(homeDir, ".agentproto", "daemons"), 18790, { bind: "127.0.0.1", token: "narrow" })
    const fetchImpl = fakeFetch(() => ({ status: 500 }))
    expect(await resolveDaemonToken("http://192.168.1.20:18790", { homeDir, fetchImpl, machine })).toBeUndefined()
  })

  it("a wildcard-bound daemon is found at the URL built from its bind; a daemon bound to one address is never found at loopback", async () => {
    const dir = join(homeDir, ".agentproto", "daemons")
    const down = fakeFetch(() => ({ status: 500 }))
    await entry(dir, 18790, { bind: "0.0.0.0", token: "wide" })
    expect(await resolveDaemonToken("http://0.0.0.0:18790", { homeDir, fetchImpl: down, machine })).toBe("wide")
    expect(await resolveDaemonToken("http://[::]:18790", { homeDir, fetchImpl: down, machine })).toBe("wide")
    await entry(dir, 18790, { bind: "192.168.1.20", token: "one-address" })
    expect(await resolveDaemonToken("http://127.0.0.1:18790", { homeDir, fetchImpl: down, machine })).toBeUndefined()
    expect(await resolveDaemonToken("http://192.168.1.20:18790", { homeDir, fetchImpl: down, machine })).toBe("one-address")
  })

  it("isLocalAddress: a bind that is one address accepts that address", () => {
    expect(isLocalAddress("192.168.1.20", "192.168.1.20", machine)).toBe(true)
    expect(isLocalAddress("192.168.1.21", "192.168.1.20", machine)).toBe(false)
    expect(isLocalAddress("[::1]", undefined, machine)).toBe(true)
    expect(isLocalAddress("fe80::1", "::", machine)).toBe(true)
  })

  it("follows AGENTPROTO_HOME, and the default home is then not read", async () => {
    const own = join(homeDir, "elsewhere")
    await entry(own + "/daemons", 18790, { token: "own-home" })
    await entry(join(homeDir, ".agentproto", "daemons"), 18790, { token: "default-home" })
    const env = { AGENTPROTO_HOME: own }
    expect(await resolveDaemonToken("http://127.0.0.1:18790", { homeDir, env })).toBe("own-home")
  })

  it("returns undefined when neither source has a token", async () => {
    const fetchImpl = fakeFetch(() => ({ status: 200, body: { workspace: join(homeDir, "nope") } }))
    const token = await resolveDaemonToken("http://127.0.0.1:18790", { homeDir, fetchImpl })
    expect(token).toBeUndefined()
  })
})

describe("createPublicTunnel", () => {
  it("sends the daemon token and a JSON content-type on POST /tunnels", async () => {
    let seen: RequestInit | undefined
    const fetchImpl = fakeFetch((_url, init) => {
      seen = init
      return { status: 201, body: { publicUrl: "https://t.example" } }
    })
    const url = await createPublicTunnel("http://daemon.local", 8790, { fetchImpl, token: "tok" })
    expect(url).toBe("https://t.example")
    const headers = seen?.headers as Record<string, string>
    expect(headers.authorization).toBe("Bearer tok")
    expect(headers["content-type"]).toBe("application/json")
    expect(JSON.parse(String(seen?.body))).toMatchObject({ targetPort: 8790 })
  })
})

// The table every copy of the rule must answer the same way (scripts/lib/local-address-cases.json).
const LOCAL_TABLE = JSON.parse(readFileSync(fileURLToPath(new URL("../../../scripts/lib/local-address-cases.json", import.meta.url)), "utf8")) as {
  machine: { addresses: string[]; hostname: string }
  hosts: string[]
  binds: Record<string, string>
}

describe("isLocalAddress: the table shared by the four clients (relay)", () => {
  for (const [bind, row] of Object.entries(LOCAL_TABLE.binds)) {
    it(`bind ${bind}`, () => {
      const got = LOCAL_TABLE.hosts.map(host => (isLocalAddress(host, bind === "absent" ? undefined : bind, LOCAL_TABLE.machine) ? "Y" : "N")).join("")
      expect(got).toBe(row)
    })
  }
})
