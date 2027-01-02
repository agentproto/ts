import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { SandboxBoxGoneError, daemonAuthConfigCommand, type SandboxSpec } from "@agentproto/sandbox"

vi.mock("@daytona/sdk", () => ({
  Daytona: vi.fn(() => ({ v2: {}, close: async () => {} })),
}))

import {
  createDaytonaSandboxProvider,
  isNotFound,
  type DaytonaClientLike,
  type DaytonaSandboxLike,
} from "../provider.js"

const SPEC: SandboxSpec = { provider: "daytona", config: { pollIntervalMs: 1, daemonReadyTimeoutMs: 50 } }

type ExecResult = { exitCode?: number; reason?: string; stdout: string; stderr: string }

function okExec(stdout = ""): ExecResult {
  return { exitCode: 0, stdout, stderr: "" }
}

function fakeSandbox(overrides: Record<string, unknown> = {}) {
  const sandbox = {
    id: "sbx_1",
    state: "started",
    exec: vi.fn(async (command: string, _options?: Record<string, unknown>): Promise<ExecResult> => {
      if (command.includes("$HOME")) return okExec("/work/home")
      if (command.includes("awk") && command.includes("AGENTPROTO_AUTH_TOKEN")) return okExec("recovered-token")
      return okExec("")
    }),
    process: { start: vi.fn(async () => ({})) },
    fs: { readBytes: vi.fn(async () => new Uint8Array([1])), writeBytes: vi.fn(async () => {}) },
    ports: {
      expose: vi.fn(async (port: number) => ({ url: `https://${port}-sbx_1.daytona.example/` })),
      previewLink: vi.fn(async (port: number) => ({ url: `https://${port}-sbx_1.daytona.example`, token: "tok" })),
    },
    start: vi.fn(async () => {}),
    stop: vi.fn(async () => {}),
    pause: vi.fn(async () => {}),
    resume: vi.fn(async () => {}),
    delete: vi.fn(async () => {}),
    refreshData: vi.fn(async () => {}),
    wait: vi.fn(async () => {}),
    updateLifecyclePolicy: vi.fn(async () => ({})),
  }
  return Object.assign(sandbox, overrides) as typeof sandbox
}

function fakeClient(sandbox: ReturnType<typeof fakeSandbox>) {
  return {
    create: vi.fn(async (): Promise<DaytonaSandboxLike> => sandbox),
    get: vi.fn(async (_id: string): Promise<DaytonaSandboxLike> => sandbox),
    close: vi.fn(async () => {}),
  } satisfies DaytonaClientLike
}

describe("daytonaSandboxProvider", () => {
  let fetchMock: ReturnType<typeof vi.fn>
  beforeEach(() => {
    fetchMock = vi.fn()
    vi.stubGlobal("fetch", fetchMock)
  })
  afterEach(() => vi.unstubAllGlobals())

  /** `/health` fails until `process.start` has run, then succeeds. */
  function daemonUpAfterStart(sandbox: ReturnType<typeof fakeSandbox>): void {
    fetchMock.mockImplementation(async () => {
      if (sandbox.process.start.mock.calls.length === 0) throw new Error("down")
      return { ok: true }
    })
  }

  describe("boot", () => {
    it("creates a persistent sandbox with its own lifetime and starts the daemon", async () => {
      const sandbox = fakeSandbox()
      const client = fakeClient(sandbox)
      // /health is down until the daemon has been started
      daemonUpAfterStart(sandbox)
      const created = vi.fn()
      const provider = createDaytonaSandboxProvider({ makeClient: () => client })

      const booted = await provider.boot(
        { provider: "daytona", config: { pollIntervalMs: 1, healthProbeTimeoutMs: 1 } },
        { env: { OPENROUTER_API_KEY: "k" }, onRetainedSandboxCreated: created },
      )

      const [image, options] = client.create.mock.calls[0] as unknown as [unknown, Record<string, any>]
      expect(image).toBeUndefined()
      expect(options.persistent).toBe(true)
      expect(options.env).toEqual({ OPENROUTER_API_KEY: "k" })
      expect(options.labels).toMatchObject({ agentproto: "1" })
      expect(options.lifecyclePolicy).toEqual({ timeoutSeconds: 14400, onTimeout: "pause" })
      expect(created).toHaveBeenCalledWith("sbx_1")
      expect(sandbox.ports.expose).toHaveBeenCalledWith(18790, { public: true })
      const commands = sandbox.exec.mock.calls.map(c => c[0] as string)
      expect(commands.some(c => c.startsWith("npm i -g '@agentproto/cli@latest'"))).toBe(true)
      const [serve, serveOpts] = sandbox.process.start.mock.calls[0] as unknown as [string, Record<string, any>]
      // The shared bootstrap helper single-quotes every serve argv value (including bind).
      expect(serve).toContain("agentproto serve --port 18790 --bind '0.0.0.0' --workspace '/work/home'")
      expect(serve).toContain("--allow-origin 'https://18790-sbx_1.daytona.example'")
      expect(serve).toContain(`${daemonAuthConfigCommand("AGENTPROTO_AUTH_TOKEN")} && env -u AGENTPROTO_AUTH_TOKEN agentproto serve `)
      expect(serve).not.toContain("--auth-token")
      expect(serve).not.toContain(serveOpts.env.AGENTPROTO_AUTH_TOKEN)
      expect(serveOpts.env).toMatchObject({ OPENROUTER_API_KEY: "k" })
      expect(typeof serveOpts.env.AGENTPROTO_AUTH_TOKEN).toBe("string")
      expect(serveOpts.env.AGENTPROTO_AUTH_TOKEN.length).toBeGreaterThanOrEqual(8)
      expect(commands.some(c => c.includes("OPENROUTER_API_KEY"))).toBe(false)
      expect(booted.mcpUrl).toBe("https://18790-sbx_1.daytona.example/mcp")
      expect(booted.sandboxId).toBe("sbx_1")
      expect(booted.token).toBe(serveOpts.env.AGENTPROTO_AUTH_TOKEN)
      expect(booted.authHeaders).toEqual({ Authorization: `Bearer ${booted.token}` })
      expect(booted.lifetimeMs).toBe(14_400_000)
    })

    it("honours opts.expose === private at boot (token header, previewLink)", async () => {
      const sandbox = fakeSandbox()
      fetchMock.mockResolvedValue({ ok: true })
      const provider = createDaytonaSandboxProvider({ makeClient: () => fakeClient(sandbox) })
      const b = await provider.boot(SPEC, { env: {}, expose: "private" })
      expect(sandbox.ports.expose).toHaveBeenCalledWith(18790, { public: false })
      expect(sandbox.ports.expose).not.toHaveBeenCalledWith(18790, { public: true })
      expect(sandbox.ports.previewLink).toHaveBeenCalledWith(18790)
      expect(b.authHeaders).toMatchObject({ "X-Daytona-Preview-Token": "tok" })
      expect(b.authHeaders?.Authorization).toMatch(/^Bearer /)
    })

    it("skips install and start when the daemon is already healthy, but still runs setup commands", async () => {
      const sandbox = fakeSandbox()
      fetchMock.mockResolvedValue({ ok: true })
      const provider = createDaytonaSandboxProvider({ makeClient: () => fakeClient(sandbox) })
      await provider.boot(
        { provider: "daytona", config: { setupCommands: ["echo hi"] } },
        { env: {} },
      )
      expect(sandbox.process.start).not.toHaveBeenCalled()
      const commands = sandbox.exec.mock.calls.map(c => c[0] as string)
      expect(commands.some(c => c.startsWith("npm i -g"))).toBe(false)
      expect(commands).toContain("echo hi")
    })

    it("honours config (image, region, resources, port, lifetime) and resolves extraPorts", async () => {
      const sandbox = fakeSandbox()
      const client = fakeClient(sandbox)
      fetchMock.mockResolvedValue({ ok: true })
      const provider = createDaytonaSandboxProvider({ makeClient: () => client })
      const booted = await provider.boot(
        {
          provider: "daytona",
          config: { image: "node:22", region: "eu", cpu: 2, memoryMib: 4096, port: 9000, lifetimeSeconds: 60 },
          extraPorts: [3000],
        } as SandboxSpec,
        { env: {} },
      )
      const [image, options] = client.create.mock.calls[0] as unknown as [unknown, Record<string, any>]
      expect(image).toBe("node:22")
      expect(options.region).toBe("eu")
      expect(options.resources).toEqual({ cpu: 2, memoryMib: 4096 })
      expect(options.lifecyclePolicy.timeoutSeconds).toBe(60)
      expect(booted.mcpUrl).toContain("9000-sbx_1")
      expect(booted.ports).toEqual({ 3000: "https://3000-sbx_1.daytona.example" })
    })

    it("logs each boot phase and stops with SandboxBootCancelledError when aborted, reaping what it created", async () => {
      const sandbox = fakeSandbox()
      fetchMock.mockResolvedValue({ ok: true })
      const logs: string[] = []
      const ok = createDaytonaSandboxProvider({ makeClient: () => fakeClient(sandbox) })
      await ok.boot(SPEC, { env: {}, log: l => logs.push(l) })
      expect(logs.length).toBeGreaterThanOrEqual(3)
      expect(logs.every(l => l.startsWith("daytona: "))).toBe(true)

      const aborting = new AbortController()
      const sb2 = fakeSandbox()
      const client2 = fakeClient(sb2)
      const cancelled = createDaytonaSandboxProvider({ makeClient: () => client2 })
      await expect(
        cancelled.boot(SPEC, { env: {}, signal: aborting.signal, log: l => { if (l.includes("created")) aborting.abort() } }),
      ).rejects.toMatchObject({ name: "SandboxBootCancelledError", sandboxId: "sbx_1" })
      expect(sb2.delete).toHaveBeenCalled()
      expect(sb2.process.start).not.toHaveBeenCalled()
    })

    it("deletes the sandbox it created and throws when the daemon never gets healthy", async () => {
      const sandbox = fakeSandbox()
      const client = fakeClient(sandbox)
      fetchMock.mockRejectedValue(new Error("down"))
      const provider = createDaytonaSandboxProvider({ makeClient: () => client })
      await expect(
        provider.boot({ ...SPEC, config: { ...SPEC.config, healthProbeTimeoutMs: 1 } }, { env: {} }),
      ).rejects.toThrow(/did not become healthy/)
      expect(sandbox.delete).toHaveBeenCalled()
      expect(client.close).toHaveBeenCalled()
    })

    it("asks for config.workspace when $HOME cannot be read", async () => {
      const sandbox = fakeSandbox({ exec: vi.fn(async () => ({ exitCode: 1, stdout: "", stderr: "" })) })
      fetchMock.mockResolvedValue({ ok: true })
      const provider = createDaytonaSandboxProvider({ makeClient: () => fakeClient(sandbox) })
      await expect(provider.boot(SPEC, { env: {} })).rejects.toThrow(/config\.workspace/)
      expect(sandbox.delete).toHaveBeenCalled()
    })

    it("names the missing Node/npm when the CLI install fails", async () => {
      const sandbox = fakeSandbox({
        exec: vi.fn(async (c: string) =>
          c.startsWith("npm")
            ? { exitCode: 127, stdout: "", stderr: "npm: not found" }
            : okExec("/work/home"),
        ),
      })
      fetchMock.mockRejectedValue(new Error("down"))
      const provider = createDaytonaSandboxProvider({ makeClient: () => fakeClient(sandbox) })
      await expect(
        provider.boot({ ...SPEC, config: { ...SPEC.config, healthProbeTimeoutMs: 1 } }, { env: {} }),
      ).rejects.toThrow(/Node\.js and npm.*127.*not found/s)
      expect(sandbox.delete).toHaveBeenCalled()
    })
  })

  describe("BootedSandbox", () => {
    async function booted() {
      const sandbox = fakeSandbox()
      const client = fakeClient(sandbox)
      fetchMock.mockResolvedValue({ ok: true })
      const b = await createDaytonaSandboxProvider({ makeClient: () => client }).boot(SPEC, { env: {} })
      sandbox.exec.mockClear()
      return { b, sandbox, client }
    }

    it("exec maps cwd/env/timeout and returns a non-zero exit as a result", async () => {
      const { b, sandbox } = await booted()
      sandbox.exec.mockResolvedValueOnce({ exitCode: 2, stdout: "o", stderr: "e" })
      const res = await b.exec!({ command: "false", cwd: "/w", env: { A: "1" }, timeoutMs: 1500 })
      expect(sandbox.exec).toHaveBeenCalledWith("false", { cwd: "/w", env: { A: "1" }, executionTimeoutSeconds: 2, timeoutSeconds: 17 })
      expect(res).toMatchObject({ exitCode: 2, stdout: "o", stderr: "e" })
    })

    it("exec rejects when the command ended without an exit code (timeout)", async () => {
      const { b, sandbox } = await booted()
      sandbox.exec.mockResolvedValueOnce({ reason: "timed_out", stdout: "", stderr: "" })
      await expect(b.exec!({ command: "sleep 99", timeoutMs: 1000 })).rejects.toThrow(/timed_out/)
    })

    it("writeFile creates the parent directory, readFile reads bytes", async () => {
      const { b, sandbox } = await booted()
      await b.writeFile!("/work/a/b.txt", new Uint8Array([1, 2]))
      expect(sandbox.exec.mock.calls[0]![0]).toBe("mkdir -p '/work/a'")
      expect(sandbox.fs.writeBytes).toHaveBeenCalledWith("/work/a/b.txt", new Uint8Array([1, 2]))
      expect(await b.readFile!("/x")).toEqual(new Uint8Array([1]))
    })

    it("writeFile rejects a relative path instead of guessing a directory", async () => {
      const { b, sandbox } = await booted()
      await expect(b.writeFile!("file.txt", new Uint8Array([1]))).rejects.toThrow(/absolute path/)
      expect(sandbox.fs.writeBytes).not.toHaveBeenCalled()
      expect(sandbox.exec).not.toHaveBeenCalled()
      await b.writeFile!("/top.txt", new Uint8Array([1]))
      expect(sandbox.exec.mock.calls.at(-1)![0]).toBe("mkdir -p '/'")
    })

    it("expose returns a public URL without a trailing slash", async () => {
      const { b } = await booted()
      expect(await b.expose!(8080)).toEqual({ url: "https://8080-sbx_1.daytona.example" })
    })

    it("extendTimeout re-arms the lifetime with a pause action", async () => {
      const { b, sandbox } = await booted()
      await b.extendTimeout!(90_000)
      expect(sandbox.updateLifecyclePolicy).toHaveBeenCalledWith({ timeoutSeconds: 90, onTimeout: "pause" })
    })

    it("stop deletes (idempotent on not-found) and pause pauses; both close the client", async () => {
      const { b, sandbox, client } = await booted()
      sandbox.delete.mockRejectedValueOnce(Object.assign(new Error("nope"), { name: "NotFoundError" }))
      await b.stop()
      await b.pause!()
      expect(sandbox.pause).toHaveBeenCalled()
      expect(client.close).toHaveBeenCalledTimes(2)
    })
  })

  describe("connect", () => {
    it("resumes a paused sandbox, keeps a still-running daemon, and re-arms for keepAlive", async () => {
      const sandbox = fakeSandbox({ state: "paused" })
      fetchMock.mockResolvedValue({ ok: true })
      const provider = createDaytonaSandboxProvider({ makeClient: () => fakeClient(sandbox) })
      const b = await provider.connect!("sbx_1", SPEC, { env: {}, keepAlive: true })
      expect(sandbox.resume).toHaveBeenCalled()
      expect(sandbox.start).not.toHaveBeenCalled()
      expect(sandbox.process.start).not.toHaveBeenCalled()
      expect(sandbox.updateLifecyclePolicy).toHaveBeenCalledWith({ timeoutSeconds: 14400, onTimeout: "pause" })
      expect(b.sandboxId).toBe("sbx_1")
    })

    it("starts a stopped sandbox and restarts the daemon, whose processes did not survive", async () => {
      const sandbox = fakeSandbox({ state: "stopped" })
      daemonUpAfterStart(sandbox)
      const provider = createDaytonaSandboxProvider({ makeClient: () => fakeClient(sandbox) })
      await provider.connect!("sbx_1", { provider: "daytona", config: { pollIntervalMs: 1, healthProbeTimeoutMs: 1 } }, { env: { K: "v" } })
      expect(sandbox.start).toHaveBeenCalled()
      expect(sandbox.process.start).toHaveBeenCalledTimes(1)
    })

    it("private expose keeps the preview token header and carries the daemon bearer token", async () => {
      const sandbox = fakeSandbox()
      fetchMock.mockResolvedValue({ ok: true })
      const provider = createDaytonaSandboxProvider({ makeClient: () => fakeClient(sandbox) })
      const b = await provider.connect!("sbx_1", SPEC, { env: {}, expose: "private" })
      expect(sandbox.ports.expose).toHaveBeenCalledWith(18790, { public: false })
      expect(sandbox.ports.previewLink).toHaveBeenCalledWith(18790)
      expect(b.token).toBe("recovered-token")
      expect(b.authHeaders).toMatchObject({
        "X-Daytona-Preview-Token": "tok",
        Authorization: "Bearer recovered-token",
      })
      const probeHeaders = (fetchMock.mock.calls[0]![1] as { headers: Record<string, string> }).headers
      expect(probeHeaders["X-Daytona-Preview-Token"]).toBe("tok")
    })

    it("refuses a private attach when the port is still public (empty token)", async () => {
      const sandbox = fakeSandbox()
      sandbox.ports.previewLink.mockResolvedValue({ url: "https://x", token: "" })
      const provider = createDaytonaSandboxProvider({ makeClient: () => fakeClient(sandbox) })
      await expect(provider.connect!("sbx_1", SPEC, { env: {}, expose: "private" })).rejects.toThrow(/still public/)
      expect(sandbox.delete).not.toHaveBeenCalled()
    })

    it("throws SandboxBoxGoneError for an unknown id and never deletes a sandbox it did not create", async () => {
      const sandbox = fakeSandbox()
      const client = fakeClient(sandbox)
      client.get.mockRejectedValue(Object.assign(new Error("404"), { name: "NotFoundError" }))
      const provider = createDaytonaSandboxProvider({ makeClient: () => client })
      await expect(provider.connect!("sbx_x", SPEC, { env: {} })).rejects.toBeInstanceOf(SandboxBoxGoneError)
      expect(sandbox.delete).not.toHaveBeenCalled()
    })

    it("a failed daemon check on connect leaves the sandbox alone", async () => {
      const sandbox = fakeSandbox()
      fetchMock.mockRejectedValue(new Error("down"))
      const provider = createDaytonaSandboxProvider({ makeClient: () => fakeClient(sandbox) })
      await expect(
        provider.connect!("sbx_1", { provider: "daytona", config: { pollIntervalMs: 1, healthProbeTimeoutMs: 1, daemonReadyTimeoutMs: 5 } }, { env: {} }),
      ).rejects.toThrow(/did not become healthy/)
      expect(sandbox.delete).not.toHaveBeenCalled()
    })

    it("connectForExec starts a stopped sandbox but never exposes a port, probes or starts the daemon", async () => {
      const sandbox = fakeSandbox({ state: "stopped" })
      const provider = createDaytonaSandboxProvider({ makeClient: () => fakeClient(sandbox) })
      const b = await provider.connectForExec!("sbx_1", SPEC, { env: {}, keepAlive: true, expose: "private" })
      expect(sandbox.start).toHaveBeenCalled()
      expect(sandbox.ports.expose).not.toHaveBeenCalled()
      expect(sandbox.ports.previewLink).not.toHaveBeenCalled()
      expect(fetchMock).not.toHaveBeenCalled()
      expect(sandbox.process.start).not.toHaveBeenCalled()
      expect(sandbox.updateLifecyclePolicy).not.toHaveBeenCalled()
      expect(b.mcpUrl).toBe("")
      expect((await b.exec!({ command: "echo hi" })).exitCode).toBe(0)
    })

    it("connectForExec's stop() never deletes the sandbox and closes the client", async () => {
      const sandbox = fakeSandbox()
      const client = fakeClient(sandbox)
      const provider = createDaytonaSandboxProvider({ makeClient: () => client })
      const b = await provider.connectForExec!("sbx_1", SPEC, { env: {} })
      await b.stop()
      expect(sandbox.delete).not.toHaveBeenCalled()
      expect(sandbox.pause).not.toHaveBeenCalled()
      expect(client.close).toHaveBeenCalledTimes(1)
    })

    it("connectForExec closes its client after an idle period and reopens on the next call", async () => {
      vi.useFakeTimers()
      try {
        const sandbox = fakeSandbox()
        const client = fakeClient(sandbox)
        const provider = createDaytonaSandboxProvider({ makeClient: () => client })
        const b = await provider.connectForExec!("sbx_1", SPEC, { env: {} })
        await vi.advanceTimersByTimeAsync(11_000)
        expect(client.close).toHaveBeenCalledTimes(1)
        await b.exec!({ command: "true" })
        expect(client.get).toHaveBeenCalledTimes(2)
      } finally {
        vi.useRealTimers()
      }
    })

    it("connectForExec does not close its client while a long exec is in flight, and closes it after", async () => {
      vi.useFakeTimers()
      try {
        const sandbox = fakeSandbox()
        let finish!: () => void
        sandbox.exec.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve(okExec("done")) }))
        const client = fakeClient(sandbox)
        const provider = createDaytonaSandboxProvider({ makeClient: () => client })
        const b = await provider.connectForExec!("sbx_1", SPEC, { env: {} })
        const running = b.exec!({ command: "sleep 60" })
        await vi.advanceTimersByTimeAsync(60_000)
        expect(client.close).not.toHaveBeenCalled()
        finish()
        expect((await running).stdout).toBe("done")
        await vi.advanceTimersByTimeAsync(11_000)
        expect(client.close).toHaveBeenCalledTimes(1)
      } finally {
        vi.useRealTimers()
      }
    })

    it("connectForExec shares one client across concurrent first calls", async () => {
      const sandbox = fakeSandbox()
      const made: Array<ReturnType<typeof fakeClient>> = []
      const provider = createDaytonaSandboxProvider({ makeClient: () => { const c = fakeClient(sandbox); made.push(c); return c } })
      const b = await provider.connectForExec!("sbx_1", SPEC, { env: {} })
      await Promise.all([b.exec!({ command: "a" }), b.exec!({ command: "b" })])
      expect(made).toHaveLength(1)
      await b.stop()
    })

    it("connectForExec on an unknown id throws SandboxBoxGoneError and closes the client", async () => {
      const sandbox = fakeSandbox()
      const client = fakeClient(sandbox)
      client.get.mockRejectedValue(Object.assign(new Error("x"), { status: 404 }))
      const provider = createDaytonaSandboxProvider({ makeClient: () => client })
      await expect(provider.connectForExec!("sbx_x", SPEC, { env: {} })).rejects.toBeInstanceOf(SandboxBoxGoneError)
      expect(client.close).toHaveBeenCalled()
    })

    it("waits for the silent state of a transitional sandbox before resuming or starting", async () => {
      fetchMock.mockResolvedValue({ ok: true })
      for (const [state, until, verb] of [["pausing", "paused", "resume"], ["stopping", "stopped", "start"]] as const) {
        const sandbox = fakeSandbox({ state })
        const provider = createDaytonaSandboxProvider({ makeClient: () => fakeClient(sandbox) })
        await provider.connect!("sbx_1", SPEC, { env: {} })
        expect(sandbox.wait).toHaveBeenCalledWith(expect.objectContaining({ until }))
        expect(sandbox[verb]).toHaveBeenCalled()
      }
    })
  })

  describe("probe / pause / remove", () => {
    it("probe reports alive + state, and not-found as gone", async () => {
      const sandbox = fakeSandbox({ state: "paused" })
      const client = fakeClient(sandbox)
      const provider = createDaytonaSandboxProvider({ makeClient: () => client })
      expect(await provider.probe!("sbx_1")).toEqual({ alive: true, status: "paused", state: "paused" })
      client.get.mockRejectedValue(Object.assign(new Error("x"), { status: 404 }))
      expect(await provider.probe!("sbx_1")).toEqual({ alive: false, status: "gone" })
      client.get.mockRejectedValue(new Error("network"))
      await expect(provider.probe!("sbx_1")).rejects.toThrow("network")
    })

    it("remove deletes without resuming and treats not-found as success", async () => {
      const sandbox = fakeSandbox({ state: "paused" })
      const client = fakeClient(sandbox)
      const provider = createDaytonaSandboxProvider({ makeClient: () => client })
      await provider.remove!("sbx_1")
      expect(sandbox.delete).toHaveBeenCalled()
      expect(sandbox.resume).not.toHaveBeenCalled()
      client.get.mockRejectedValue(Object.assign(new Error("x"), { name: "NotFoundError" }))
      await expect(provider.remove!("sbx_1")).resolves.toBeUndefined()
    })

    it("pause is a no-op when already paused and throws SandboxBoxGoneError when gone", async () => {
      const sandbox = fakeSandbox({ state: "paused" })
      const client = fakeClient(sandbox)
      const provider = createDaytonaSandboxProvider({ makeClient: () => client })
      await provider.pause!("sbx_1")
      expect(sandbox.pause).not.toHaveBeenCalled()
      client.get.mockRejectedValue(Object.assign(new Error("x"), { status: 404 }))
      await expect(provider.pause!("sbx_1")).rejects.toBeInstanceOf(SandboxBoxGoneError)
    })
  })

  it("isNotFound only matches 404-shaped errors", () => {
    expect(isNotFound(Object.assign(new Error(), { name: "NotFoundError" }))).toBe(true)
    expect(isNotFound({ statusCode: 404 })).toBe(true)
    expect(isNotFound(new Error("boom"))).toBe(false)
    expect(isNotFound(null)).toBe(false)
  })
})
