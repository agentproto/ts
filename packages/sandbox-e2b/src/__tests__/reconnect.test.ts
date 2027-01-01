import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import type { SandboxSpec } from "@agentproto/sandbox"
import { isSandboxBoxGoneError, SandboxBoxGoneError } from "@agentproto/sandbox"

const { sandboxCreateMock, sandboxConnectMock, sandboxGetInfoMock, sandboxPauseMock } = vi.hoisted(() => ({
  sandboxCreateMock: vi.fn(),
  sandboxConnectMock: vi.fn(),
  sandboxGetInfoMock: vi.fn(),
  sandboxPauseMock: vi.fn(),
}))

vi.mock("e2b", () => ({
  Sandbox: {
    create: sandboxCreateMock,
    connect: sandboxConnectMock,
    getInfo: sandboxGetInfoMock,
    pause: sandboxPauseMock,
  },
  SandboxNotFoundError: class SandboxNotFoundError extends Error {
    constructor(message?: string) {
      super(message)
      this.name = "SandboxNotFoundError"
    }
  },
  TemplateNotFoundError: class TemplateNotFoundError extends Error {
    constructor(message?: string) {
      super(message)
      this.name = "TemplateNotFoundError"
    }
  },
}))

function fakeSandbox(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    sandboxId: "sbx_abc",
    getHost: vi.fn((port: number) => `sbx-abc-${port}.e2b.dev`),
    commands: { run: vi.fn(async () => ({})) },
    files: { read: vi.fn(async () => "test-daemon-token"), write: vi.fn(async () => ({})) },
    kill: vi.fn(async () => true),
    pause: vi.fn(async () => true),
    setTimeout: vi.fn(async () => {}),
    setPausedRetention: vi.fn(async () => {}),
    ...overrides,
  }
}

const okFetch = async (url: unknown, init?: RequestInit) => {
  if (String(url).includes("/sessions")) {
    const headers = init?.headers as Record<string, string> | undefined
    return headers?.Authorization
      ? { ok: true, status: 200 }
      : { ok: false, status: 401 }
  }
  return { ok: true, status: 200 }
}

describe("e2bSandboxProvider.connect", () => {
  let fetchMock: ReturnType<typeof vi.fn>

  beforeEach(() => {
    sandboxCreateMock.mockReset()
    sandboxConnectMock.mockReset()
    sandboxGetInfoMock.mockReset()
    fetchMock = vi.fn()
    vi.stubGlobal("fetch", fetchMock)
  })
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  const spec: SandboxSpec = { provider: "e2b", config: {} }

  it("resumes via Sandbox.connect (not create) and returns the mcp url when the daemon is already healthy", async () => {
    const sandbox = fakeSandbox()
    sandboxConnectMock.mockResolvedValue(sandbox)
    fetchMock.mockImplementation(okFetch)

    const { e2bSandboxProvider } = await import("../provider.js")
    const booted = await e2bSandboxProvider.connect!("sbx_abc", spec, { env: {} })

    expect(sandboxConnectMock).toHaveBeenCalledWith(
      "sbx_abc",
      expect.objectContaining({ apiKey: process.env.E2B_API_KEY }),
    )
    expect(sandboxCreateMock).not.toHaveBeenCalled()
    expect(sandbox.commands.run).not.toHaveBeenCalled()
    // A resumed box keeps its ORIGINAL deadline — connect must re-arm the
    // lifetime so the reconnected session isn't reaped mid-turn.
    expect(sandbox.setTimeout).toHaveBeenCalledWith(45 * 60_000)
    expect(booted.mcpUrl).toBe("https://sbx-abc-18790.e2b.dev/mcp")
    expect(booted.sandboxId).toBe("sbx_abc")
  })

  it("does not re-set the paused retention on a resumed box", async () => {
    const sandbox = fakeSandbox()
    sandboxConnectMock.mockResolvedValue(sandbox)
    fetchMock.mockImplementation(okFetch)

    const { e2bSandboxProvider } = await import("../provider.js")
    const retentionSpec: SandboxSpec = {
      provider: "e2b",
      config: { pausedRetentionMs: 24 * 60 * 60_000 },
    }
    await e2bSandboxProvider.connect!("sbx_abc", retentionSpec, { env: {} })

    // The retention is a create-time property that survives a resume, and e2b
    // restarts its clock each time a run of the box ends — so connect leaves it
    // alone instead of writing onto a box it did not create.
    expect(sandbox.setPausedRetention).not.toHaveBeenCalled()
    expect(sandboxCreateMock).not.toHaveBeenCalled()
  })

  it("starts the daemon when the resumed box's daemon isn't already healthy (stale-daemon-on-reconnect)", async () => {
    const sandbox = fakeSandbox()
    sandboxConnectMock.mockResolvedValue(sandbox)
    fetchMock.mockRejectedValueOnce(new Error("connect refused")) // initial probe: not up
    fetchMock.mockImplementation(okFetch) // post-start probe: healthy

    const { e2bSandboxProvider } = await import("../provider.js")
    const reconnectSpec: SandboxSpec = { provider: "e2b", config: { healthProbeTimeoutMs: 0 } }
    await e2bSandboxProvider.connect!("sbx_abc", reconnectSpec, { env: { OPENROUTER_API_KEY: "k" } })

    // the stable template's recorded bake is PROVEN with no
    // cliVersion requested — the on-boot npm install is SKIPPED on reconnect
    // too; only the daemon (re)start runs
    expect(sandbox.commands.run).not.toHaveBeenCalledWith(
      expect.stringContaining("npm i -g"),
      expect.anything(),
    )
    expect(sandbox.commands.run).toHaveBeenCalledWith(
      expect.stringContaining("agentproto serve --port 18790 --bind 0.0.0.0"),
      expect.objectContaining({
        background: true,
        // passthrough + the box's build env (default preset: 4 vCPU / 8192 MB
        // → concurrency 2, heap 2457) — a restarted daemon gets the same env
        // a fresh boot would give it
        envs: {
          OPENROUTER_API_KEY: "k",
          NODE_OPTIONS: "--max-old-space-size=2457",
          npm_config_workspace_concurrency: "2",
          TURBO_CONCURRENCY: "2",
        },
      }),
    )
  })

  it("uses config.port/workspace overrides from the spec, same as boot", async () => {
    const sandbox = fakeSandbox()
    sandboxConnectMock.mockResolvedValue(sandbox)
    fetchMock.mockImplementation(okFetch)

    const { e2bSandboxProvider } = await import("../provider.js")
    const customSpec: SandboxSpec = { provider: "e2b", config: { port: 9999 } }
    const booted = await e2bSandboxProvider.connect!("sbx_abc", customSpec, { env: {} })

    expect(sandbox.getHost).toHaveBeenCalledWith(9999)
    expect(booted.mcpUrl).toBe("https://sbx-abc-9999.e2b.dev/mcp")
  })

  it("pause() keeps the full memory snapshot (keepMemory: true) — never a cold-boot-on-resume", async () => {
    const sandbox = fakeSandbox()
    sandboxCreateMock.mockResolvedValue(sandbox)
    fetchMock.mockImplementation(okFetch)

    const { e2bSandboxProvider } = await import("../provider.js")
    const booted = await e2bSandboxProvider.boot(spec, { env: {} })
    expect(booted.pause).toBeDefined()
    await booted.pause!()
    expect(sandbox.pause).toHaveBeenCalledWith({ keepMemory: true })
    expect(sandbox.kill).not.toHaveBeenCalled()
  })

  it("extendTimeout() re-arms the box's lifetime via sandbox.setTimeout", async () => {
    const sandbox = fakeSandbox()
    sandboxCreateMock.mockResolvedValue(sandbox)
    fetchMock.mockImplementation(okFetch)

    const { e2bSandboxProvider } = await import("../provider.js")
    const booted = await e2bSandboxProvider.boot(spec, { env: {} })
    expect(booted.extendTimeout).toBeDefined()
    await booted.extendTimeout!(60 * 60_000)
    expect(sandbox.setTimeout).toHaveBeenCalledWith(60 * 60_000)
  })

  it("extendTimeout() clamps to the 1h account cap so a renewal never throws on it", async () => {
    const sandbox = fakeSandbox()
    sandboxCreateMock.mockResolvedValue(sandbox)
    fetchMock.mockImplementation(okFetch)

    const { e2bSandboxProvider } = await import("../provider.js")
    const booted = await e2bSandboxProvider.boot(spec, { env: {} })
    await booted.extendTimeout!(3 * 60 * 60_000)
    expect(sandbox.setTimeout).toHaveBeenLastCalledWith(60 * 60_000)

    await booted.extendTimeout!(10 * 60_000)
    expect(sandbox.setTimeout).toHaveBeenLastCalledWith(10 * 60_000)
  })

  it("reports the configured (or default) lifetime as lifetimeMs, on boot and connect", async () => {
    const sandbox = fakeSandbox()
    sandboxCreateMock.mockResolvedValue(sandbox)
    sandboxConnectMock.mockResolvedValue(sandbox)
    fetchMock.mockImplementation(okFetch)

    const { e2bSandboxProvider } = await import("../provider.js")
    const dflt = await e2bSandboxProvider.boot(spec, { env: {} })
    expect(dflt.lifetimeMs).toBe(45 * 60_000)

    const custom = await e2bSandboxProvider.boot(
      { provider: "e2b", config: { timeoutMs: 20 * 60_000 } },
      { env: {} },
    )
    expect(custom.lifetimeMs).toBe(20 * 60_000)

    const resumed = await e2bSandboxProvider.connect!(
      "sbx_abc",
      { provider: "e2b", config: { timeoutMs: 30 * 60_000 } },
      { env: {} },
    )
    expect(resumed.lifetimeMs).toBe(30 * 60_000)
  })

  it("never shortens a running box's deadline that was extended beyond the reconnect lifetime", async () => {
    const sandbox = fakeSandbox()
    sandboxConnectMock.mockResolvedValue(sandbox)
    fetchMock.mockImplementation(okFetch)
    // The box's deadline sits 2h out (extended externally, e.g. extendTimeout):
    // reconnecting with the 45-minute default must leave it untouched.
    const endAt = new Date(Date.now() + 2 * 60 * 60_000)
    sandboxGetInfoMock.mockResolvedValue({ sandboxId: "sbx_abc", state: "running", endAt })

    const { e2bSandboxProvider } = await import("../provider.js")
    const resumed = await e2bSandboxProvider.connect!("sbx_abc", spec, { env: {} })

    expect(sandbox.setTimeout).not.toHaveBeenCalled()
    expect(resumed.lifetimeMs).toBeGreaterThan(60 * 60_000)
    // The deadline had to be read BEFORE connecting/waking the box.
    expect(sandboxGetInfoMock.mock.invocationCallOrder[0]!).toBeLessThan(
      sandboxConnectMock.mock.invocationCallOrder[0]!,
    )
  })

  it("extends a running box whose deadline is sooner than the reconnect lifetime", async () => {
    const sandbox = fakeSandbox()
    sandboxConnectMock.mockResolvedValue(sandbox)
    fetchMock.mockImplementation(okFetch)
    sandboxGetInfoMock.mockResolvedValue({
      sandboxId: "sbx_abc",
      state: "running",
      endAt: new Date(Date.now() + 5 * 60_000),
    })

    const { e2bSandboxProvider } = await import("../provider.js")
    const resumed = await e2bSandboxProvider.connect!("sbx_abc", spec, { env: {} })

    expect(sandbox.setTimeout).toHaveBeenCalledWith(45 * 60_000)
    expect(resumed.lifetimeMs).toBe(45 * 60_000)
  })

  it("keeps re-arming a PAUSED box with the reconnect lifetime, even if its old endAt is far out", async () => {
    const sandbox = fakeSandbox()
    sandboxConnectMock.mockResolvedValue(sandbox)
    fetchMock.mockImplementation(okFetch)
    sandboxGetInfoMock.mockResolvedValue({
      sandboxId: "sbx_abc",
      state: "paused",
      endAt: new Date(Date.now() + 2 * 60 * 60_000),
    })

    const { e2bSandboxProvider } = await import("../provider.js")
    const resumed = await e2bSandboxProvider.connect!("sbx_abc", spec, { env: {} })

    expect(sandbox.setTimeout).toHaveBeenCalledWith(45 * 60_000)
    expect(resumed.lifetimeMs).toBe(45 * 60_000)
  })

  it("falls back to the current re-arm behavior when reading the deadline fails, without failing the connect", async () => {
    const sandbox = fakeSandbox()
    sandboxConnectMock.mockResolvedValue(sandbox)
    fetchMock.mockImplementation(okFetch)
    sandboxGetInfoMock.mockRejectedValue(new Error("e2b API 503"))

    const { e2bSandboxProvider } = await import("../provider.js")
    const resumed = await e2bSandboxProvider.connect!("sbx_abc", spec, { env: {} })

    expect(sandbox.setTimeout).toHaveBeenCalledWith(45 * 60_000)
    expect(resumed.mcpUrl).toBe("https://sbx-abc-18790.e2b.dev/mcp")
  })

  it("re-arms a resumed box with config.connectTimeoutMs, leaving a fresh boot's lifetime alone", async () => {
    const sandbox = fakeSandbox()
    sandboxCreateMock.mockResolvedValue(sandbox)
    sandboxConnectMock.mockResolvedValue(sandbox)
    fetchMock.mockImplementation(okFetch)

    const { e2bSandboxProvider } = await import("../provider.js")
    const shortReconnect: SandboxSpec = { provider: "e2b", config: { connectTimeoutMs: 10 * 60_000 } }

    // A fresh boot keeps the default 45-minute lifetime and does not re-arm.
    const booted = await e2bSandboxProvider.boot(shortReconnect, { env: {} })
    expect(booted.lifetimeMs).toBe(45 * 60_000)
    expect(sandbox.setTimeout).not.toHaveBeenCalled()

    // The reconnect re-arms the box for the shorter window and reports it.
    const resumed = await e2bSandboxProvider.connect!("sbx_abc", shortReconnect, { env: {} })
    expect(sandbox.setTimeout).toHaveBeenCalledWith(10 * 60_000)
    expect(resumed.lifetimeMs).toBe(10 * 60_000)
  })

  describe("a failed connect never destroys the box", () => {
    const failFast: SandboxSpec = {
      provider: "e2b",
      config: { healthProbeTimeoutMs: 0, daemonReadyTimeoutMs: 5, pollIntervalMs: 5, updateCliOnBoot: false },
    }
    const failConnect = async (sandbox: ReturnType<typeof fakeSandbox>): Promise<Error> => {
      sandboxConnectMock.mockResolvedValue(sandbox)
      fetchMock.mockRejectedValue(new Error("connect refused")) // never healthy
      const { e2bSandboxProvider } = await import("../provider.js")
      return e2bSandboxProvider.connect!("sbx_abc", failFast, { env: {} }).then(
        () => expect.unreachable("connect should have failed"),
        (err: Error) => err,
      )
    }

    it("leaves a box that was running as it is, and says it is still there", async () => {
      sandboxGetInfoMock.mockResolvedValue({ state: "running" })
      const sandbox = fakeSandbox()
      const err = await failConnect(sandbox)

      expect(sandbox.kill).not.toHaveBeenCalled()
      expect(sandbox.pause).not.toHaveBeenCalled()
      expect(err.message).toMatch(/did not become healthy/)
      expect(err.message).toMatch(/"sbx_abc" was not destroyed and still exists/)
      expect(err.message).toMatch(/up to 45 min/)
      expect(isSandboxBoxGoneError(err)).toBe(false)
    })

    it("pauses again a box this connect woke up", async () => {
      sandboxGetInfoMock.mockResolvedValue({ state: "paused" })
      const sandbox = fakeSandbox()
      const err = await failConnect(sandbox)

      expect(sandbox.kill).not.toHaveBeenCalled()
      expect(sandbox.pause).toHaveBeenCalledWith({ keepMemory: true })
      expect(err.message).toMatch(/still exists.*paused again/)
    })

    it("says the box is still running when it could not be paused again", async () => {
      sandboxGetInfoMock.mockResolvedValue({ state: "paused" })
      const sandbox = fakeSandbox({ pause: vi.fn(async () => Promise.reject(new Error("e2b API 503"))) })
      const err = await failConnect(sandbox)

      expect(sandbox.kill).not.toHaveBeenCalled()
      expect(err.message).toMatch(/did not become healthy/)
      expect(err.message).toMatch(/up to 45 min/)
    })

    it("does not pause a box whose earlier state is unknown", async () => {
      sandboxGetInfoMock.mockRejectedValue(new Error("e2b API 503"))
      const sandbox = fakeSandbox()
      await failConnect(sandbox)
      expect(sandbox.kill).not.toHaveBeenCalled()
      expect(sandbox.pause).not.toHaveBeenCalled()
    })

    it("keeps the box when re-arming its lifetime fails", async () => {
      const sandbox = fakeSandbox({ setTimeout: vi.fn(async () => Promise.reject(new Error("e2b API 503"))) })
      const err = await failConnect(sandbox)
      expect(sandbox.kill).not.toHaveBeenCalled()
      expect(err.message).toMatch(/503.*"sbx_abc" was not destroyed/s)
    })

    it("reports a box that vanished during the connect as gone, not as still there", async () => {
      const { SandboxNotFoundError } = await import("e2b")
      const sandbox = fakeSandbox({
        setTimeout: vi.fn(async () => Promise.reject(new SandboxNotFoundError("Sandbox sbx_abc not found"))),
      })
      expect(isSandboxBoxGoneError(await failConnect(sandbox))).toBe(true)
    })
  })

  it("a failed boot still destroys the box it created", async () => {
    const sandbox = fakeSandbox()
    sandboxCreateMock.mockResolvedValue(sandbox)
    fetchMock.mockRejectedValue(new Error("connect refused"))
    const { e2bSandboxProvider } = await import("../provider.js")
    await expect(
      e2bSandboxProvider.boot(
        { provider: "e2b", config: { healthProbeTimeoutMs: 0, daemonReadyTimeoutMs: 5, pollIntervalMs: 5 } },
        { env: {} },
      ),
    ).rejects.toThrow(/did not become healthy/)
    expect(sandbox.kill).toHaveBeenCalledTimes(1)
  })

  it("pause(id) pauses through the control plane, without connecting", async () => {
    const { SandboxNotFoundError } = await import("e2b")
    const { e2bSandboxProvider } = await import("../provider.js")
    sandboxPauseMock.mockResolvedValueOnce(true)
    await e2bSandboxProvider.pause!("sbx_abc")
    expect(sandboxPauseMock).toHaveBeenCalledWith("sbx_abc", expect.objectContaining({ keepMemory: true }))
    expect(sandboxConnectMock).not.toHaveBeenCalled()

    sandboxPauseMock.mockRejectedValueOnce(new SandboxNotFoundError("Sandbox sbx_abc not found"))
    expect(isSandboxBoxGoneError(await e2bSandboxProvider.pause!("sbx_abc").catch(e => e))).toBe(true)
  })

  it("connectForExec opens the box for one command without touching the daemon and its stop is a no-op", async () => {
    const sandbox = fakeSandbox()
    sandboxConnectMock.mockResolvedValue(sandbox)
    const { e2bSandboxProvider } = await import("../provider.js")
    const booted = await e2bSandboxProvider.connectForExec!("sbx_abc", spec, { env: {} })
    expect(sandboxConnectMock).toHaveBeenCalledWith(
      "sbx_abc",
      expect.objectContaining({
        apiKey: process.env.E2B_API_KEY,
        timeoutMs: 45 * 60_000,
      }),
    )
    expect(sandbox.commands.run).not.toHaveBeenCalled()
    expect(sandbox.kill).not.toHaveBeenCalled()
    expect(booted.mcpUrl).toBe("https://sbx-abc-18790.e2b.dev/mcp")
    await booted.exec!({ command: "echo hi" })
    expect(sandbox.commands.run).toHaveBeenCalledWith("echo hi", expect.anything())
    await booted.stop()
    expect(sandbox.kill).not.toHaveBeenCalled()
  })

  it("launches a GitHub process with placeholders in env and removes them from output", async () => {
    const marker = "${e2b.secrets.v2.synthetic}"
    const launch = vi.fn(async () => ({ exitCode: 0, stdout: marker, stderr: marker }))
    const sandbox = fakeSandbox({ commands: { run: launch } })
    sandboxConnectMock.mockResolvedValue(sandbox)
    const { e2bSandboxProvider } = await import("../provider.js")
    const env = {
      NODE_EXTRA_CA_CERTS: "/etc/ssl/certs/ca-certificates.crt",
      GH_TOKEN: marker,
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "http.https://github.com/.extraHeader",
      GIT_CONFIG_VALUE_0: `Authorization: ${marker}`,
    }
    const lookup = vi.spyOn(e2bSandboxProvider.egressCredentials!, "processEnvironment").mockResolvedValue(env)
    try {
      const booted = await e2bSandboxProvider.connectForExec!("sbx_abc", spec, { env: {} })
      const result = await booted.exec!({ command: "gh pr list", githubEgress: true })
      expect(launch).toHaveBeenCalledWith("gh pr list", { envs: env, timeoutMs: 0 })
      expect(result.stdout).toBe("[redacted]")
      expect(result.stderr).toBe("[redacted]")
    } finally {
      lookup.mockRestore()
    }
  })

  it("a transient token read failure leaves a healthy daemon untouched", async () => {
    const sandbox = fakeSandbox({
      files: {
        read: vi.fn(async () => {
          throw Object.assign(new Error("timeout"), { name: "TimeoutError" })
        }),
        write: vi.fn(async () => ({})),
      },
    })
    sandboxConnectMock.mockResolvedValue(sandbox)
    fetchMock.mockImplementation(okFetch)
    const { e2bSandboxProvider } = await import("../provider.js")
    await expect(
      e2bSandboxProvider.connect!("sbx_abc", spec, { env: {} }),
    ).rejects.toThrow(/could not read the daemon auth token/)
    expect(sandbox.commands.run).not.toHaveBeenCalled()
    expect(sandbox.kill).not.toHaveBeenCalled()
  })

  it("replaces a daemon whose auth gate answers without 401", async () => {
    const sandbox = fakeSandbox({ files: { read: vi.fn(async () => "tok"), write: vi.fn(async () => ({})) } })
    sandboxConnectMock.mockResolvedValue(sandbox)
    fetchMock.mockImplementation(async (url: unknown) => {
      const u = String(url)
      if (u.endsWith("/sessions")) return { ok: false, status: 200 }
      return { ok: true }
    })
    const { e2bSandboxProvider } = await import("../provider.js")
    const booted = await e2bSandboxProvider.connect!("sbx_abc", spec, { env: {} })
    expect(sandbox.commands.run).toHaveBeenCalledWith(
      expect.stringContaining("pkill -f '[a]gentproto serve'"),
      expect.anything(),
    )
    expect(sandbox.commands.run).toHaveBeenCalledWith(
      expect.stringContaining("agentproto serve"),
      expect.anything(),
    )
    expect(booted.token).toBe("tok")
  })

  it("reuses a daemon whose auth gate 401s without token and accepts the stored token", async () => {
    const sandbox = fakeSandbox({ files: { read: vi.fn(async () => "stored-token"), write: vi.fn(async () => ({})) } })
    sandboxConnectMock.mockResolvedValue(sandbox)
    fetchMock.mockImplementation(async (url: unknown, init?: RequestInit) => {
      const u = String(url)
      if (u.endsWith("/sessions"))
        return init?.headers && "Authorization" in (init.headers as Record<string, string>)
          ? { ok: true, status: 200 }
          : { ok: false, status: 401 }
      return { ok: true }
    })
    const { e2bSandboxProvider } = await import("../provider.js")
    const booted = await e2bSandboxProvider.connect!("sbx_abc", spec, { env: {} })
    expect(booted.token).toBe("stored-token")
    expect(sandbox.commands.run).not.toHaveBeenCalled()
  })

  it("reattach leaves a daemon without a stored token running with a warning", async () => {
    const sandbox = fakeSandbox({
      files: {
        read: vi.fn(async () => {
          throw Object.assign(new Error("not found"), { name: "FileNotFoundError" })
        }),
        write: vi.fn(async () => ({})),
      },
    })
    sandboxConnectMock.mockResolvedValue(sandbox)
    fetchMock.mockImplementation(okFetch)
    const log = vi.fn()
    const { e2bSandboxProvider } = await import("../provider.js")
    const booted = await e2bSandboxProvider.connect!(
      "sbx_abc",
      { provider: "e2b", config: { setupCommands: ["echo hook"] } },
      { env: {}, reattach: true, log },
    )
    expect(sandbox.commands.run).toHaveBeenCalledWith("echo hook", expect.anything())
    expect(sandbox.commands.run).not.toHaveBeenCalledWith(
      expect.stringContaining("pkill"),
      expect.anything(),
    )
    expect(sandbox.kill).not.toHaveBeenCalled()
    expect(booted.token).toBeUndefined()
    expect(log).toHaveBeenCalledWith(expect.stringContaining("leaving it running"))
  })

  it("a transient 502 on the auth-gate probe neither kills the daemon nor reuses the token as verified", async () => {
    const sandbox = fakeSandbox({
      files: {
        read: vi.fn(async () => "stored-token"),
        write: vi.fn(async () => ({})),
      },
    })
    sandboxConnectMock.mockResolvedValue(sandbox)
    fetchMock.mockImplementation(async (url: unknown) => {
      if (String(url).endsWith("/sessions")) return { ok: false, status: 502 }
      return { ok: true, status: 200 }
    })
    const { e2bSandboxProvider } = await import("../provider.js")
    await expect(
      e2bSandboxProvider.connect!("sbx_abc", spec, { env: {} }),
    ).rejects.toThrow(/could not verify the daemon auth gate/)
    expect(sandbox.commands.run).not.toHaveBeenCalled()
    expect(sandbox.kill).not.toHaveBeenCalled()
  })

  it("reattach plus a 502 on the gate probe still returns the stored token", async () => {
    const sandbox = fakeSandbox({
      files: {
        read: vi.fn(async () => "stored-token"),
        write: vi.fn(async () => ({})),
      },
    })
    sandboxConnectMock.mockResolvedValue(sandbox)
    fetchMock.mockImplementation(async (url: unknown) => {
      if (String(url).endsWith("/sessions")) return { ok: false, status: 502 }
      return { ok: true, status: 200 }
    })
    const log = vi.fn()
    const { e2bSandboxProvider } = await import("../provider.js")
    const booted = await e2bSandboxProvider.connect!("sbx_abc", spec, {
      env: {},
      reattach: true,
      log,
    })
    expect(booted.token).toBe("stored-token")
    expect(sandbox.commands.run).not.toHaveBeenCalled()
    expect(sandbox.kill).not.toHaveBeenCalled()
    expect(log).toHaveBeenCalledWith(expect.stringContaining("leaving it running"))
  })

  it("restartDaemon reads the token before pkill so a read failure leaves the daemon running", async () => {
    const sandbox = fakeSandbox({
      files: {
        read: vi.fn(async () => {
          throw Object.assign(new Error("timeout"), { name: "TimeoutError" })
        }),
        write: vi.fn(async () => ({})),
      },
    })
    sandboxConnectMock.mockResolvedValue(sandbox)
    fetchMock.mockImplementation(okFetch)
    const { e2bSandboxProvider } = await import("../provider.js")
    await expect(
      e2bSandboxProvider.connect!(
        "sbx_abc",
        { provider: "e2b", config: { restartDaemon: true } },
        { env: {} },
      ),
    ).rejects.toThrow(/could not read the daemon auth token/)
    expect(sandbox.commands.run).not.toHaveBeenCalled()
    expect(sandbox.kill).not.toHaveBeenCalled()
  })

  it("a 5xx on the authenticated gate probe is unknown, not ok", async () => {
    const sandbox = fakeSandbox({
      files: {
        read: vi.fn(async () => "stored-token"),
        write: vi.fn(async () => ({})),
      },
    })
    sandboxConnectMock.mockResolvedValue(sandbox)
    fetchMock.mockImplementation(async (url: unknown, init?: RequestInit) => {
      if (String(url).endsWith("/sessions"))
        return init?.headers
          ? { ok: false, status: 503 }
          : { ok: false, status: 401 }
      return { ok: true, status: 200 }
    })
    const { e2bSandboxProvider } = await import("../provider.js")
    await expect(
      e2bSandboxProvider.connect!("sbx_abc", spec, { env: {} }),
    ).rejects.toThrow(/could not verify the daemon auth gate/)
    expect(sandbox.commands.run).not.toHaveBeenCalled()
  })

  it("refuses a stored token the running daemon rejects instead of killing it", async () => {
    const sandbox = fakeSandbox({ files: { read: vi.fn(async () => "stale-token"), write: vi.fn(async () => ({})) } })
    sandboxConnectMock.mockResolvedValue(sandbox)
    fetchMock.mockImplementation(async (url: unknown) => {
      const u = String(url)
      if (u.endsWith("/sessions")) return { ok: false, status: 401 }
      return { ok: true }
    })
    const { e2bSandboxProvider } = await import("../provider.js")
    await expect(
      e2bSandboxProvider.connect!("sbx_abc", spec, { env: {} }),
    ).rejects.toThrow(/does not match the running daemon/)
    expect(sandbox.commands.run).not.toHaveBeenCalled()
    expect(sandbox.kill).not.toHaveBeenCalled()
  })

  describe("expose: \"private\" (attachSandbox's token-gated path)", () => {
    it("returns the daemon auth token even when expose is not requested", async () => {
      const sandbox = fakeSandbox({ trafficAccessToken: "e2b_secret" })
      sandboxConnectMock.mockResolvedValue(sandbox)
      fetchMock.mockImplementation(okFetch)

      const { e2bSandboxProvider } = await import("../provider.js")
      const booted = await e2bSandboxProvider.connect!("sbx_abc", spec, { env: {} })
      expect(booted.token).toBe("test-daemon-token")
    })

    it("keeps answering for a box created before the tokens were split (stored token == traffic token)", async () => {
      // Old boxes stored the e2b traffic token AS the daemon token. Resume
      // reads the stored token, verifies it against the running daemon and
      // keeps using it: no rotation, no restart.
      const sandbox = fakeSandbox({
        trafficAccessToken: "legacy_same",
        files: { read: vi.fn(async () => "legacy_same"), write: vi.fn(async () => ({})) },
      })
      sandboxConnectMock.mockResolvedValue(sandbox)
      fetchMock.mockImplementation(async (url: unknown, init?: RequestInit) => {
        const h = (init?.headers ?? {}) as Record<string, string>
        if (h["e2b-traffic-access-token"] !== "legacy_same") return { ok: false, status: 403 }
        if (String(url).includes("/sessions")) {
          return h.Authorization === "Bearer legacy_same" ? { ok: true, status: 200 } : { ok: false, status: 401 }
        }
        return { ok: true, status: 200 }
      })

      const { e2bSandboxProvider } = await import("../provider.js")
      const booted = await e2bSandboxProvider.connect!("sbx_abc", spec, { env: {} })
      expect(booted.token).toBe("legacy_same")
      expect(booted.authHeaders).toEqual({
        Authorization: "Bearer legacy_same",
        "e2b-traffic-access-token": "legacy_same",
      })
      const ran = (sandbox.commands.run.mock.calls as unknown as Array<[string]>).map(c => c[0])
      expect(ran.some(c => c.includes("AGENTPROTO_DAEMON_AUTH_TOKEN") || c.includes("pkill"))).toBe(false)
    })

    const legacyEdgeFetch = async (url: unknown, init?: RequestInit) => {
      const h = (init?.headers ?? {}) as Record<string, string>
      if (h["e2b-traffic-access-token"] !== "legacy_same") return { ok: false, status: 403 }
      if (String(url).includes("/sessions")) {
        return h.Authorization === "Bearer legacy_same" ? { ok: true, status: 200 } : { ok: false, status: 401 }
      }
      return { ok: true, status: 200 }
    }

    it("a plain resume with equal tokens warns (without the value) and keeps the daemon running", async () => {
      const sandbox = fakeSandbox({
        trafficAccessToken: "legacy_same",
        files: { read: vi.fn(async () => "legacy_same"), write: vi.fn(async () => ({})) },
      })
      sandboxConnectMock.mockResolvedValue(sandbox)
      fetchMock.mockImplementation(legacyEdgeFetch)
      const log = vi.fn()
      const { e2bSandboxProvider } = await import("../provider.js")
      await e2bSandboxProvider.connect!("sbx_abc", spec, { env: {}, log })
      expect(log).toHaveBeenCalledWith(expect.stringContaining("replaced the next time the daemon is restarted"))
      expect(JSON.stringify(log.mock.calls)).not.toContain("legacy_same")
    })

    it("replaces an equal stored token with a fresh random one when the daemon is restarted anyway", async () => {
      const sandbox = fakeSandbox({
        trafficAccessToken: "legacy_same",
        files: { read: vi.fn(async () => "legacy_same"), write: vi.fn(async () => ({})) },
      })
      sandboxConnectMock.mockResolvedValue(sandbox)
      fetchMock.mockImplementation(legacyEdgeFetch)
      const { e2bSandboxProvider } = await import("../provider.js")
      const booted = await e2bSandboxProvider.connect!(
        "sbx_abc",
        { provider: "e2b", config: { restartDaemon: true } },
        { env: {} },
      )
      expect(booted.token).toMatch(/^[0-9a-f]{64}$/)
      expect(booted.token).not.toBe("legacy_same")
      const written = (sandbox.commands.run.mock.calls as unknown as Array<[string, { envs?: Record<string, string> }?]>)
        .map(c => c[1]?.envs?.AGENTPROTO_DAEMON_AUTH_TOKEN)
        .filter(Boolean)
      expect(written).toEqual([booted.token])
    })

    it("a closed box with no stored daemon token still returns the traffic header in authHeaders", async () => {
      const sandbox = fakeSandbox({
        trafficAccessToken: "edge_only",
        files: {
          read: vi.fn(async () => {
            throw Object.assign(new Error("not found"), { name: "FileNotFoundError" })
          }),
          write: vi.fn(async () => ({})),
        },
      })
      sandboxConnectMock.mockResolvedValue(sandbox)
      fetchMock.mockImplementation(async (_u: unknown, init?: RequestInit) =>
        (init?.headers as Record<string, string> | undefined)?.["e2b-traffic-access-token"] === "edge_only"
          ? { ok: true, status: 200 }
          : { ok: false, status: 403 })
      const { e2bSandboxProvider } = await import("../provider.js")
      const booted = await e2bSandboxProvider.connect!("sbx_abc", spec, { env: {}, reattach: true })
      expect(booted.token).toBeUndefined()
      expect(booted.authHeaders).toEqual({ "e2b-traffic-access-token": "edge_only" })
    })

    it("never follows a redirect with the edge header attached", async () => {
      const sandbox = fakeSandbox({
        trafficAccessToken: "legacy_same",
        files: { read: vi.fn(async () => "legacy_same"), write: vi.fn(async () => ({})) },
      })
      sandboxConnectMock.mockResolvedValue(sandbox)
      fetchMock.mockImplementation(legacyEdgeFetch)
      const { e2bSandboxProvider } = await import("../provider.js")
      await e2bSandboxProvider.connect!("sbx_abc", spec, { env: {} })
      expect(fetchMock.mock.calls.length).toBeGreaterThan(0)
      for (const call of fetchMock.mock.calls) {
        expect((call[1] as RequestInit).redirect).toBe("manual")
      }
    })

    it("does not return a traffic token different from the verified daemon token", async () => {
      const sandbox = fakeSandbox({ trafficAccessToken: "e2b_secret" })
      sandboxConnectMock.mockResolvedValue(sandbox)
      fetchMock.mockImplementation(okFetch)

      const { e2bSandboxProvider } = await import("../provider.js")
      const booted = await e2bSandboxProvider.connect!("sbx_abc", spec, { env: {}, expose: "private" })
      expect(booted.token).toBe("test-daemon-token")
    })

    it("falls back to the daemon auth token when expose is private and the sandbox has no traffic token", async () => {
      const sandbox = fakeSandbox()
      sandboxConnectMock.mockResolvedValue(sandbox)
      fetchMock.mockImplementation(okFetch)

      const { e2bSandboxProvider } = await import("../provider.js")
      const booted = await e2bSandboxProvider.connect!("sbx_abc", spec, { env: {}, expose: "private" })
      expect(booted.token).toBe("test-daemon-token")
    })
  })
})

describe("e2bSandboxProvider liveness (probe + gone-on-reconnect)", () => {
  beforeEach(() => {
    sandboxCreateMock.mockReset()
    sandboxConnectMock.mockReset()
    sandboxGetInfoMock.mockReset()
    vi.stubGlobal("fetch", vi.fn())
  })
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  const spec: SandboxSpec = { provider: "e2b", config: {} }

  it("probe reports alive with the provider state on GET /sandboxes/:id", async () => {
    const { Sandbox } = await import("e2b")
    const getInfo = Sandbox.getInfo as ReturnType<typeof vi.fn>
    getInfo.mockResolvedValue({ sandboxId: "sbx_abc", state: "running" })

    const { e2bSandboxProvider } = await import("../provider.js")
    const probe = await e2bSandboxProvider.probe!("sbx_abc")

    expect(getInfo).toHaveBeenCalledWith("sbx_abc", expect.objectContaining({ apiKey: process.env.E2B_API_KEY }))
    expect(probe).toEqual({ alive: true, status: "running", state: "running" })
  })

  it("probe reports when a running box's lease ends, and nothing for a paused one", async () => {
    const endAt = new Date("2030-01-01T00:00:00.000Z")
    sandboxGetInfoMock.mockResolvedValueOnce({ state: "running", endAt, lifecycle: { onTimeout: "kill" } })
    sandboxGetInfoMock.mockResolvedValueOnce({ state: "paused", endAt })
    const { e2bSandboxProvider } = await import("../provider.js")
    await expect(e2bSandboxProvider.probe!("sbx_abc")).resolves.toEqual({
      alive: true,
      status: "running",
      state: "running",
      endsAt: "2030-01-01T00:00:00.000Z",
      onTimeout: "kill",
    })
    await expect(e2bSandboxProvider.probe!("sbx_abc")).resolves.not.toHaveProperty("endsAt")
  })

  it("probe omits autoResume when the lifecycle field is absent instead of reporting false", async () => {
    sandboxGetInfoMock.mockResolvedValue({
      state: "paused",
      lifecycle: { onTimeout: "pause" },
    })
    const { e2bSandboxProvider } = await import("../provider.js")
    const probe = await e2bSandboxProvider.probe!("sbx_abc")
    expect(probe).toEqual({ alive: true, status: "paused", state: "paused", onTimeout: "pause" })
    expect("autoResume" in probe).toBe(false)
  })

  it("probe reports the real autoResume boolean when present", async () => {
    sandboxGetInfoMock.mockResolvedValue({
      state: "paused",
      lifecycle: { onTimeout: "pause", autoResume: true },
    })
    const { e2bSandboxProvider } = await import("../provider.js")
    const probe = await e2bSandboxProvider.probe!("sbx_abc")
    expect(probe).toEqual({ alive: true, status: "paused", state: "paused", onTimeout: "pause", autoResume: true })
  })

  it("probe reports NOT FOUND (alive: false) on the provider's 404, and never treats a probe error as death", async () => {
    const { Sandbox, SandboxNotFoundError } = await import("e2b")
    const getInfo = Sandbox.getInfo as ReturnType<typeof vi.fn>
    getInfo.mockRejectedValueOnce(new SandboxNotFoundError("Sandbox sbx_abc not found"))
    getInfo.mockRejectedValueOnce(new Error("e2b API 503"))

    const { e2bSandboxProvider } = await import("../provider.js")
    await expect(e2bSandboxProvider.probe!("sbx_abc")).resolves.toEqual({ alive: false, status: "gone" })
    await expect(e2bSandboxProvider.probe!("sbx_abc")).rejects.toThrow(/503/)
  })

  it("connect on a vanished box throws SandboxBoxGoneError (the portability sentinel), not the raw SDK error", async () => {
    const { SandboxNotFoundError } = await import("e2b")
    sandboxConnectMock.mockRejectedValue(new SandboxNotFoundError("Sandbox sbx_gone not found"))

    const { e2bSandboxProvider } = await import("../provider.js")
    const err = await e2bSandboxProvider.connect!("sbx_gone", spec, { env: {} }).catch(e => e)
    expect(isSandboxBoxGoneError(err)).toBe(true)
    expect(err).toBeInstanceOf(SandboxBoxGoneError)
    expect(err.message).toContain("sbx_gone")
    expect(err.cause).toBeInstanceOf(SandboxNotFoundError)
  })

  it("connect still rethrows unrelated connect failures verbatim (not box-gone)", async () => {
    sandboxConnectMock.mockRejectedValue(new Error("network reset"))

    const { e2bSandboxProvider } = await import("../provider.js")
    const err = await e2bSandboxProvider.connect!("sbx_abc", spec, { env: {} }).catch(e => e)
    expect(isSandboxBoxGoneError(err)).toBe(false)
    expect(err.message).toBe("network reset")
  })
})
