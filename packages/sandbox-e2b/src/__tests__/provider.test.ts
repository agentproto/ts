import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import type { SandboxSpec } from "@agentproto/sandbox"

const { sandboxCreateMock, sandboxGetInfoMock, sandboxSetPausedRetentionMock, sandboxSetTimeoutMock, commandExitErrorMock } = vi.hoisted(() => ({
  sandboxCreateMock: vi.fn(),
  sandboxGetInfoMock: vi.fn(),
  sandboxSetPausedRetentionMock: vi.fn(),
  sandboxSetTimeoutMock: vi.fn(),
  commandExitErrorMock: class CommandExitError extends Error {
    exitCode: number
    stdout: string
    stderr: string
    constructor(result: { exitCode: number; stdout: string; stderr: string }) {
      super(`command exited with ${result.exitCode}`)
      this.name = "CommandExitError"
      this.exitCode = result.exitCode
      this.stdout = result.stdout
      this.stderr = result.stderr
    }
  },
}))

vi.mock("e2b", () => ({
  Sandbox: { create: sandboxCreateMock, getInfo: sandboxGetInfoMock, setPausedRetention: sandboxSetPausedRetentionMock, setTimeout: sandboxSetTimeoutMock },
  CommandExitError: commandExitErrorMock,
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

describe("e2bSandboxProvider.boot", () => {
  let fetchMock: ReturnType<typeof vi.fn>

  beforeEach(() => {
    sandboxCreateMock.mockReset()
    fetchMock = vi.fn()
    vi.stubGlobal("fetch", fetchMock)
  })
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  const spec: SandboxSpec = { provider: "e2b", config: {} }

  it("boots via Sandbox.create with the resolved env, starts the daemon when not already up, and returns the mcp url", async () => {
    const sandbox = fakeSandbox()
    sandboxCreateMock.mockResolvedValue(sandbox)
    fetchMock.mockRejectedValueOnce(new Error("connect refused")) // initial probe: not up
    fetchMock.mockImplementation(okFetch) // post-start probe: healthy

    const { e2bSandboxProvider, DEFAULT_TEMPLATE } = await import("../provider.js")
    // healthProbeTimeoutMs: 0 forces exactly one initial-probe attempt (deterministic —
    // no race against the poll interval) before falling through to the start command.
    const bootSpec: SandboxSpec = { provider: "e2b", config: { healthProbeTimeoutMs: 0 } }
    const booted = await e2bSandboxProvider.boot(bootSpec, { env: { OPENROUTER_API_KEY: "k" } })

    expect(sandboxCreateMock).toHaveBeenCalledWith(
      DEFAULT_TEMPLATE,
      expect.objectContaining({ envs: { OPENROUTER_API_KEY: "k" } }),
    )
    // the stable template's recorded bake is PROVEN and no
    // cliVersion was requested, so the on-boot npm install is SKIPPED — the
    // baked image already carries the pinned CLI + adapters.
    expect(sandbox.commands.run).not.toHaveBeenCalledWith(
      expect.stringContaining("npm i -g"),
      expect.anything(),
    )
    // then starts the daemon;
    // opens the daemon's own origin allowlist for this sandbox's public host,
    // and DISABLES e2b's 60s default command timeout (timeoutMs: 0) — that
    // default applies to background commands too and was SIGKILLing the
    // daemon one minute after boot, killing every >60s agent turn.
    // Its env is the caller's passthrough PLUS the box's build env, sized
    // from the default preset (4 vCPU / 8192 MB → concurrency 2, heap 2457):
    // the adapters the daemon spawns inherit it.
    expect(sandbox.commands.run).toHaveBeenCalledWith(
      expect.stringContaining("agentproto serve --port 18790 --bind 0.0.0.0"),
      expect.objectContaining({
        background: true,
        envs: {
          OPENROUTER_API_KEY: "k",
          NODE_OPTIONS: "--max-old-space-size=2457",
          npm_config_workspace_concurrency: "2",
          TURBO_CONCURRENCY: "2",
        },
        timeoutMs: 0,
      }),
    )
    expect(sandbox.commands.run).toHaveBeenCalledWith(
      expect.stringContaining("--allow-origin 'https://sbx-abc-18790.e2b.dev'"),
      expect.anything(),
    )
    expect(booted.mcpUrl).toBe("https://sbx-abc-18790.e2b.dev/mcp")
    expect(booted.sandboxId).toBe("sbx_abc")
  })

  describe("cancelled boot (opts.signal)", () => {
    it("records and pauses a retained box even if creation completes after cancellation", async () => {
      const pause = vi.fn(async () => true)
      const sandbox = fakeSandbox({ pause })
      const abort = new AbortController()
      sandboxCreateMock.mockImplementation(async () => {
        abort.abort()
        return sandbox
      })
      const onRetainedSandboxCreated = vi.fn()
      const { e2bSandboxProvider } = await import("../provider.js")
      const err = await e2bSandboxProvider.boot(
        { provider: "e2b", config: { retain: true } },
        { env: {}, signal: abort.signal, onRetainedSandboxCreated },
      ).catch((e: unknown) => e)
      expect(err).toMatchObject({ name: "SandboxBootCancelledError", sandboxId: "sbx_abc" })
      expect((err as Error).message).toContain('Retained sandbox "sbx_abc"')
      expect(onRetainedSandboxCreated).toHaveBeenCalledWith("sbx_abc")
      expect(pause).toHaveBeenCalledWith({ keepMemory: true })
      expect(sandbox.kill).not.toHaveBeenCalled()
    })
    it("marks the error when a retained box pause fails so the ledger stays booted", async () => {
      const pause = vi.fn(async () => { throw new Error("pause refused") })
      const sandbox = fakeSandbox({ pause })
      const abort = new AbortController()
      sandboxCreateMock.mockImplementation(async () => {
        abort.abort()
        return sandbox
      })
      const { e2bSandboxProvider } = await import("../provider.js")
      const err = await e2bSandboxProvider.boot(
        { provider: "e2b", config: { retain: true } },
        { env: {}, signal: abort.signal },
      ).catch((e: unknown) => e)
      expect(err).toMatchObject({ name: "SandboxBootCancelledError", sandboxId: "sbx_abc", retainedPauseFailed: true })
      expect(sandbox.kill).not.toHaveBeenCalled()
    })

    it("kills the box at once when cancelled during a boot phase that never ends", async () => {
      const run = vi.fn(() => new Promise<never>(() => {}))
      const sandbox = fakeSandbox({ commands: { run } })
      sandboxCreateMock.mockResolvedValue(sandbox)
      const { e2bSandboxProvider } = await import("../provider.js")
      const abort = new AbortController()
      const pending = e2bSandboxProvider.boot(spec, { env: {}, signal: abort.signal }).catch((err: unknown) => err)
      await vi.waitFor(() => expect(run).toHaveBeenCalled())
      expect(sandbox.kill).not.toHaveBeenCalled()
      abort.abort()

      expect(await pending).toMatchObject({ name: "SandboxBootCancelledError", sandboxId: "sbx_abc" })
      expect(sandbox.kill).toHaveBeenCalledTimes(1)
    })

    it("kills the box when cancelled while it was being created", async () => {
      const sandbox = fakeSandbox()
      const abort = new AbortController()
      sandboxCreateMock.mockImplementation(async () => {
        abort.abort()
        return sandbox
      })
      const { e2bSandboxProvider } = await import("../provider.js")
      await expect(e2bSandboxProvider.boot(spec, { env: {}, signal: abort.signal })).rejects.toMatchObject({
        name: "SandboxBootCancelledError",
      })
      expect(sandbox.commands.run).not.toHaveBeenCalled()
      expect(sandbox.kill).toHaveBeenCalledTimes(1)
    })

    it("creates nothing when already cancelled", async () => {
      const { e2bSandboxProvider } = await import("../provider.js")
      await expect(e2bSandboxProvider.boot(spec, { env: {}, signal: AbortSignal.abort() })).rejects.toMatchObject({
        name: "SandboxBootCancelledError",
      })
      expect(sandboxCreateMock).not.toHaveBeenCalled()
    })
  })

  describe("lifecycle.onTimeout", () => {
    const bootWith = async (bootSpec: SandboxSpec) => {
      sandboxCreateMock.mockResolvedValue(fakeSandbox())
      fetchMock.mockImplementation(okFetch) // daemon already healthy
      const { e2bSandboxProvider, DEFAULT_PAUSED_RETENTION_MS } = await import("../provider.js")
      await e2bSandboxProvider.boot(bootSpec, { env: {} })
      return { opts: sandboxCreateMock.mock.calls[0]?.[1] as Record<string, unknown>, DEFAULT_PAUSED_RETENTION_MS }
    }

    it("pauses on timeout by default, so a forgotten box keeps its state", async () => {
      const { opts, DEFAULT_PAUSED_RETENTION_MS } = await bootWith({ provider: "e2b", config: {} })
      expect(opts.lifecycle).toEqual({
        onTimeout: "pause",
        // a paused box is kept until it is killed unless it carries a
        // retention, so every pause boot sets one: 7 days by default
        pausedRetentionMs: DEFAULT_PAUSED_RETENTION_MS,
      })
      expect(DEFAULT_PAUSED_RETENTION_MS).toBe(7 * 24 * 60 * 60_000)
    })

    it.each([true, false])("passes an explicit autoResume value of %s to E2B", async autoResume => {
      const { opts } = await bootWith({ provider: "e2b", config: { autoResume } })
      expect(opts.lifecycle).toMatchObject({ onTimeout: "pause", autoResume })
    })

    it("rejects auto-resume with a kill timeout before creating a sandbox", async () => {
      await expect(bootWith({
        provider: "e2b",
        config: { onTimeout: "kill", autoResume: true },
      })).rejects.toThrow("config.autoResume requires")
      expect(sandboxCreateMock).not.toHaveBeenCalled()
    })

    it("still pauses on timeout when the spec declares pause_after_idle", async () => {
      const { opts, DEFAULT_PAUSED_RETENTION_MS } = await bootWith({
        provider: "e2b",
        config: {},
        lifecycle: { pause_after_idle: "idle-120" },
      })
      expect(opts.lifecycle).toEqual({ onTimeout: "pause", pausedRetentionMs: DEFAULT_PAUSED_RETENTION_MS })
    })

    it("lets an explicit config.onTimeout win over the default", async () => {
      const { opts } = await bootWith({
        provider: "e2b",
        config: { onTimeout: "kill" },
        lifecycle: { pause_after_idle: "idle-120" },
      })
      // nothing to retain: a "kill" box never pauses, so no retention is sent
      expect(opts.lifecycle).toEqual({ onTimeout: "kill" })
    })

    it("ignores an invalid config.onTimeout and keeps the pause default", async () => {
      const { opts, DEFAULT_PAUSED_RETENTION_MS } = await bootWith({ provider: "e2b", config: { onTimeout: "explode" } })
      expect(opts.lifecycle).toEqual({ onTimeout: "pause", pausedRetentionMs: DEFAULT_PAUSED_RETENTION_MS })
    })
  })

  describe("network and daemon auth", () => {
    it("forwards config.network.exposeLocalhostPorts to Sandbox.create and rejects a non-boolean", async () => {
      sandboxCreateMock.mockResolvedValue(fakeSandbox())
      fetchMock.mockImplementation(okFetch)
      const { e2bSandboxProvider } = await import("../provider.js")
      await e2bSandboxProvider.boot(
        { provider: "e2b", config: { network: { exposeLocalhostPorts: false } } },
        { env: {} },
      )
      expect(sandboxCreateMock.mock.calls[0]?.[1]).toMatchObject({
        network: { exposeLocalhostPorts: false },
      })
      await expect(
        e2bSandboxProvider.boot(
          { provider: "e2b", config: { network: { exposeLocalhostPorts: "no" } } },
          { env: {} },
        ),
      ).rejects.toThrow(/exposeLocalhostPorts/)
    })

    it("starts the daemon with a generated auth token, writes it 0600 and returns it", async () => {
      const sandbox = fakeSandbox({
        files: {
          read: vi.fn(async () => {
            throw Object.assign(new Error("not found"), { name: "FileNotFoundError" })
          }),
          write: vi.fn(async () => ({})),
        },
      })
      sandboxCreateMock.mockResolvedValue(sandbox)
      fetchMock.mockRejectedValueOnce(new Error("connect refused"))
      fetchMock.mockImplementation(okFetch)
      const { e2bSandboxProvider } = await import("../provider.js")
      const booted = await e2bSandboxProvider.boot(
        { provider: "e2b", config: { healthProbeTimeoutMs: 0 } },
        { env: {} },
      )
      expect(booted.token).toMatch(/^[0-9a-f]{64}$/)
      const calls = sandbox.commands.run.mock.calls as unknown as Array<
        [string, { envs?: Record<string, string> }?]
      >
      const tokenCall = calls.find(c =>
        c[0].includes("AGENTPROTO_DAEMON_AUTH_TOKEN"),
      )
      expect(tokenCall?.[0]).toContain("umask 077")
      expect(tokenCall?.[0]).toContain("AGENTPROTO_DAEMON_AUTH_TOKEN")
      expect(tokenCall?.[0]).not.toContain(booted.token)
      expect(tokenCall?.[1]?.envs?.AGENTPROTO_DAEMON_AUTH_TOKEN).toBe(booted.token)
      expect(tokenCall?.[1]?.envs?.AGENTPROTO_DAEMON_CONFIG).toBe(
        "/home/user/.agentproto/config.json",
      )
      expect(tokenCall?.[1]?.envs?.AGENTPROTO_DAEMON_TOKEN_FILE).toBe(
        "/home/user/.agentproto/daemon-auth-token",
      )
      expect(tokenCall?.[0]).toContain("chmodSync(p,0o600)")
      expect(tokenCall?.[0]).toContain("process.exit(3)")
      const serveCall = calls.find(c => c[0].includes("agentproto serve"))
      expect(serveCall?.[0]).not.toContain("--auth-token")
      expect(String(serveCall?.[0])).not.toContain(booted.token)
    })

    describe("closed public traffic (e2b traffic-access header)", () => {
      const notFound = () => {
        throw Object.assign(new Error("not found"), { name: "FileNotFoundError" })
      }
      // Edge behaviour: a request without the header is refused (403).
      const edgeFetch = async (url: unknown, init?: RequestInit) => {
        const h = (init?.headers ?? {}) as Record<string, string>
        if (h["e2b-traffic-access-token"] !== "edge_secret") return { ok: false, status: 403 }
        return okFetch(url, init)
      }

      it("forwards config.network.allowPublicTraffic to Sandbox.create; omitted stays omitted", async () => {
        sandboxCreateMock.mockResolvedValue(fakeSandbox())
        fetchMock.mockImplementation(okFetch)
        const { e2bSandboxProvider } = await import("../provider.js")
        await e2bSandboxProvider.boot(
          { provider: "e2b", config: { network: { allowPublicTraffic: false } } },
          { env: {} },
        )
        expect(sandboxCreateMock.mock.calls[0]?.[1]).toMatchObject({ network: { allowPublicTraffic: false } })
        sandboxCreateMock.mockClear()
        sandboxCreateMock.mockResolvedValue(fakeSandbox())
        await e2bSandboxProvider.boot({ provider: "e2b", config: {} }, { env: {} })
        expect(sandboxCreateMock.mock.calls[0]?.[1]).not.toHaveProperty("network")
        await expect(
          e2bSandboxProvider.boot(
            { provider: "e2b", config: { network: { allowPublicTraffic: "no" } } },
            { env: {} },
          ),
        ).rejects.toThrow(/allowPublicTraffic/)
      })

      it("generates a daemon token independent of the traffic token and sends the header on its calls", async () => {
        const sandbox = fakeSandbox({
          trafficAccessToken: "edge_secret",
          files: { read: vi.fn(notFound), write: vi.fn(async () => ({})) },
        })
        sandboxCreateMock.mockResolvedValue(sandbox)
        fetchMock.mockImplementation(edgeFetch)
        const { e2bSandboxProvider } = await import("../provider.js")
        const booted = await e2bSandboxProvider.boot(
          { provider: "e2b", config: { network: { allowPublicTraffic: false }, healthProbeTimeoutMs: 0 } },
          { env: {} },
        )
        expect(booted.token).toMatch(/^[0-9a-f]{64}$/)
        expect(booted.token).not.toBe("edge_secret")
        expect(booted.authHeaders).toEqual({
          Authorization: `Bearer ${booted.token}`,
          "e2b-traffic-access-token": "edge_secret",
        })
        // Every probe carried the edge header (none would have passed otherwise).
        for (const call of fetchMock.mock.calls) {
          expect((call[1] as RequestInit).headers).toMatchObject({ "e2b-traffic-access-token": "edge_secret" })
        }
        // The traffic token is never written into the box as the daemon token.
        const written = (sandbox.commands.run.mock.calls as unknown as Array<[string, { envs?: Record<string, string> }?]>)
          .map(c => c[1]?.envs?.AGENTPROTO_DAEMON_AUTH_TOKEN)
          .filter(Boolean)
        expect(written).toEqual([booted.token])
      })

      it("sends no traffic header when the box has no traffic token", async () => {
        sandboxCreateMock.mockResolvedValue(fakeSandbox())
        fetchMock.mockImplementation(okFetch)
        const { e2bSandboxProvider } = await import("../provider.js")
        const booted = await e2bSandboxProvider.boot(spec, { env: {} })
        expect(booted.authHeaders).toEqual({ Authorization: "Bearer test-daemon-token" })
      })
    })

    it("reuses the stored token when the daemon is already up, without restarting it", async () => {
      const sandbox = fakeSandbox()
      sandboxCreateMock.mockResolvedValue(sandbox)
      fetchMock.mockImplementation(okFetch)
      const { e2bSandboxProvider } = await import("../provider.js")
      const booted = await e2bSandboxProvider.boot({ provider: "e2b", config: {} }, { env: {} })
      expect(booted.token).toBe("test-daemon-token")
      expect(sandbox.commands.run).not.toHaveBeenCalledWith(
        expect.stringContaining("agentproto serve"),
        expect.anything(),
      )
    })

    it("replaces an ungated already-running daemon with an auth-gated one", async () => {
      const sandbox = fakeSandbox({
        files: { read: vi.fn(async () => ""), write: vi.fn(async () => ({})) },
      })
      sandboxCreateMock.mockResolvedValue(sandbox)
      fetchMock.mockImplementation(okFetch)
      const { e2bSandboxProvider } = await import("../provider.js")
      const booted = await e2bSandboxProvider.boot({ provider: "e2b", config: {} }, { env: {} })
      expect(sandbox.commands.run).toHaveBeenCalledWith(
        expect.stringContaining("pkill -f '[a]gentproto serve'"),
        expect.anything(),
      )
      const calls = sandbox.commands.run.mock.calls as unknown as Array<
        [string, { envs?: Record<string, string> }?]
      >
      const tokenCall = calls.find(c => c[0].includes("AGENTPROTO_DAEMON_AUTH_TOKEN"))
      expect(tokenCall?.[1]?.envs?.AGENTPROTO_DAEMON_AUTH_TOKEN).toBe(booted.token)
      expect(tokenCall?.[0]).not.toContain(booted.token)
      expect(booted.token).toMatch(/^[0-9a-f]{64}$/)
    })
  })

    it("reuses a stored token when the daemon must be restarted", async () => {
      const sandbox = fakeSandbox({
        files: { read: vi.fn(async () => "stored-token"), write: vi.fn(async () => ({})) },
      })
      sandboxCreateMock.mockResolvedValue(sandbox)
      fetchMock.mockRejectedValueOnce(new Error("connect refused"))
      fetchMock.mockImplementation(okFetch)
      const { e2bSandboxProvider } = await import("../provider.js")
      const booted = await e2bSandboxProvider.boot(
        { provider: "e2b", config: { healthProbeTimeoutMs: 0 } },
        { env: {} },
      )
      expect(booted.token).toBe("stored-token")
      const calls = sandbox.commands.run.mock.calls as unknown as Array<
        [string, { envs?: Record<string, string> }?]
      >
      const tokenCall = calls.find(c => c[0].includes("AGENTPROTO_DAEMON_AUTH_TOKEN"))
      expect(tokenCall?.[1]?.envs?.AGENTPROTO_DAEMON_AUTH_TOKEN).toBe("stored-token")
    })

    it("shell-quotes the workspace in the daemon start command", async () => {
      const sandbox = fakeSandbox()
      sandboxCreateMock.mockResolvedValue(sandbox)
      fetchMock.mockRejectedValueOnce(new Error("connect refused"))
      fetchMock.mockImplementation(okFetch)
      const { e2bSandboxProvider } = await import("../provider.js")
      await e2bSandboxProvider.boot(
        {
          provider: "e2b",
          config: { workspace: "/work/my space'q", healthProbeTimeoutMs: 0 },
        },
        { env: {} },
      )
      const calls = sandbox.commands.run.mock.calls as unknown as Array<[string, unknown]>
      const serve = calls.find(c => c[0].includes("agentproto serve"))
      expect(serve?.[0]).toContain(`--workspace '/work/my space'\\''q'`)
    })

  describe("paused retention", () => {
    const bootWith = async (config: Record<string, unknown>) => {
      sandboxCreateMock.mockResolvedValue(fakeSandbox())
      fetchMock.mockImplementation(okFetch) // daemon already healthy
      const { e2bSandboxProvider } = await import("../provider.js")
      await e2bSandboxProvider.boot({ provider: "e2b", config }, { env: {} })
      return sandboxCreateMock.mock.calls[0]?.[1] as { lifecycle?: Record<string, unknown> }
    }

    it("defaults to 7 days, so a box resumed within the week still has its state", async () => {
      expect((await bootWith({})).lifecycle).toEqual({
        onTimeout: "pause",
        pausedRetentionMs: 7 * 24 * 60 * 60_000,
      })
    })

    it("rejects config.retain combined with an explicit kill timeout or paused retention", async () => {
      const { e2bSandboxProvider } = await import("../provider.js")
      await expect(e2bSandboxProvider.boot(
        { provider: "e2b", config: { retain: true, onTimeout: "kill" } },
        { env: {} },
      )).rejects.toThrow(/config\.retain conflicts with config\.onTimeout/)
      await expect(e2bSandboxProvider.boot(
        { provider: "e2b", config: { retain: true, pausedRetentionMs: 3_600_000 } },
        { env: {} },
      )).rejects.toThrow(/config\.retain conflicts with config\.pausedRetentionMs/)
    })

    it("uses config.pausedRetentionMs when set", async () => {
      expect((await bootWith({ pausedRetentionMs: 24 * 60 * 60_000 })).lifecycle).toEqual({
        onTimeout: "pause",
        pausedRetentionMs: 24 * 60 * 60_000,
      })
    })

    it("keeps paused boxes indefinitely with config.pausedRetentionMs: null", async () => {
      // e2b's own default: no retention field at all, so the box stays until
      // it is killed explicitly
      expect((await bootWith({ pausedRetentionMs: null })).lifecycle).toEqual({ onTimeout: "pause" })
    })

    it("accepts e2b's exact bounds, 1 hour and 100 years", async () => {
      const hour = 60 * 60_000
      const century = 100 * 365 * 24 * 60 * 60_000
      expect((await bootWith({ pausedRetentionMs: hour })).lifecycle?.pausedRetentionMs).toBe(hour)
      sandboxCreateMock.mockClear()
      expect((await bootWith({ pausedRetentionMs: century })).lifecycle?.pausedRetentionMs).toBe(century)
    })

    it("sends no retention for a kill box", async () => {
      const opts = await bootWith({ onTimeout: "kill", pausedRetentionMs: 24 * 60 * 60_000 })
      expect(opts.lifecycle).toEqual({ onTimeout: "kill" })
    })

    it.each([
      ["below 1 hour", 59 * 60_000],
      ["above 100 years", 100 * 365 * 24 * 60 * 60_000 + 60_000],
      ["not a whole number of seconds", 90 * 60_000 + 500],
      ["not finite", Number.POSITIVE_INFINITY],
    ])("fails the boot on an out-of-bounds retention (%s) instead of retaining forever", async (_label, value) => {
      const { e2bSandboxProvider } = await import("../provider.js")
      await expect(e2bSandboxProvider.boot({ provider: "e2b", config: { pausedRetentionMs: value } }, { env: {} })).rejects.toThrow(
        /config\.pausedRetentionMs/,
      )
      // a rejected retention creates nothing: no box to leak
      expect(sandboxCreateMock).not.toHaveBeenCalled()
    })

    it("fails the boot on a wrongly typed retention rather than falling back to the default", async () => {
      const { e2bSandboxProvider } = await import("../provider.js")
      await expect(
        e2bSandboxProvider.boot({ provider: "e2b", config: { pausedRetentionMs: "7d" } }, { env: {} }),
      ).rejects.toThrow(/config\.pausedRetentionMs must be a number of milliseconds or null/)
      expect(sandboxCreateMock).not.toHaveBeenCalled()
    })
  })

  it("installs config.installPackages alongside the CLI update in ONE npm invocation (adapter survives the update)", async () => {
    const sandbox = fakeSandbox()
    sandboxCreateMock.mockResolvedValue(sandbox)
    fetchMock.mockRejectedValueOnce(new Error("connect refused"))
    fetchMock.mockImplementation(okFetch)

    const { e2bSandboxProvider } = await import("../provider.js")
    const bootSpec: SandboxSpec = {
      provider: "e2b",
      config: {
        healthProbeTimeoutMs: 0,
        installPackages: [
          "@agentproto/adapter-claude-sdk@latest",
          "@anthropic-ai/claude-code@latest",
        ],
      },
    }
    await e2bSandboxProvider.boot(bootSpec, { env: {} })

    expect(sandbox.commands.run).toHaveBeenCalledWith(
      "sudo npm i -g @agentproto/cli@latest '@agentproto/adapter-claude-sdk@latest' '@anthropic-ai/claude-code@latest'",
      expect.anything(),
    )
  })

  it("pins the boot CLI install to config.cliVersion instead of @latest", async () => {
    const sandbox = fakeSandbox()
    sandboxCreateMock.mockResolvedValue(sandbox)
    fetchMock.mockRejectedValueOnce(new Error("connect refused"))
    fetchMock.mockImplementation(okFetch)

    const { e2bSandboxProvider } = await import("../provider.js")
    const bootSpec: SandboxSpec = {
      provider: "e2b",
      config: { healthProbeTimeoutMs: 0, cliVersion: "0.8.0" },
    }
    await e2bSandboxProvider.boot(bootSpec, { env: {} })

    expect(sandbox.commands.run).toHaveBeenCalledWith(
      "sudo npm i -g @agentproto/cli@0.8.0",
      expect.anything(),
    )
  })

  it("pins the CLI version alongside installPackages in one npm invocation", async () => {
    const sandbox = fakeSandbox()
    sandboxCreateMock.mockResolvedValue(sandbox)
    fetchMock.mockRejectedValueOnce(new Error("connect refused"))
    fetchMock.mockImplementation(okFetch)

    const { e2bSandboxProvider } = await import("../provider.js")
    const bootSpec: SandboxSpec = {
      provider: "e2b",
      config: {
        healthProbeTimeoutMs: 0,
        cliVersion: "0.8.0",
        installPackages: ["@agentproto/adapter-claude-sdk@latest"],
      },
    }
    await e2bSandboxProvider.boot(bootSpec, { env: {} })

    expect(sandbox.commands.run).toHaveBeenCalledWith(
      "sudo npm i -g @agentproto/cli@0.8.0 '@agentproto/adapter-claude-sdk@latest'",
      expect.anything(),
    )
  })

  it("defaults the boot CLI install to @latest on a CUSTOM template with no cliVersion", async () => {
    const sandbox = fakeSandbox()
    sandboxCreateMock.mockResolvedValue(sandbox)
    fetchMock.mockRejectedValueOnce(new Error("connect refused"))
    fetchMock.mockImplementation(okFetch)

    const { e2bSandboxProvider } = await import("../provider.js")
    const bootSpec: SandboxSpec = {
      provider: "e2b",
      config: { healthProbeTimeoutMs: 0, template: "custom-template" },
    }
    await e2bSandboxProvider.boot(bootSpec, { env: {} })

    expect(sandbox.commands.run).toHaveBeenCalledWith(
      "sudo npm i -g @agentproto/cli@latest",
      expect.anything(),
    )
  })

  it("skips the boot install on the PROVEN stable template when the pin matches", async () => {
    const sandbox = fakeSandbox()
    sandboxCreateMock.mockResolvedValue(sandbox)
    fetchMock.mockRejectedValueOnce(new Error("connect refused"))
    fetchMock.mockImplementation(okFetch)

    const { e2bSandboxProvider, resolveUpdateCli, TEMPLATES } = await import("../provider.js")
    // the committed stable record is PROVEN against a real bake; read the
    // pin from it so a template promotion does not break this test
    const bakedCli = TEMPLATES.stable.baked.cli
    expect(bakedCli).toMatch(/^\d+\.\d+\.\d+/)
    const bootSpec: SandboxSpec = {
      provider: "e2b",
      config: { healthProbeTimeoutMs: 0, cliVersion: bakedCli! }, // matches the baked pin
    }
    await e2bSandboxProvider.boot(bootSpec, { env: {} })

    // proven bake + matching pin → the on-boot install is skipped
    expect(sandbox.commands.run).not.toHaveBeenCalledWith(
      expect.stringContaining("npm i -g"),
      expect.anything(),
    )
    // unit-level: a proven bake matching the pin (or an unset cliVersion,
    // where the bake IS the pin) skips the legacy install
    expect(resolveUpdateCli({ cliVersion: bakedCli! }, TEMPLATES.stable.id!)).toBe(false)
    expect(resolveUpdateCli({}, TEMPLATES.stable.id!)).toBe(false)
  })

  describe("resolveUpdateCli — recorded bake gates the skip", () => {
    const templatesWithBake = {
      stable: {
        id: "bakedid000000000000",
        baked: { cli: "0.17.0" },
      },
    }

    it("skips when the recorded bake matches the declared pin (cliVersion unset — the bake IS the pin)", async () => {
      const { resolveUpdateCli } = await import("../provider.js")
      expect(resolveUpdateCli({}, "bakedid000000000000", templatesWithBake)).toBe(false)
    })

    it("skips when the recorded bake matches the requested cliVersion", async () => {
      const { resolveUpdateCli } = await import("../provider.js")
      expect(resolveUpdateCli({ cliVersion: "0.17.0" }, "bakedid000000000000", templatesWithBake)).toBe(false)
    })

    it("installs when the requested cliVersion differs from the recorded bake", async () => {
      const { resolveUpdateCli } = await import("../provider.js")
      expect(resolveUpdateCli({ cliVersion: "0.8.0" }, "bakedid000000000000", templatesWithBake)).toBe(true)
    })

    it("installs on an unknown template id (no bake record)", async () => {
      const { resolveUpdateCli } = await import("../provider.js")
      expect(resolveUpdateCli({}, "custom-template", templatesWithBake)).toBe(true)
    })
  })

  it("explicit updateCliOnBoot: true overrides the baked-template skip", async () => {
    const sandbox = fakeSandbox()
    sandboxCreateMock.mockResolvedValue(sandbox)
    fetchMock.mockRejectedValueOnce(new Error("connect refused"))
    fetchMock.mockImplementation(okFetch)

    const { e2bSandboxProvider } = await import("../provider.js")
    const bootSpec: SandboxSpec = {
      provider: "e2b",
      config: { healthProbeTimeoutMs: 0, updateCliOnBoot: true },
    }
    await e2bSandboxProvider.boot(bootSpec, { env: {} })

    expect(sandbox.commands.run).toHaveBeenCalledWith(
      "sudo npm i -g @agentproto/cli@latest",
      expect.anything(),
    )
  })

  it("runs config.setupCommands AFTER the npm install and BEFORE agentproto serve", async () => {
    const calls: string[] = []
    const sandbox = fakeSandbox({
      commands: {
        run: vi.fn(async (cmd: string) => {
          calls.push(cmd)
          return {}
        }),
      },
    })
    sandboxCreateMock.mockResolvedValue(sandbox)
    fetchMock.mockRejectedValueOnce(new Error("connect refused"))
    fetchMock.mockImplementation(okFetch)

    const { e2bSandboxProvider } = await import("../provider.js")
    const bootSpec: SandboxSpec = {
      provider: "e2b",
      config: {
        healthProbeTimeoutMs: 0,
        template: "custom-template",
        setupCommands: ["install-hook-a", "install-hook-b"],
      },
    }
    await e2bSandboxProvider.boot(bootSpec, { env: { OPENROUTER_API_KEY: "k" } })

    // each setup command is host-executed with the resolved env (passthrough
    // + the box's build env)
    const expectedEnv = {
      OPENROUTER_API_KEY: "k",
      NODE_OPTIONS: "--max-old-space-size=2457",
      npm_config_workspace_concurrency: "2",
      TURBO_CONCURRENCY: "2",
    }
    expect(sandbox.commands.run).toHaveBeenCalledWith("install-hook-a", expect.objectContaining({ envs: expectedEnv }))
    expect(sandbox.commands.run).toHaveBeenCalledWith("install-hook-b", expect.objectContaining({ envs: expectedEnv }))
    // ordering: npm install → setup commands (in order) → serve
    const npmIdx = calls.findIndex(c => c.startsWith("sudo npm i -g"))
    const aIdx = calls.indexOf("install-hook-a")
    const bIdx = calls.indexOf("install-hook-b")
    const serveIdx = calls.findIndex(c => c.includes("agentproto serve"))
    expect(npmIdx).toBeGreaterThanOrEqual(0)
    expect(npmIdx).toBeLessThan(aIdx)
    expect(aIdx).toBeLessThan(bIdx)
    expect(bIdx).toBeLessThan(serveIdx)
  })

  describe("config.uploads (host files written into the box before setup)", () => {
    let root: string
    beforeEach(async () => {
      const { mkdtempSync, writeFileSync } = await import("node:fs")
      const { tmpdir } = await import("node:os")
      const { join } = await import("node:path")
      root = mkdtempSync(join(tmpdir(), "e2b-uploads-"))
      writeFileSync(join(root, "bundle.tar"), "TARBYTES")
      vi.stubEnv("AGENTPROTO_SANDBOX_UPLOAD_ROOT", root)
    })
    afterEach(() => {
      vi.unstubAllEnvs()
    })

    it("writes each upload into the box BEFORE the setup commands that consume it", async () => {
      const order: string[] = []
      const write = vi.fn(async (path: string, _data: ArrayBuffer) => (order.push(`write:${path}`), {}))
      const sandbox = fakeSandbox({
        commands: { run: vi.fn(async (cmd: string) => (order.push(`run:${cmd}`), {})) },
        files: { write, read: vi.fn(async () => "test-daemon-token") },
      })
      sandboxCreateMock.mockResolvedValue(sandbox)
      fetchMock.mockRejectedValueOnce(new Error("connect refused"))
      fetchMock.mockImplementation(okFetch)
      const { e2bSandboxProvider } = await import("../provider.js")
      await e2bSandboxProvider.boot(
        {
          provider: "e2b",
          config: {
            healthProbeTimeoutMs: 0,
            updateCliOnBoot: false,
            uploads: [{ from: `${root}/bundle.tar`, to: "/tmp/bundle.tar" }],
            setupCommands: ["tar -xf /tmp/bundle.tar"],
          },
        },
        { env: {} },
      )
      const written = write.mock.calls[0]!
      expect(written[0]).toBe("/tmp/bundle.tar")
      expect(Buffer.from(written[1]).toString()).toBe("TARBYTES")
      expect(order.indexOf("write:/tmp/bundle.tar")).toBeLessThan(order.indexOf("run:tar -xf /tmp/bundle.tar"))
    })

    it("refuses a host path outside AGENTPROTO_SANDBOX_UPLOAD_ROOT (and kills the box)", async () => {
      const write = vi.fn()
      const sandbox = fakeSandbox({ files: { write } })
      sandboxCreateMock.mockResolvedValue(sandbox)
      const { e2bSandboxProvider } = await import("../provider.js")
      await expect(
        e2bSandboxProvider.boot(
          { provider: "e2b", config: { uploads: [{ from: `${root}/../etc-passwd`, to: "/tmp/x" }] } },
          { env: {} },
        ),
      ).rejects.toThrow(/outside AGENTPROTO_SANDBOX_UPLOAD_ROOT/)
      expect(write).not.toHaveBeenCalled()
      expect(sandbox.kill).toHaveBeenCalled()
    })

    it("rejects a malformed upload entry instead of dropping it silently", async () => {
      const write = vi.fn()
      sandboxCreateMock.mockResolvedValue(fakeSandbox({ files: { write } }))
      const { e2bSandboxProvider } = await import("../provider.js")
      await expect(
        e2bSandboxProvider.boot({ provider: "e2b", config: { uploads: [{ from: `${root}/bundle.tar`, too: "/tmp/x" }] } }, { env: {} }),
      ).rejects.toThrow(/config\.uploads\[0\] needs string "from" and "to"/)
      expect(write).not.toHaveBeenCalled()
    })

    it("refuses every upload when the daemon has no AGENTPROTO_SANDBOX_UPLOAD_ROOT", async () => {
      vi.stubEnv("AGENTPROTO_SANDBOX_UPLOAD_ROOT", "")
      const write = vi.fn()
      const sandbox = fakeSandbox({ files: { write } })
      sandboxCreateMock.mockResolvedValue(sandbox)
      const { e2bSandboxProvider } = await import("../provider.js")
      await expect(
        e2bSandboxProvider.boot(
          { provider: "e2b", config: { uploads: [{ from: `${root}/bundle.tar`, to: "/tmp/x" }] } },
          { env: {} },
        ),
      ).rejects.toThrow(/AGENTPROTO_SANDBOX_UPLOAD_ROOT is not set/)
      expect(write).not.toHaveBeenCalled()
    })
  })

  it("restartDaemon: stops an autostarted daemon so the box serves the CLI the setup commands installed", async () => {
    const calls: string[] = []
    const sandbox = fakeSandbox({ commands: { run: vi.fn(async (cmd: string) => (calls.push(cmd), {})) } })
    sandboxCreateMock.mockResolvedValue(sandbox)
    fetchMock.mockImplementation(okFetch) // a daemon would answer the probe (autostart)
    const { e2bSandboxProvider } = await import("../provider.js")
    await e2bSandboxProvider.boot(
      { provider: "e2b", config: { restartDaemon: true, updateCliOnBoot: false, swapMb: 0, setupCommands: ["install-pr-cli"] } },
      { env: {} },
    )
    const kill = calls.findIndex(c => c.startsWith("pkill") && c.includes("gentproto serve"))
    const setup = calls.indexOf("install-pr-cli")
    const serve = calls.findIndex(c => c.startsWith("agentproto serve"))
    expect(kill).toBeGreaterThanOrEqual(0)
    expect(kill).toBeLessThan(setup)
    expect(setup).toBeLessThan(serve)
  })

  it("a failing setup command names itself and its stderr, not a bare exit status", async () => {
    const { CommandExitError } = await import("e2b")
    const sandbox = fakeSandbox({
      commands: {
        run: vi.fn(async (cmd: string) => {
          if (cmd === "mkdir -p /home/runner/x") {
            throw new (CommandExitError as unknown as new (r: object) => Error)({ exitCode: 1, stdout: "", stderr: "mkdir: cannot create directory '/home/runner': Permission denied" })
          }
          return {}
        }),
      },
    })
    sandboxCreateMock.mockResolvedValue(sandbox)
    fetchMock.mockRejectedValueOnce(new Error("connect refused"))
    const { e2bSandboxProvider } = await import("../provider.js")
    await expect(
      e2bSandboxProvider.boot(
        { provider: "e2b", config: { healthProbeTimeoutMs: 0, updateCliOnBoot: false, setupCommands: ["mkdir -p /home/runner/x"] } },
        { env: {} },
      ),
    ).rejects.toThrow(/setup command failed \(exit 1\): mkdir -p \/home\/runner\/x: mkdir: cannot create directory '\/home\/runner': Permission denied/)
  })

  it("runs no setup commands when config.setupCommands is absent", async () => {
    const sandbox = fakeSandbox()
    sandboxCreateMock.mockResolvedValue(sandbox)
    fetchMock.mockRejectedValueOnce(new Error("connect refused"))
    fetchMock.mockImplementation(okFetch)

    const { e2bSandboxProvider } = await import("../provider.js")
    const bootSpec: SandboxSpec = { provider: "e2b", config: { healthProbeTimeoutMs: 0, swapMb: 0 } }
    await e2bSandboxProvider.boot(bootSpec, { env: {} })

    // proven stable bake + no cliVersion → install skipped; the box gets its
    // profile.d build-env file, writes the daemon auth token and runs the
    // daemon serve command (no stray provision commands)
    expect(sandbox.commands.run).toHaveBeenCalledTimes(3)
  })

  it("enables swap on a fresh boot, before the daemon starts, unless swapMb is 0", async () => {
    const sandbox = fakeSandbox()
    sandboxCreateMock.mockResolvedValue(sandbox)
    fetchMock.mockRejectedValueOnce(new Error("connect refused"))
    fetchMock.mockImplementation(okFetch)

    const { e2bSandboxProvider, buildSwapCommand, DEFAULT_SWAP_MB } = await import("../provider.js")
    await e2bSandboxProvider.boot({ provider: "e2b", config: { healthProbeTimeoutMs: 0 } }, { env: {} })

    const commands = (sandbox.commands.run as ReturnType<typeof vi.fn>).mock.calls.map(c => String(c[0]))
    expect(commands[0]).toBe(buildSwapCommand(DEFAULT_SWAP_MB))
    expect(commands[0]).toContain("fallocate -l 4096M /swapfile")
    expect(commands[0]).toContain("swapon --show")
    expect(commands.findIndex(c => c.startsWith("agentproto serve"))).toBeGreaterThan(0)
  })

  it("a box that cannot enable swap still boots", async () => {
    const sandbox = fakeSandbox()
    const run = sandbox.commands.run as ReturnType<typeof vi.fn>
    const original = run.getMockImplementation()
    run.mockImplementation(async (command: string, opts: unknown) => {
      if (command.includes("swapon")) throw new Error("permission denied")
      return original ? original(command, opts) : { exitCode: 0, stdout: "", stderr: "" }
    })
    sandboxCreateMock.mockResolvedValue(sandbox)
    fetchMock.mockRejectedValueOnce(new Error("connect refused"))
    fetchMock.mockImplementation(okFetch)

    const { e2bSandboxProvider } = await import("../provider.js")
    await expect(
      e2bSandboxProvider.boot({ provider: "e2b", config: { healthProbeTimeoutMs: 0, swapMb: 2048 } }, { env: {} }),
    ).resolves.toBeDefined()
    expect(sandbox.kill).not.toHaveBeenCalled()
  })

  it("defaults the sandbox LIFETIME to 45min — never e2b's 5-minute default (mid-turn reaper)", async () => {
    const sandbox = fakeSandbox()
    sandboxCreateMock.mockResolvedValue(sandbox)
    fetchMock.mockImplementation(okFetch)

    const { e2bSandboxProvider, DEFAULT_TEMPLATE } = await import("../provider.js")
    await e2bSandboxProvider.boot(spec, { env: {} })

    expect(sandboxCreateMock).toHaveBeenCalledWith(
      DEFAULT_TEMPLATE,
      expect.objectContaining({ timeoutMs: 45 * 60_000 }),
    )
  })

  it("config.timeoutMs still overrides the lifetime default", async () => {
    const sandbox = fakeSandbox()
    sandboxCreateMock.mockResolvedValue(sandbox)
    fetchMock.mockImplementation(okFetch)

    const { e2bSandboxProvider } = await import("../provider.js")
    await e2bSandboxProvider.boot(
      { provider: "e2b", config: { timeoutMs: 120_000 } },
      { env: {} },
    )

    expect(sandboxCreateMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ timeoutMs: 120_000 }),
    )
  })

  it("stamps tenantId / owner / label metadata on the box from the spawn context", async () => {
    const sandbox = fakeSandbox()
    sandboxCreateMock.mockResolvedValue(sandbox)
    fetchMock.mockImplementation(okFetch)

    const { e2bSandboxProvider } = await import("../provider.js")
    await e2bSandboxProvider.boot(
      {
        provider: "e2b",
        config: { sessionHolder: "sess_abc123", sessionLabel: "pr-review", workspaceSlug: "agentproto" },
      },
      { env: { OPENROUTER_API_KEY: "k" } },
    )

    const createOpts = sandboxCreateMock.mock.calls[0]?.[1] as { metadata?: Record<string, string> }
    expect(createOpts.metadata).toEqual({
      tenantId: "agentproto",
      owner: "sess_abc123",
      label: "pr-review",
    })
    // Only identifiers: the env handed to the box never lands in metadata.
    expect(JSON.stringify(createOpts.metadata)).not.toContain("OPENROUTER_API_KEY")
  })

  it("omits metadata when the spawn context names nobody", async () => {
    vi.stubEnv("AGENTPROTO_SESSION_ID", "")
    const sandbox = fakeSandbox()
    sandboxCreateMock.mockResolvedValue(sandbox)
    fetchMock.mockImplementation(okFetch)

    const { e2bSandboxProvider } = await import("../provider.js")
    await e2bSandboxProvider.boot(spec, { env: {} })

    expect(sandboxCreateMock.mock.calls[0]?.[1]).not.toHaveProperty("metadata")
    vi.unstubAllEnvs()
  })

  it("skips the CLI update when updateCliOnBoot is false", async () => {
    const sandbox = fakeSandbox()
    sandboxCreateMock.mockResolvedValue(sandbox)
    fetchMock.mockRejectedValueOnce(new Error("connect refused"))
    fetchMock.mockImplementation(okFetch)

    const { e2bSandboxProvider } = await import("../provider.js")
    const bootSpec: SandboxSpec = {
      provider: "e2b",
      config: { healthProbeTimeoutMs: 0, updateCliOnBoot: false },
    }
    await e2bSandboxProvider.boot(bootSpec, { env: {} })

    expect(sandbox.commands.run).not.toHaveBeenCalledWith(
      "sudo npm i -g @agentproto/cli@latest",
      expect.anything(),
    )
    expect(sandbox.commands.run).toHaveBeenCalledWith(
      expect.stringContaining("agentproto serve"),
      expect.anything(),
    )
  })

  it("skips starting the daemon when the health probe already succeeds (autostart case)", async () => {
    const sandbox = fakeSandbox()
    sandboxCreateMock.mockResolvedValue(sandbox)
    fetchMock.mockImplementation(okFetch)

    const { e2bSandboxProvider } = await import("../provider.js")
    await e2bSandboxProvider.boot({ ...spec, config: { ...spec.config, swapMb: 0 } }, { env: {} })

    // no serve command — but the profile.d build-env file IS still written,
    // so the autostarted daemon's box picks the vars up on every login-shell
    // command from here on
    expect(sandbox.commands.run).not.toHaveBeenCalledWith(
      expect.stringContaining("agentproto serve"),
      expect.anything(),
    )
    expect(sandbox.commands.run).toHaveBeenCalledWith(
      expect.stringContaining("/etc/profile.d/agentproto-build.sh"),
      expect.anything(),
    )
  })

  it("still runs config.setupCommands when the daemon was already autostarted — the hook install must not be skipped", async () => {
    const sandbox = fakeSandbox()
    sandboxCreateMock.mockResolvedValue(sandbox)
    fetchMock.mockImplementation(okFetch) // health probe succeeds immediately: autostart case

    const { e2bSandboxProvider } = await import("../provider.js")
    const bootSpec: SandboxSpec = {
      provider: "e2b",
      config: { setupCommands: ["install-hook-a"], swapMb: 0 },
    }
    await e2bSandboxProvider.boot(bootSpec, { env: { OPENROUTER_API_KEY: "k" } })

    // the setup command still lands even though this provider never had to
    // start the daemon itself, with the same merged env (passthrough + build env)
    expect(sandbox.commands.run).toHaveBeenCalledWith(
      "install-hook-a",
      expect.objectContaining({
        envs: {
          OPENROUTER_API_KEY: "k",
          NODE_OPTIONS: "--max-old-space-size=2457",
          npm_config_workspace_concurrency: "2",
          TURBO_CONCURRENCY: "2",
        },
      }),
    )
    // but the CLI update and `agentproto serve` are still skipped — only the
    // profile.d build-env write and the setup command ran
    expect(sandbox.commands.run).toHaveBeenCalledTimes(2)
  })

  it("uses config.template/port/workspace overrides from the spec", async () => {
    const sandbox = fakeSandbox()
    sandboxCreateMock.mockResolvedValue(sandbox)
    fetchMock.mockImplementation(okFetch)

    const { e2bSandboxProvider } = await import("../provider.js")
    const customSpec: SandboxSpec = {
      provider: "e2b",
      config: { template: "custom-template", port: 9999, workspace: "/workspace" },
    }
    const booted = await e2bSandboxProvider.boot(customSpec, { env: {} })

    expect(sandboxCreateMock).toHaveBeenCalledWith("custom-template", expect.anything())
    expect(sandbox.getHost).toHaveBeenCalledWith(9999)
    expect(booted.mcpUrl).toBe("https://sbx-abc-9999.e2b.dev/mcp")
  })

  it("kills the sandbox and throws when the daemon never becomes healthy", async () => {
    const sandbox = fakeSandbox()
    sandboxCreateMock.mockResolvedValue(sandbox)
    fetchMock.mockRejectedValue(new Error("connect refused"))

    const { e2bSandboxProvider } = await import("../provider.js")
    const flakySpec: SandboxSpec = {
      provider: "e2b",
      config: { healthProbeTimeoutMs: 5, daemonReadyTimeoutMs: 5, pollIntervalMs: 5 },
    }
    await expect(e2bSandboxProvider.boot(flakySpec, { env: {} })).rejects.toThrow(/did not become healthy/)
    expect(sandbox.kill).toHaveBeenCalledTimes(1)
  })

  it("fails FAST with the box daemon's captured output when the serve process exits during boot", async () => {
    // A box whose daemon crashes on boot (e.g. it can't load a baked adapter)
    // must surface that crash to the caller and reclaim the VM — never hang
    // the HTTP/MCP call waiting out the full readiness window, never leak.
    const serveHandle = {
      // wait() rejects on a non-zero exit, just like a real CommandHandle for
      // a crashed process.
      wait: vi.fn(async () => {
        throw new Error("command exited with code 1")
      }),
      exitCode: 1,
      stdout: "",
      stderr: "agentproto: FATAL cannot find module '@agentproto/adapter-mastra-agent'",
    }
    const sandbox = fakeSandbox({
      commands: {
        run: vi.fn(async (cmd: string) =>
          cmd.includes("agentproto serve") ? serveHandle : {},
        ),
      },
    })
    sandboxCreateMock.mockResolvedValue(sandbox)
    // health never comes up; the fast path is the process-exit signal, not the
    // (long) readiness deadline.
    fetchMock.mockRejectedValue(new Error("connect refused"))

    const { e2bSandboxProvider } = await import("../provider.js")
    const bootSpec: SandboxSpec = {
      provider: "e2b",
      // A LONG readiness window on purpose: a correct fail-fast must not wait
      // for it — the exit race short-circuits well before 5 minutes.
      config: {
        healthProbeTimeoutMs: 0,
        template: "custom-template",
        daemonReadyTimeoutMs: 300_000,
        pollIntervalMs: 1,
        updateCliOnBoot: false,
      },
    }
    const err = await e2bSandboxProvider.boot(bootSpec, { env: {} }).then(
      () => null,
      (e: unknown) => (e instanceof Error ? e : new Error(String(e))),
    )
    expect(err).not.toBeNull()
    expect(err!.message).toMatch(/did not become healthy/)
    // the box's own daemon output is surfaced in the error (diagnosable) …
    expect(err!.message).toContain("cannot find module '@agentproto/adapter-mastra-agent'")
    // … and the early-exit is called out
    expect(err!.message).toMatch(/box daemon process exited during boot/)
    // … and the VM is reclaimed exactly once.
    expect(sandbox.kill).toHaveBeenCalledTimes(1)
  })

  it("never leaks the box when the boot npm install throws (kills, then rethrows)", async () => {
    // The live 2026-09-05 leak: a slow/failing `npm i -g` under registry load
    // threw AFTER Sandbox.create, and nothing reclaimed the running box.
    const sandbox = fakeSandbox({
      commands: {
        run: vi.fn(async (cmd: string) => {
          if (cmd.startsWith("sudo npm i -g")) throw new Error("npm ETIMEDOUT registry")
          return {}
        }),
      },
    })
    sandboxCreateMock.mockResolvedValue(sandbox)
    fetchMock.mockRejectedValueOnce(new Error("connect refused")) // initial probe: not up → triggers npm install

    const { e2bSandboxProvider } = await import("../provider.js")
    const bootSpec: SandboxSpec = {
      provider: "e2b",
      config: { healthProbeTimeoutMs: 0, template: "custom-template" },
    }
    await expect(e2bSandboxProvider.boot(bootSpec, { env: {} })).rejects.toThrow(/npm ETIMEDOUT/)
    // the VM is reclaimed, and the serve command was never reached
    expect(sandbox.kill).toHaveBeenCalledTimes(1)
    expect(sandbox.commands.run).not.toHaveBeenCalledWith(
      expect.stringContaining("agentproto serve"),
      expect.anything(),
    )
  })

  it("stop() kills the sandbox", async () => {
    const sandbox = fakeSandbox()
    sandboxCreateMock.mockResolvedValue(sandbox)
    fetchMock.mockImplementation(okFetch)

    const { e2bSandboxProvider } = await import("../provider.js")
    const booted = await e2bSandboxProvider.boot(spec, { env: {} })
    await booted.stop()
    expect(sandbox.kill).toHaveBeenCalledTimes(1)
  })

  it("expose(port) returns https://<getHost(port)> for any port", async () => {
    const sandbox = fakeSandbox()
    sandboxCreateMock.mockResolvedValue(sandbox)
    fetchMock.mockImplementation(okFetch)

    const { e2bSandboxProvider } = await import("../provider.js")
    const booted = await e2bSandboxProvider.boot(spec, { env: {} })
    const result = await booted.expose!(3210)
    expect(sandbox.getHost).toHaveBeenCalledWith(3210)
    expect(result.url).toBe("https://sbx-abc-3210.e2b.dev")
  })

  it("spec.extraPorts are resolved at boot into booted.ports", async () => {
    const sandbox = fakeSandbox()
    sandboxCreateMock.mockResolvedValue(sandbox)
    fetchMock.mockImplementation(okFetch)

    const { e2bSandboxProvider } = await import("../provider.js")
    const bootSpec: SandboxSpec = {
      provider: "e2b",
      config: {},
      extraPorts: [3210, 8080],
    }
    const booted = await e2bSandboxProvider.boot(bootSpec, { env: {} })
    expect(booted.ports).toEqual({
      3210: "https://sbx-abc-3210.e2b.dev",
      8080: "https://sbx-abc-8080.e2b.dev",
    })
    expect(sandbox.getHost).toHaveBeenCalledWith(3210)
    expect(sandbox.getHost).toHaveBeenCalledWith(8080)
  })

  it("booted.ports is absent when extraPorts is not declared", async () => {
    const sandbox = fakeSandbox()
    sandboxCreateMock.mockResolvedValue(sandbox)
    fetchMock.mockImplementation(okFetch)

    const { e2bSandboxProvider } = await import("../provider.js")
    const booted = await e2bSandboxProvider.boot(spec, { env: {} })
    expect(booted.ports).toBeUndefined()
  })
})

describe("protectFromExpiry", () => {
  it.each(["pause", "kill"])("removes existing paused expiry and checks %s on timeout", async onTimeout => {
    sandboxSetPausedRetentionMock.mockReset().mockResolvedValue(undefined)
    sandboxSetTimeoutMock.mockReset().mockResolvedValue(undefined)
    sandboxGetInfoMock.mockReset().mockResolvedValue({ lifecycle: { onTimeout } })
    const { e2bSandboxProvider } = await import("../provider.js")
    const warning = await e2bSandboxProvider.protectFromExpiry!("sbx_existing")
    expect(sandboxSetPausedRetentionMock).toHaveBeenCalledWith("sbx_existing", null, expect.any(Object))
    expect(sandboxSetTimeoutMock).not.toHaveBeenCalled()
    if (onTimeout === "pause") expect(warning).toBeUndefined()
    else expect(warning).toContain("can still delete this box")
  })

  it("restores a running box's original endAt after setPausedRetention resets it", async () => {
    const endAt = new Date(Date.now() + 2 * 60 * 60_000).toISOString()
    sandboxSetPausedRetentionMock.mockReset().mockResolvedValue(undefined)
    sandboxSetTimeoutMock.mockReset().mockResolvedValue(undefined)
    sandboxGetInfoMock.mockReset()
      .mockResolvedValueOnce({ state: "running", endAt, lifecycle: { onTimeout: "pause" } })
      .mockResolvedValue({ state: "running", endAt, lifecycle: { onTimeout: "pause" } })
    const { e2bSandboxProvider } = await import("../provider.js")
    expect(await e2bSandboxProvider.protectFromExpiry!("sbx_running")).toBeUndefined()
    expect(sandboxSetPausedRetentionMock).toHaveBeenCalledWith("sbx_running", null, expect.any(Object))
    expect(sandboxSetTimeoutMock).toHaveBeenCalledWith(
      "sbx_running",
      expect.any(Number),
      expect.any(Object),
    )
    const [id, ms] = sandboxSetTimeoutMock.mock.calls[0]!
    expect(id).toBe("sbx_running")
    expect(ms).toBeGreaterThan(60 * 60_000)
    expect(ms).toBeLessThanOrEqual(2 * 60 * 60_000)
  })
})

describe("booted.exec", () => {
  let fetchMock: ReturnType<typeof vi.fn>

  beforeEach(() => {
    sandboxCreateMock.mockReset()
    fetchMock = vi.fn()
    vi.stubGlobal("fetch", fetchMock)
    fetchMock.mockImplementation(okFetch) // daemon already healthy on boot
  })
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  const spec: SandboxSpec = { provider: "e2b", config: {} }

  async function bootedOf(commandsRun: ReturnType<typeof vi.fn>) {
    const sandbox = fakeSandbox({
      commands: { run: commandsRun },
    })
    sandboxCreateMock.mockResolvedValue(sandbox)
    const { e2bSandboxProvider } = await import("../provider.js")
    const booted = await e2bSandboxProvider.boot(spec, { env: {} })
    expect(booted.exec).toBeDefined()
    return { sandbox, booted }
  }

  it("resolves the SDK's CommandResult verbatim (exit 0)", async () => {
    const commandsRun = vi.fn(async () => ({
      exitCode: 0,
      stdout: "all green\n",
      stderr: "",
    }))
    const { booted } = await bootedOf(commandsRun)

    const result = await booted.exec!({ command: "pnpm test" })

    expect(commandsRun).toHaveBeenCalledWith("pnpm test", { timeoutMs: 0 })
    expect(result).toEqual({
      exitCode: 0,
      stdout: "all green\n",
      stderr: "",
      durationMs: expect.any(Number),
    })
  })

  it("turns the SDK's CommandExitError (non-zero exit) into a RESULT, not a rejection", async () => {
    const commandsRun = vi.fn(async () => {
      throw new commandExitErrorMock({
        exitCode: 3,
        stdout: "some output",
        stderr: "failing tests",
      })
    })
    const { booted } = await bootedOf(commandsRun)

    const result = await booted.exec!({ command: "pnpm test" })

    expect(result.exitCode).toBe(3)
    expect(result.stdout).toBe("some output")
    expect(result.stderr).toBe("failing tests")
    expect(result.durationMs).toBeGreaterThanOrEqual(0)
  })

  it("forwards cwd, envs and timeoutMs to commands.run", async () => {
    const commandsRun = vi.fn(async () => ({ exitCode: 0, stdout: "", stderr: "" }))
    const { booted } = await bootedOf(commandsRun)

    await booted.exec!({
      command: "ls -la",
      cwd: "/home/user/app",
      env: { FOO: "bar" },
      timeoutMs: 5000,
    })

    expect(commandsRun).toHaveBeenCalledWith("ls -la", {
      cwd: "/home/user/app",
      envs: { FOO: "bar" },
      timeoutMs: 5000,
    })
  })

  it("disables e2b's 60s default command timeout when the caller sets none", async () => {
    const commandsRun = vi.fn(async () => ({ exitCode: 0, stdout: "", stderr: "" }))
    const { booted } = await bootedOf(commandsRun)

    await booted.exec!({ command: "date" })

    expect(commandsRun).toHaveBeenCalledWith("date", { timeoutMs: 0 })
  })

  it("cuts the SDK's echo of a huge command out of a start-process error", async () => {
    const command = "echo " + "z".repeat(9000)
    const commandsRun = vi.fn(async () => {
      throw new Error(`[invalid_argument] error starting process '/bin/bash -l -c ${command}'`)
    })
    const { booted } = await bootedOf(commandsRun)

    const err = (await booted.exec!({ command }).catch((e: unknown) => e)) as Error
    expect(err).toBeInstanceOf(Error)
    expect(err.message).toContain("[invalid_argument] error starting process")
    expect(err.message).toContain("…(9005 chars)")
    expect(err.message.length).toBeLessThan(500)
  })

  it("propagates non-exit errors (command timeout etc.) as rejections", async () => {
    const commandsRun = vi.fn(async () => {
      throw new Error("timeout: exceeded command timeoutMs")
    })
    const { booted } = await bootedOf(commandsRun)

    await expect(booted.exec!({ command: "sleep 999", timeoutMs: 1_000 })).rejects.toThrow(
      /timeout/,
    )
  })
})

describe("booted.readFile", () => {
  beforeEach(() => {
    sandboxCreateMock.mockReset()
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true }))
  })
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  const spec: SandboxSpec = { provider: "e2b", config: {} }

  it("reads the file from the box as raw bytes", async () => {
    const bytes = new Uint8Array([0, 1, 2, 255])
    const read = vi.fn(async () => bytes)
    sandboxCreateMock.mockResolvedValue(fakeSandbox({ files: { read } }))

    const { e2bSandboxProvider } = await import("../provider.js")
    const booted = await e2bSandboxProvider.boot(spec, { env: {} })

    expect(await booted.readFile!("/tmp/agentproto-delivery.bundle")).toBe(bytes)
    expect(read).toHaveBeenCalledWith("/tmp/agentproto-delivery.bundle", {
      format: "bytes",
      requestTimeoutMs: 5 * 60_000,
    })
  })
})

describe("booted.writeFile", () => {
  beforeEach(() => {
    sandboxCreateMock.mockReset()
    vi.stubGlobal("fetch", vi.fn().mockImplementation(okFetch))
  })
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it("writes the bytes into the box through files.write", async () => {
    const write = vi.fn(async () => ({}))
    sandboxCreateMock.mockResolvedValue(
      fakeSandbox({
        files: { write, read: vi.fn(async () => "test-daemon-token") },
      }),
    )

    const { e2bSandboxProvider } = await import("../provider.js")
    const booted = await e2bSandboxProvider.boot({ provider: "e2b", config: {} }, { env: {} })
    await booted.writeFile!("/home/user/run.sh", new Uint8Array([104, 105]))

    expect(write).toHaveBeenCalledTimes(1)
    const [path, data] = write.mock.calls[0] as unknown as [string, ArrayBuffer]
    expect(path).toBe("/home/user/run.sh")
    expect(Array.from(new Uint8Array(data))).toEqual([104, 105])
  })
})

describe("buildSandboxMetadata", () => {
  it("falls back to AGENTPROTO_SESSION_ID for the owner", async () => {
    const { buildSandboxMetadata } = await import("../provider.js")
    expect(buildSandboxMetadata({}, { AGENTPROTO_SESSION_ID: "sess_env" })).toEqual({ owner: "sess_env" })
    expect(buildSandboxMetadata({ sessionHolder: "sess_cfg" }, { AGENTPROTO_SESSION_ID: "sess_env" })).toEqual({
      owner: "sess_cfg",
    })
  })

  it("keeps values to one trimmed line of at most 128 characters", async () => {
    const { buildSandboxMetadata } = await import("../provider.js")
    const metadata = buildSandboxMetadata(
      { sessionLabel: `  fix\nthe\tbuild  `, workspaceSlug: "w".repeat(300), sessionHolder: "   " },
      {},
    )
    expect(metadata).toEqual({ label: "fix the build", tenantId: "w".repeat(128) })
  })
})
