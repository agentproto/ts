import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import {
  createSandboxAgentSessionHost,
  exposePort,
  SandboxPortExposureUnsupportedError,
  type BootedSandbox,
  type SandboxProvider,
  type SandboxSpec,
} from "../agent-session-host.js"

const { connectDaemonAgentSessionHostMock } = vi.hoisted(() => ({
  connectDaemonAgentSessionHostMock: vi.fn(),
}))

vi.mock("@agentproto/worktree", () => ({
  connectDaemonAgentSessionHost: connectDaemonAgentSessionHostMock,
}))

function fakeHost(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    spawn: vi.fn(async () => "sess_1"),
    sendPromptAndWait: vi.fn(async () => {}),
    resolveByLabel: vi.fn(() => undefined),
    close: vi.fn(async () => {}),
    ...overrides,
  }
}

function fakeProvider(overrides: Partial<SandboxProvider> = {}): SandboxProvider {
  return {
    boot: vi.fn(async () => ({
      mcpUrl: "https://sandbox-123.e2b.dev/mcp",
      sandboxId: "sbx_123",
      stop: vi.fn(async () => {}),
    })),
    ...overrides,
  }
}

const spec: SandboxSpec = { provider: "e2b", config: {} }

// A fake slug distinct from any real credential name (OPENROUTER_API_KEY /
// ANTHROPIC_API_KEY / MOONSHOT_API_KEY may genuinely be set in the ambient
// shell env this test runs under) so process.env fallback tests are isolated.
const FAKE_SLUG = "AGENTPROTO_SANDBOX_TEST_SECRET"

describe("createSandboxAgentSessionHost", () => {
  const originalValue = process.env[FAKE_SLUG]

  beforeEach(() => {
    connectDaemonAgentSessionHostMock.mockReset()
    connectDaemonAgentSessionHostMock.mockImplementation(async () => fakeHost())
  })
  afterEach(() => {
    if (originalValue === undefined) delete process.env[FAKE_SLUG]
    else process.env[FAKE_SLUG] = originalValue
  })

  it("resolves secrets from process.env into the provider's boot env", async () => {
    process.env[FAKE_SLUG] = "or-key-123"
    const provider = fakeProvider()
    await createSandboxAgentSessionHost({
      provider,
      spec,
      secrets: { slugs: [FAKE_SLUG] },
    })
    expect(provider.boot).toHaveBeenCalledWith(spec, { env: { [FAKE_SLUG]: "or-key-123" } })
  })

  it("resolves secrets via a custom resolver instead of process.env", async () => {
    const provider = fakeProvider()
    const resolver = vi.fn(async (name: string) => `resolved-${name}`)
    await createSandboxAgentSessionHost({
      provider,
      spec,
      secrets: { slugs: ["MOONSHOT_API_KEY"], resolver },
    })
    expect(resolver).toHaveBeenCalledWith("MOONSHOT_API_KEY")
    expect(provider.boot).toHaveBeenCalledWith(spec, {
      env: { MOONSHOT_API_KEY: "resolved-MOONSHOT_API_KEY" },
    })
  })

  it("throws when a secret slug can't be resolved (missing-secret case)", async () => {
    delete process.env[FAKE_SLUG]
    const provider = fakeProvider()
    await expect(
      createSandboxAgentSessionHost({
        provider,
        spec,
        secrets: { slugs: [FAKE_SLUG] },
      }),
    ).rejects.toThrow(new RegExp(`missing secret "${FAKE_SLUG}"`))
    expect(provider.boot).not.toHaveBeenCalled()
  })

  it("wires the daemon host to the booted sandbox's mcpUrl", async () => {
    process.env[FAKE_SLUG] = "or-key-123"
    const provider = fakeProvider({
      boot: vi.fn(async () => ({
        mcpUrl: "https://custom-host.e2b.dev/mcp",
        sandboxId: "sbx_456",
        stop: vi.fn(async () => {}),
      })),
    })
    await createSandboxAgentSessionHost({
      provider,
      spec,
      secrets: { slugs: [FAKE_SLUG] },
    })
    expect(connectDaemonAgentSessionHostMock).toHaveBeenCalledWith({
      url: "https://custom-host.e2b.dev/mcp",
    })
  })

  it("surfaces the gated daemon's auth headers on the host for raw HTTP reads", async () => {
    const provider = fakeProvider({
      boot: vi.fn(async () => ({
        mcpUrl: "https://18790-box.instabox.tech/mcp",
        sandboxId: "m_box",
        token: "box-token",
        stop: vi.fn(async () => {}),
      })),
    })
    const host = await createSandboxAgentSessionHost({ provider, spec, secrets: { slugs: [] } })
    expect(host.authHeaders).toEqual({ Authorization: "Bearer box-token" })
  })

  it("leaves authHeaders absent for an ungated daemon", async () => {
    const host = await createSandboxAgentSessionHost({ provider: fakeProvider(), spec, secrets: { slugs: [] } })
    expect(host.authHeaders).toBeUndefined()
  })

  it("stop() closes the daemon host AND stops the sandbox", async () => {
    process.env[FAKE_SLUG] = "or-key-123"
    const close = vi.fn(async () => {})
    connectDaemonAgentSessionHostMock.mockImplementation(async () => fakeHost({ close }))
    const stopBox = vi.fn(async () => {})
    const provider = fakeProvider({
      boot: vi.fn(async () => ({
        mcpUrl: "https://sandbox-123.e2b.dev/mcp",
        sandboxId: "sbx_123",
        stop: stopBox,
      })),
    })
    const host = await createSandboxAgentSessionHost({
      provider,
      spec,
      secrets: { slugs: [FAKE_SLUG] },
    })
    await host.stop()
    expect(close).toHaveBeenCalledTimes(1)
    expect(stopBox).toHaveBeenCalledTimes(1)
  })

  it("reaps the box when the daemon MCP connect fails after boot/connect succeeded — and surfaces the CONNECT error, not a teardown error", async () => {
    // Upstream finding 3 — the failure one step AFTER a successful
    // `provider.boot()`/`provider.connect()`: the box exists (resumed and
    // billed, for a reconnect) and the MCP transport connect on top of it
    // throws. The box must be reaped before the error propagates, and a
    // teardown that itself fails must never mask the original connect
    // error (the caller would otherwise see a bogus "daemon unreachable"
    // and lose the real signal).
    process.env[FAKE_SLUG] = "or-key-123"
    const stopBox = vi.fn(async () => {
      throw new Error("e2b kill API 503 — teardown failed")
    })
    const provider = fakeProvider({
      // Reuse path — this is the reconnect (`sandbox.reuse`) shape the
      // finding was written against; a fresh boot shares the same catch.
      boot: vi.fn(async () => {
        throw new Error("boot should not be called for a reuse request")
      }),
      connect: vi.fn(async (sandboxId: string) => ({
        mcpUrl: "https://sandbox-123.e2b.dev/mcp",
        sandboxId,
        stop: stopBox,
      })),
    })
    connectDaemonAgentSessionHostMock.mockImplementation(async () => {
      throw new Error("could not reach the agentproto daemon's MCP endpoint")
    })

    await expect(
      createSandboxAgentSessionHost({
        provider,
        spec,
        sandboxId: "sbx_reconnect",
        secrets: { slugs: [FAKE_SLUG] },
      }),
    ).rejects.toThrow("could not reach the agentproto daemon's MCP endpoint")
    expect(connectDaemonAgentSessionHostMock).toHaveBeenCalledTimes(1)
    // The resumed box must not outlive the failed connect.
    expect(stopBox).toHaveBeenCalledTimes(1)
  })

  it("delegates spawn/sendPromptAndWait/resolveByLabel to the connected daemon host", async () => {
    process.env[FAKE_SLUG] = "or-key-123"
    const inner = fakeHost()
    connectDaemonAgentSessionHostMock.mockImplementation(async () => inner)
    const provider = fakeProvider()
    const host = await createSandboxAgentSessionHost({
      provider,
      spec,
      secrets: { slugs: [FAKE_SLUG] },
    })
    await host.spawn("hermes", {})
    expect(inner.spawn).toHaveBeenCalledWith("hermes", {})
  })

  it("opts.sandboxId calls provider.connect instead of boot", async () => {
    process.env[FAKE_SLUG] = "or-key-123"
    const boot = vi.fn(async () => {
      throw new Error("boot should not be called for a reuse request")
    })
    const connect = vi.fn(async (sandboxId: string) => ({
      mcpUrl: "https://sandbox-123.e2b.dev/mcp",
      sandboxId,
      stop: vi.fn(async () => {}),
    }))
    const provider = fakeProvider({ boot, connect })
    const host = await createSandboxAgentSessionHost({
      provider,
      spec,
      sandboxId: "sbx_reuse",
      secrets: { slugs: [FAKE_SLUG] },
    })
    expect(connect).toHaveBeenCalledWith("sbx_reuse", spec, { env: { [FAKE_SLUG]: "or-key-123" } })
    expect(boot).not.toHaveBeenCalled()
    expect(host.sandboxId).toBe("sbx_reuse")
  })

  it("forwards reattach: true to provider.connect", async () => {
    const connect = vi.fn(async (sandboxId: string) => ({
      mcpUrl: "https://sandbox-123.e2b.dev/mcp",
      sandboxId,
      stop: vi.fn(async () => {}),
    }))
    const provider = fakeProvider({ connect })
    await createSandboxAgentSessionHost({
      provider,
      spec,
      sandboxId: "sbx_reuse",
      secrets: { slugs: [] },
      reattach: true,
    })
    expect(connect).toHaveBeenCalledWith(
      "sbx_reuse",
      spec,
      expect.objectContaining({ reattach: true }),
    )
  })

  it("throws a clear error when reuse is requested against a provider with no connect()", async () => {
    process.env[FAKE_SLUG] = "or-key-123"
    const provider = fakeProvider()
    await expect(
      createSandboxAgentSessionHost({
        provider,
        spec,
        sandboxId: "sbx_reuse",
        secrets: { slugs: [FAKE_SLUG] },
      }),
    ).rejects.toThrow(/no connect\(\)/)
  })

  it("pause() closes the daemon host AND pauses (not kills) the sandbox", async () => {
    process.env[FAKE_SLUG] = "or-key-123"
    const close = vi.fn(async () => {})
    connectDaemonAgentSessionHostMock.mockImplementation(async () => fakeHost({ close }))
    const stopBox = vi.fn(async () => {})
    const pauseBox = vi.fn(async () => {})
    const provider = fakeProvider({
      boot: vi.fn(async () => ({
        mcpUrl: "https://sandbox-123.e2b.dev/mcp",
        sandboxId: "sbx_123",
        stop: stopBox,
        pause: pauseBox,
      })),
    })
    const host = await createSandboxAgentSessionHost({
      provider,
      spec,
      secrets: { slugs: [FAKE_SLUG] },
    })
    expect(host.pause).toBeDefined()
    await host.pause!()
    expect(close).toHaveBeenCalledTimes(1)
    expect(pauseBox).toHaveBeenCalledTimes(1)
    expect(stopBox).not.toHaveBeenCalled()
  })

  it("a throwing daemon-host close() never skips the provider-side release (stop, pause, detach)", async () => {
    process.env[FAKE_SLUG] = "or-key-123"
    const close = vi.fn(async () => {
      throw new Error("mcp transport already gone")
    })
    connectDaemonAgentSessionHostMock.mockImplementation(async () => fakeHost({ close }))
    const stopBox = vi.fn(async () => {})
    const pauseBox = vi.fn(async () => {})
    const detachBox = vi.fn(async () => {})
    const provider = fakeProvider({
      boot: vi.fn(async () => ({
        mcpUrl: "https://sandbox-123.e2b.dev/mcp",
        sandboxId: "sbx_123",
        stop: stopBox,
        pause: pauseBox,
        detach: detachBox,
      })),
    })
    const host = await createSandboxAgentSessionHost({ provider, spec, secrets: { slugs: [FAKE_SLUG] } })
    await host.stop()
    await host.pause!()
    await host.detach!()
    expect(stopBox).toHaveBeenCalledTimes(1)
    expect(pauseBox).toHaveBeenCalledTimes(1)
    expect(detachBox).toHaveBeenCalledTimes(1)
  })

  it("a retained box whose provider exposes no pause() fails stop() loudly instead of no-oping", async () => {
    process.env[FAKE_SLUG] = "or-key-123"
    const stopBox = vi.fn(async () => {})
    const provider = fakeProvider({
      boot: vi.fn(async () => ({
        mcpUrl: "https://sandbox-123.e2b.dev/mcp",
        sandboxId: "sbx_123",
        stop: stopBox,
      })),
    })
    const host = await createSandboxAgentSessionHost({
      provider,
      spec: { provider: "e2b", config: { retain: true } },
      secrets: { slugs: [FAKE_SLUG] },
    })
    await expect(host.stop()).rejects.toThrow(/retained.*no pause\(\)/)
    expect(stopBox).not.toHaveBeenCalled()
  })

  it("a retained daemon-connect failure with no pause() falls back to stop and reports stopped", async () => {
    process.env[FAKE_SLUG] = "or-key-123"
    connectDaemonAgentSessionHostMock.mockImplementation(async () => {
      throw new Error("could not reach the daemon")
    })
    const stopBox = vi.fn(async () => {})
    const released = vi.fn()
    const provider = fakeProvider({
      boot: vi.fn(async () => ({
        mcpUrl: "https://sandbox-123.e2b.dev/mcp",
        sandboxId: "sbx_123",
        stop: stopBox,
      })),
    })
    await expect(
      createSandboxAgentSessionHost({
        provider,
        spec: { provider: "e2b", config: { retain: true } },
        onRetainedSandboxReleased: released,
        secrets: { slugs: [FAKE_SLUG] },
      }),
    ).rejects.toMatchObject({ name: "SandboxHostBootFailedError", cleanedUp: "stopped" })
    expect(stopBox).toHaveBeenCalledTimes(1)
    expect(released).toHaveBeenCalledWith("sbx_123")
  })

  it("omits pause() entirely when the booted sandbox doesn't support it", async () => {
    process.env[FAKE_SLUG] = "or-key-123"
    const provider = fakeProvider()
    const host = await createSandboxAgentSessionHost({
      provider,
      spec,
      secrets: { slugs: [FAKE_SLUG] },
    })
    expect(host.pause).toBeUndefined()
  })

  it("stop({ force: true }) bypasses the retained pause guard and calls the provider stop", async () => {
    process.env[FAKE_SLUG] = "or-key-123"
    const stopBox = vi.fn(async () => {})
    const provider = fakeProvider({
      boot: vi.fn(async () => ({
        mcpUrl: "https://sandbox-123.e2b.dev/mcp",
        sandboxId: "sbx_123",
        stop: stopBox,
      })),
    })
    const host = await createSandboxAgentSessionHost({
      provider,
      spec: { provider: "e2b", config: { retain: true } },
      secrets: { slugs: [FAKE_SLUG] },
    })
    await host.stop({ force: true })
    expect(stopBox).toHaveBeenCalledTimes(1)
  })

  it("a retained connect-failure cleanup whose fallback stop fails reports cleanedUp failed and keeps the marker", async () => {
    process.env[FAKE_SLUG] = "or-key-123"
    connectDaemonAgentSessionHostMock.mockImplementation(async () => {
      throw new Error("could not reach the daemon")
    })
    const stopBox = vi.fn(async () => { throw new Error("provider stop refused") })
    const released = vi.fn()
    const provider = fakeProvider({
      boot: vi.fn(async () => ({
        mcpUrl: "https://sandbox-123.e2b.dev/mcp",
        sandboxId: "sbx_123",
        stop: stopBox,
      })),
    })
    await expect(
      createSandboxAgentSessionHost({
        provider,
        spec: { provider: "e2b", config: { retain: true } },
        onRetainedSandboxReleased: released,
        secrets: { slugs: [FAKE_SLUG] },
      }),
    ).rejects.toMatchObject({ name: "SandboxHostBootFailedError", cleanedUp: "failed" })
    expect(stopBox).toHaveBeenCalledTimes(1)
    expect(released).not.toHaveBeenCalled()
  })

  it("forwards expose() and ports from the booted sandbox when present", async () => {
    process.env[FAKE_SLUG] = "or-key-123"
    const exposeFn = vi.fn(async (port: number) => ({ url: `https://sbx-abc-${port}.e2b.dev` }))
    const provider = fakeProvider({
      boot: vi.fn(async () => ({
        mcpUrl: "https://sandbox-123.e2b.dev/mcp",
        sandboxId: "sbx_123",
        stop: vi.fn(async () => {}),
        expose: exposeFn,
        ports: { 3210: "https://sbx-abc-3210.e2b.dev" },
      })),
    })
    const host = await createSandboxAgentSessionHost({
      provider,
      spec,
      secrets: { slugs: [FAKE_SLUG] },
    })
    expect(host.expose).toBeDefined()
    const result = await host.expose!(3210)
    expect(result.url).toBe("https://sbx-abc-3210.e2b.dev")
    expect(host.ports).toEqual({ 3210: "https://sbx-abc-3210.e2b.dev" })
  })

  it("forwards egressIp from the booted sandbox when present, including an explicit null", async () => {
    const egressIp = { id: "slot-a", publicIp: "203.0.113.10" }
    const provider = fakeProvider({
      boot: vi.fn(async () => ({
        mcpUrl: "https://sandbox-123.e2b.dev/mcp",
        sandboxId: "sbx_123",
        stop: vi.fn(async () => {}),
        egressIp,
      })),
    })
    const host = await createSandboxAgentSessionHost({ provider, spec, secrets: { slugs: [] } })
    expect(host.egressIp).toEqual(egressIp)

    const nullProvider = fakeProvider({
      boot: vi.fn(async () => ({
        mcpUrl: "https://sandbox-123.e2b.dev/mcp",
        sandboxId: "sbx_456",
        stop: vi.fn(async () => {}),
        egressIp: null,
      })),
    })
    const nullHost = await createSandboxAgentSessionHost({ provider: nullProvider, spec, secrets: { slugs: [] } })
    expect(nullHost.egressIp).toBeNull()
  })

  it("forwards extendTimeout() to the booted sandbox when present", async () => {
    process.env[FAKE_SLUG] = "or-key-123"
    const extendTimeoutFn = vi.fn(async (_ms: number) => {})
    const provider = fakeProvider({
      boot: vi.fn(async () => ({
        mcpUrl: "https://sandbox-123.e2b.dev/mcp",
        sandboxId: "sbx_123",
        stop: vi.fn(async () => {}),
        extendTimeout: extendTimeoutFn,
      })),
    })
    const host = await createSandboxAgentSessionHost({
      provider,
      spec,
      secrets: { slugs: [FAKE_SLUG] },
    })
    expect(host.extendTimeout).toBeDefined()
    await host.extendTimeout!(45 * 60_000)
    expect(extendTimeoutFn).toHaveBeenCalledWith(45 * 60_000)
  })

  it("forwards the booted sandbox's lifetimeMs", async () => {
    process.env[FAKE_SLUG] = "or-key-123"
    const provider = fakeProvider({
      boot: vi.fn(async () => ({
        mcpUrl: "https://sandbox-123.e2b.dev/mcp",
        sandboxId: "sbx_123",
        stop: vi.fn(async () => {}),
        lifetimeMs: 20 * 60_000,
      })),
    })
    const host = await createSandboxAgentSessionHost({
      provider,
      spec,
      secrets: { slugs: [FAKE_SLUG] },
    })
    expect(host.lifetimeMs).toBe(20 * 60_000)
  })

  it("omits extendTimeout() when the booted sandbox doesn't support it", async () => {
    process.env[FAKE_SLUG] = "or-key-123"
    const provider = fakeProvider()
    const host = await createSandboxAgentSessionHost({
      provider,
      spec,
      secrets: { slugs: [FAKE_SLUG] },
    })
    expect(host.extendTimeout).toBeUndefined()
  })

  it("omits expose() and ports when the booted sandbox doesn't support them", async () => {
    process.env[FAKE_SLUG] = "or-key-123"
    const provider = fakeProvider()
    const host = await createSandboxAgentSessionHost({
      provider,
      spec,
      secrets: { slugs: [FAKE_SLUG] },
    })
    expect(host.expose).toBeUndefined()
    expect(host.ports).toBeUndefined()
  })

  it("a daemon-connect failure on a freshly booted box removes it even when the provider can pause", async () => {
    process.env[FAKE_SLUG] = "or-key-123"
    connectDaemonAgentSessionHostMock.mockImplementation(async () => {
      throw new Error("could not reach the daemon")
    })
    const pauseFn = vi.fn(async () => {})
    const stopFn = vi.fn(async () => {})
    const provider = fakeProvider({
      boot: vi.fn(async () => ({
        mcpUrl: "https://sandbox-123.e2b.dev/mcp",
        sandboxId: "sbx_123",
        stop: stopFn,
        pause: pauseFn,
      })),
    })
    await expect(
      createSandboxAgentSessionHost({ provider, spec, secrets: { slugs: [FAKE_SLUG] } }),
    ).rejects.toMatchObject({
      name: "SandboxHostBootFailedError",
      sandboxId: "sbx_123",
      cleanedUp: "stopped",
    })
    expect(stopFn).toHaveBeenCalledTimes(1)
    expect(pauseFn).not.toHaveBeenCalled()
  })

  it("a daemon-connect failure on a reconnected box pauses it when supported", async () => {
    process.env[FAKE_SLUG] = "or-key-123"
    connectDaemonAgentSessionHostMock.mockImplementation(async () => {
      throw new Error("could not reach the daemon")
    })
    const pauseFn = vi.fn(async () => {})
    const stopFn = vi.fn(async () => {})
    const provider = fakeProvider({
      connect: vi.fn(async () => ({
        mcpUrl: "https://sandbox-123.e2b.dev/mcp",
        sandboxId: "sbx_123",
        stop: stopFn,
        pause: pauseFn,
      })),
    })
    await expect(
      createSandboxAgentSessionHost({ provider, spec, sandboxId: "sbx_123", secrets: { slugs: [FAKE_SLUG] } }),
    ).rejects.toMatchObject({
      name: "SandboxHostBootFailedError",
      sandboxId: "sbx_123",
      cleanedUp: "paused",
    })
    expect(pauseFn).toHaveBeenCalledTimes(1)
    expect(stopFn).not.toHaveBeenCalled()
  })

  it("a daemon-connect failure on a non-pausable provider kills the box and reports cleanedUp stopped", async () => {
    process.env[FAKE_SLUG] = "or-key-123"
    connectDaemonAgentSessionHostMock.mockImplementation(async () => {
      throw new Error("could not reach the daemon")
    })
    const stopFn = vi.fn(async () => {})
    const provider = fakeProvider({
      boot: vi.fn(async () => ({
        mcpUrl: "https://sandbox-123.e2b.dev/mcp",
        sandboxId: "sbx_123",
        stop: stopFn,
      })),
    })
    await expect(
      createSandboxAgentSessionHost({ provider, spec, secrets: { slugs: [FAKE_SLUG] } }),
    ).rejects.toMatchObject({ name: "SandboxHostBootFailedError", cleanedUp: "stopped" })
    expect(stopFn).toHaveBeenCalledTimes(1)
  })
})

describe("exposePort", () => {
  it("delegates to booted.expose when present", async () => {
    const exposeFn = vi.fn(async (port: number) => ({ url: `https://sbx-abc-${port}.e2b.dev` }))
    const booted: BootedSandbox = {
      mcpUrl: "https://sbx-abc-18790.e2b.dev/mcp",
      sandboxId: "sbx_abc",
      expose: exposeFn,
      stop: vi.fn(async () => {}),
    }
    const result = await exposePort(booted, 3210)
    expect(result.url).toBe("https://sbx-abc-3210.e2b.dev")
    expect(exposeFn).toHaveBeenCalledWith(3210)
  })

  it("throws SandboxPortExposureUnsupportedError when expose is absent", async () => {
    const booted: BootedSandbox = {
      mcpUrl: "https://local-sandbox/mcp",
      sandboxId: "local-abc",
      stop: vi.fn(async () => {}),
    }
    await expect(exposePort(booted, 3210)).rejects.toBeInstanceOf(SandboxPortExposureUnsupportedError)
    await expect(exposePort(booted, 3210)).rejects.toThrow(/does not support port exposure/)
  })
})

describe("SandboxPortExposureUnsupportedError", () => {
  it("has the expected name and inherits from Error", () => {
    const err = new SandboxPortExposureUnsupportedError()
    expect(err).toBeInstanceOf(Error)
    expect(err).toBeInstanceOf(SandboxPortExposureUnsupportedError)
    expect(err.name).toBe("SandboxPortExposureUnsupportedError")
  })

  it("uses a default message when none is provided", () => {
    const err = new SandboxPortExposureUnsupportedError()
    expect(err.message).toMatch(/does not support port exposure/)
  })

  it("uses a custom message when provided", () => {
    const err = new SandboxPortExposureUnsupportedError("custom message")
    expect(err.message).toBe("custom message")
  })
})
