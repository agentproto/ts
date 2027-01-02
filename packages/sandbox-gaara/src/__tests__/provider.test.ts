import { spawnSync } from "node:child_process"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { GaaraClient } from "../api.js"
import { runCommand } from "../commands.js"
import { gaaraSandboxProvider } from "../provider.js"
import { FakeGaara, SENTINEL_API_KEY, SENTINEL_SECRET, HOST_SUFFIX, makeBootOpts, makeSpec } from "./_fake.js"

let api: FakeGaara

beforeEach(() => {
  api = new FakeGaara()
  vi.stubGlobal("fetch", api.fetch)
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

const boot = (config?: Record<string, unknown>) => gaaraSandboxProvider.boot(makeSpec(config), makeBootOpts())
const created = () => api.requests.find(r => r.method === "POST" && r.path === "/v1/sandboxes")?.body

describe("gaara boot", () => {
  it("creates an always-on, signed-out box that deletes itself", async () => {
    const booted = await boot()
    expect(created()).toMatchObject({
      mode: "always-on",
      size: "small",
      at_stop: "delete",
      auto_stop: 3600,
      gaara_sign_in: false,
      secrets: [],
      labels: { agentproto: "1" },
    })
    expect(booted.mcpUrl).toBe("https://box-1-18790.gaara.run/mcp")
    expect(booted.authHeaders).toEqual({ Authorization: `Bearer ${booted.token}` })
  })

  it("keeps the daemon token and secrets out of every command", async () => {
    const booted = await boot()
    const env = api.boxes.get("box-1")?.files.get("/home/user/.agentproto-supervisor/agentproto.env")
    expect(env).toContain(SENTINEL_SECRET)
    expect(env).toContain(booted.token)
    for (const script of api.scripts) {
      expect(script).not.toContain(SENTINEL_SECRET)
      expect(script).not.toContain(booted.token)
      expect(script).not.toContain(SENTINEL_API_KEY)
    }
  })

  it("adds AIP-36 egress hosts to the box network rules", async () => {
    const spec = { ...makeSpec(), network: { egress: ["api.example.com", "203.0.113.0/24"] } }
    await gaaraSandboxProvider.boot(spec as never, makeBootOpts())
    expect(created()?.network).toEqual({ domains: ["api.example.com"], cidrs: ["203.0.113.0/24"] })
  })

  it("deletes the box when the boot fails after create", async () => {
    api.override = script =>
      script.startsWith("npm i -g") ? { stdout: "", stderr: "registry down", exit_code: 1 } : undefined
    await expect(boot()).rejects.toThrow("registry down")
    expect(api.boxes.size).toBe(0)
  })

  it("never echoes the API key in an error", async () => {
    api.createError = { status: 401, code: "not_logged_in" }
    const error = await boot().catch((err: Error) => err)
    expect(String(error)).toContain("not_logged_in")
    expect(String(error)).not.toContain(SENTINEL_API_KEY)
  })
})

describe("gaara lifecycle", () => {
  it("lengthens auto-stop before pausing, then wakes on connect with the same token", async () => {
    const booted = await boot()
    await booted.pause?.()
    const box = api.boxes.get("box-1")
    expect(box).toMatchObject({ state: "paused", auto_stop: 604_800 })

    const again = await gaaraSandboxProvider.connect?.("box-1", makeSpec(), makeBootOpts())
    expect(again?.token).toBe(booted.token)
    expect(again?.mcpUrl).toBe(booted.mcpUrl)
    expect(box).toMatchObject({ state: "running", auto_stop: 3600 })
    expect(box?.ports).toHaveLength(1)
  })

  it("starts a stopped box instead of waking it", async () => {
    await boot({ onTimeout: "pause" })
    const box = api.boxes.get("box-1")
    if (box) box.state = "stopped"
    await gaaraSandboxProvider.connect?.("box-1", makeSpec({ onTimeout: "pause" }), makeBootOpts())
    expect(api.requests.map(r => r.path)).toContain("/v1/sandboxes/box-1/start")
    expect(created()?.at_stop).toBe("keep")
  })

  it("stops a cancelled reconnect before waking the box", async () => {
    const booted = await boot()
    await booted.pause?.()
    await expect(
      gaaraSandboxProvider.connect?.("box-1", makeSpec(), { ...makeBootOpts(), signal: AbortSignal.abort() }),
    ).rejects.toMatchObject({ name: "SandboxBootCancelledError" })
    expect(api.boxes.get("box-1")?.state).toBe("paused")
  })

  it("re-arms auto-stop from now", async () => {
    const booted = await boot()
    await booted.extendTimeout?.(7_200_000)
    expect(api.boxes.get("box-1")?.auto_stop).toBe(7200)
  })

  it("reports a deleted box as gone", async () => {
    vi.stubEnv("GAARA_API_KEY", SENTINEL_API_KEY)
    const booted = await boot()
    expect(await gaaraSandboxProvider.probe?.(booted.sandboxId)).toEqual({ alive: true, status: "running", state: "running" })
    await booted.stop()
    expect(await gaaraSandboxProvider.probe?.(booted.sandboxId)).toEqual({ alive: false, status: "gone" })
    await expect(gaaraSandboxProvider.connect?.(booted.sandboxId, makeSpec(), makeBootOpts())).rejects.toMatchObject(
      { name: "SandboxBoxGoneError" },
    )
  })
})

describe("gaara commands and files", () => {
  const client = () => new GaaraClient({ apiKey: "k", sleep: async () => {} })

  it("uses exec up to 30s and the command route beyond", async () => {
    await boot()
    const before = api.requests.length
    await runCommand(client(), "box-1", "true", { timeoutMs: 30_000 })
    await runCommand(client(), "box-1", "true", { timeoutMs: 31_000 })
    const paths = api.requests.slice(before).map(r => r.path.split("?")[0])
    expect(paths[0]).toBe("/v1/sandboxes/box-1/exec")
    expect(paths[1]).toBe("/v1/sandboxes/box-1/commands")
  })

  it("ships a script too long for the command array through a file", async () => {
    await boot()
    await runCommand(client(), "box-1", `echo ${"x".repeat(40_000)}`, { timeoutMs: 5_000 })
    expect(api.scripts.at(-1)).toMatch(/^sh \/tmp\/agentproto-cmd-.*\.sh; rc=/)
  })

  it("fails a read whose dd fails instead of returning an empty file", async () => {
    const booted = await boot()
    await booted.writeFile?.("/workspace/a.txt", new Uint8Array([1]))
    await booted.readFile?.("/workspace/a.txt")
    const script = (api.scripts.at(-1) ?? "").replaceAll("/workspace/a.txt", "/etc/hosts")
    // Run the real script in a shell whose `dd` fails.
    const status = spawnSync("sh", ["-c", `dd() { return 1; }\n${script}`]).status
    expect(status).not.toBe(0)
  })

  it("round-trips binary data larger than one read slice", async () => {
    const booted = await boot()
    const bytes = new Uint8Array(1_000_000)
    bytes.set([0, 255, 128, 10], 999_990)
    await booted.writeFile?.("/workspace/blob.bin", bytes)
    const read = await booted.readFile?.("/workspace/blob.bin")
    expect(Buffer.from(read ?? []).equals(Buffer.from(bytes))).toBe(true)
  })

  it("says the address does not answer yet, then fails with that answer", async () => {
    vi.stubGlobal("fetch", (async (input: string | URL, init?: RequestInit) =>
      String(input).includes(HOST_SUFFIX)
        ? new Response("Not Found", { status: 404 })
        : api.fetch(input, init)) as typeof fetch)
    const lines: string[] = []
    await expect(
      gaaraSandboxProvider.boot(makeSpec({ daemonReadyTimeoutMs: 1_000 }) as never, {
        ...makeBootOpts(),
        log: line => lines.push(line),
      }),
    ).rejects.toThrow("did not become reachable within 1s (last answer: HTTP 404)")
    expect(lines).toContain("the box is starting, its address is not reachable yet (HTTP 404, 0s)")
    expect(api.boxes.size).toBe(0)
  })

  it("stops waiting and deletes the box as soon as the boot is cancelled", async () => {
    vi.stubGlobal("fetch", (async (input: string | URL, init?: RequestInit) =>
      String(input).includes(HOST_SUFFIX)
        ? new Response("Not Found", { status: 404 })
        : api.fetch(input, init)) as typeof fetch)
    const cancel = new AbortController()
    await expect(
      gaaraSandboxProvider.boot(makeSpec({ daemonReadyTimeoutMs: 60_000 }) as never, {
        ...makeBootOpts(),
        signal: cancel.signal,
        log: line => {
          if (line.includes("not reachable yet")) cancel.abort()
        },
      }),
    ).rejects.toMatchObject({ name: "SandboxBootCancelledError" })
    expect(api.boxes.size).toBe(0)
  }, 5_000)

  it("stops polling a box that is not running yet once the boot is cancelled", async () => {
    const cancel = new AbortController()
    vi.stubGlobal("fetch", (async (input: string | URL, init?: RequestInit) => {
      const response = await api.fetch(input, init)
      const box = api.boxes.get("box-1")
      if (box) box.state = "starting"
      if ((init?.method ?? "GET") === "GET") setTimeout(() => cancel.abort(), 0)
      return response
    }) as typeof fetch)
    const unhandled = vi.fn()
    process.on("unhandledRejection", unhandled)
    try {
      await expect(
        gaaraSandboxProvider.boot(makeSpec() as never, { ...makeBootOpts(), signal: cancel.signal }),
      ).rejects.toMatchObject({ name: "SandboxBootCancelledError" })
      // Longer than one poll interval.
      await new Promise(resolve => setTimeout(resolve, 900))
    } finally {
      process.off("unhandledRejection", unhandled)
    }
    const deleted = api.requests.findIndex(r => r.method === "DELETE")
    expect(api.requests.slice(deleted + 1)).toEqual([])
    expect(unhandled).not.toHaveBeenCalled()
  })

  it("stops a reconnect that is waiting for the box as soon as it is cancelled", async () => {
    await boot()
    const box = api.boxes.get("box-1")!
    box.state = "starting"
    const cancel = new AbortController()
    vi.stubGlobal("fetch", (async (input: string | URL, init?: RequestInit) => {
      setTimeout(() => cancel.abort(), 20)
      return api.fetch(input, init)
    }) as typeof fetch)
    await expect(
      gaaraSandboxProvider.connect?.("box-1", makeSpec(), { ...makeBootOpts(), signal: cancel.signal }),
    ).rejects.toMatchObject({ name: "SandboxBootCancelledError" })
    // The box was not created by this call: it stays.
    expect(api.boxes.size).toBe(1)
  }, 5_000)
})
