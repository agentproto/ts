/**
 * `agent_start.sandbox` — boot box + proxy session (Option A). Exercises the
 * REAL wire path: a fake `SandboxProvider` boots an in-process daemon
 * (`createGateway`, the same function a `local` sandbox's `agentproto serve`
 * child process runs) with its own fake CLI adapter, and `spawnAgentSession`
 * (the host side, under test) connects to it exactly like a real box —
 * `createSandboxAgentSessionHost` → `HarnessClient` → `agent_start`/
 * `agent_prompt`/`session_monitor`/`agent_output`/`agent_kill` over real
 * HTTP. No mocking of the sandbox-agent-session-proxy internals.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createServer } from "node:net"
import { createServer as createHttpServer } from "node:http"
import type { AddressInfo } from "node:net"
import type { SandboxProvider, SandboxSpec } from "@agentproto/sandbox"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"

import { createGateway, type GatewayHandle } from "../index.js"
import { spawnAgentSession, type SpawnAgentSessionDeps } from "../spawn/session-spawn.js"
import { createSessionsRegistry, type SessionsRegistry, type AgentSessionLike, type AgentStreamEvent } from "../sessions/sessions.js"
import type { AgentAdapterResolver } from "../http/http-server.js"
import type { SandboxProviderHandle } from "../sandbox/providers/types.js"
import type { OrchestratorScope } from "../orchestration/orchestrator-gateway.js"
import type { AdapterAuthDescriptor } from "../config/spawn-defaults.js"
import { restartAgentSession } from "../lifecycle/restart-core.js"
import { sessionEventsPath } from "../transcripts/transcript-writer.js"
import {
  clearParentRelayGrants,
  clearRelayTokens,
  deliverParentRelayMessage,
  PARENT_RELAY_PATH,
  PARENT_RELAY_TOKEN_HEADER,
  relayTokenForSession,
  resolveParentRelayGrant,
} from "../orchestration/parent-relay.js"
import type { MessageKind, MessageUrgency } from "../messaging/session-message.js"

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer()
    srv.once("error", reject)
    srv.listen(0, "127.0.0.1", () => {
      const port = (srv.address() as AddressInfo).port
      srv.close(() => resolve(port))
    })
  })
}

/** Pull the text out of whatever `runAgentTurn` wraps a string prompt into. */
function extractText(message: unknown): string {
  if (typeof message === "string") return message
  if (message && typeof message === "object" && "text" in message) {
    const text = (message as { text?: unknown }).text
    if (typeof text === "string") return text
  }
  return JSON.stringify(message)
}

/** Fake CLI adapter for the BOX's own `agent_start` — echoes the prompt back
 *  as a single text-delta, then a normal turn-end. Records every prompt it
 *  receives so tests can assert the round-trip actually reached it. */
const CLAUDE_SDK_GATEWAY_AUTH: AdapterAuthDescriptor = {
  provider: "anthropic",
  authSubscription: { setEnv: "ANTHROPIC_AUTH_TOKEN" },
  gatewayAuth: { setEnv: "ANTHROPIC_AUTH_TOKEN" },
}

function makeFakeCliResolver(
  receivedPrompts: string[],
  receivedStarts: Array<Record<string, unknown>>,
): AgentAdapterResolver {
  return async slug => {
    if (slug !== "fake-cli") return null
    return {
      commandPreview: "fake-cli (test double)",
      authDescriptor: CLAUDE_SDK_GATEWAY_AUTH,
      async startSession(args): Promise<AgentSessionLike> {
        receivedStarts.push(args as Record<string, unknown>)
        return {
          sessionId: "remote_sess_1",
          async *send(message: unknown): AsyncIterable<AgentStreamEvent> {
            const text = extractText(message)
            receivedPrompts.push(text)
            yield { kind: "text-delta", text: `echo: ${text}` }
            yield { kind: "turn-end", reason: "completed" }
          },
          async cancel() {},
          async close() {},
        }
      },
    }
  }
}

/** Boot a real in-process daemon (the "box") and wrap it as a `SandboxProvider`. */
async function bootFakeBox(
  receivedPrompts: string[],
  receivedStarts: Array<Record<string, unknown>>,
): Promise<{
  provider: SandboxProvider
  gateway: GatewayHandle
  workspace: string
  stopSpy: ReturnType<typeof vi.fn>
}> {
  const workspace = await mkdtemp(join(tmpdir(), "agentproto-sandbox-test-"))
  const port = await freePort()
  const gateway = await createGateway({
    workspace,
    specs: [],
    port,
    boot: false,
    // Never write this fake box's rows into the developer's real
    // ~/.agentproto/ — the host-side registry below is already `persist: false`.
    // `persistPath` is pinned as well as `persist: false` because the
    // structured-transcript dir is derived from it, and that write is not
    // gated on `persist`.
    persist: false,
    persistPath: join(workspace, "sessions.json"),
    resolveAgentAdapter: makeFakeCliResolver(receivedPrompts, receivedStarts),
  })
  const stopSpy = vi.fn(async () => {
    await gateway.stop()
  })
  const provider: SandboxProvider = {
    async boot() {
      return {
        mcpUrl: `${gateway.url}/mcp`,
        sandboxId: "sbx_fake_1",
        stop: stopSpy,
      }
    },
  }
  return { provider, gateway, workspace, stopSpy }
}

describe("agent_start sandbox — boot box + proxy session", () => {
  let receivedPrompts: string[]
  let receivedStarts: Array<Record<string, unknown>>
  let box: Awaited<ReturnType<typeof bootFakeBox>>
  let registry: SessionsRegistry
  let workspace: string
  let resolveSandboxProviderSpy: (slug: string) => Promise<SandboxProviderHandle | null>
  let deps: SpawnAgentSessionDeps

  beforeEach(async () => {
    receivedPrompts = []
    receivedStarts = []
    box = await bootFakeBox(receivedPrompts, receivedStarts)
    workspace = await mkdtemp(join(tmpdir(), "agentproto-sandbox-host-"))
    // `transcriptDir` as well as `persist: false`: transcripts default to a
    // sibling of the (real) sessions.json path and are written regardless of
    // `persist`.
    registry = createSessionsRegistry({
      persist: false,
      transcriptDir: join(workspace, "transcripts"),
    })

    resolveSandboxProviderSpy = vi.fn(async (slug: string): Promise<SandboxProviderHandle | null> => {
      if (slug !== "fake") return null
      return {
        provider: box.provider,
        slug: "fake",
        name: "Fake",
        version: "test",
        description: "test double booting an in-process daemon",
        requiresSetup: false,
        capabilities: { networkEgress: false, mounts: false, lifecyclePause: false, readOnly: false },
        async check() {
          return true
        },
      }
    })

    deps = {
      registry,
      // Never expected to be called for a sandboxed spawn — the sandbox
      // branch must short-circuit BEFORE local adapter resolution.
      resolveAgentAdapter: vi.fn(async () => null),
      resolveSandboxProvider: resolveSandboxProviderSpy,
      loadDefaultsConfig: async () => undefined,
      loadRoleRegistry: async () => ({}),
    }
  })

  afterEach(async () => {
    registry.shutdown()
    await box.gateway.stop()
    // maxRetries/retryDelay: the gateway's own fire-and-forget writes
    // (runtime.json, debounced sessions.json) can still be landing in
    // `box.workspace/.agentproto` right after `stop()` resolves — retry
    // past the transient ENOTEMPTY instead of flaking.
    await rm(workspace, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
    await rm(box.workspace, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
  })

  it("returns a local descriptor marked remote, with the box's sandboxId — no local resolveAgentAdapter call", async () => {
    const result = await spawnAgentSession(deps, {
      adapter: "fake-cli",
      cwd: workspace,
      sandbox: "fake",
    })

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.descriptor.remote).toBe(true)
    expect(result.descriptor.sandboxId).toBe("sbx_fake_1")
    expect(result.descriptor.pid).toBeNull()
    expect(deps.resolveAgentAdapter).not.toHaveBeenCalled()
  })

  it("registers a visible 'starting' row while the sandbox box is still booting", async () => {
    let release!: () => void
    const gate = new Promise<void>(resolve => {
      release = resolve
    })
    const original = await resolveSandboxProviderSpy("fake")
    const slowProvider: SandboxProvider = {
      async boot(spec, opts) {
        opts.log?.("the box is starting")
        opts.log?.("boot diagnostics:\nDIAGNOSTICS-BODY")
        opts.log?.("clone https://user:hunter2pw@example.test/repo failed")
        opts.log?.("rejected key sk-ant-FAKE0123456789")
        opts.log?.("config value opaque-config-value refused")
        await gate
        return box.provider.boot(spec, opts)
      },
    }
    vi.stubEnv("FAKE_PROVIDER_API_KEY", "opaque-config-value")
    const notices = vi.spyOn(registry, "recordNotice")
    deps.resolveSandboxProvider = vi.fn(async (slug: string) =>
      slug === "fake" && original ? { ...original, provider: slowProvider } : null,
    )

    const spawn = spawnAgentSession(deps, {
      adapter: "fake-cli",
      cwd: workspace,
      sandbox: "fake",
    })

    // The row must appear BEFORE the box exists: polling `session_list`
    // during a multi-minute boot is exactly the incident this guards.
    for (let i = 0; i < 200 && registry.list().length === 0; i++) {
      await new Promise(resolve => setTimeout(resolve, 5))
    }
    const starting = registry.list()
    expect(starting).toHaveLength(1)
    expect(starting[0]?.status).toBe("starting")
    // Provider boot lines land on that row, where the caller can read them.
    await vi.waitFor(() =>
      expect(notices).toHaveBeenCalledWith(starting[0]?.id, "[sandbox] the box is starting"),
    )
    expect(notices.mock.results[0]?.value).toBe(true)
    const shown = notices.mock.calls.map(call => String(call[1])).join("\n")
    expect(shown).toContain("clone https://example.test failed")
    expect(shown).not.toMatch(/DIAGNOSTICS-BODY|hunter2pw|sk-ant-FAKE|opaque-config-value/)
    vi.unstubAllEnvs()

    release()
    const result = await spawn
    expect(result.ok).toBe(true)
    expect(registry.list().map(row => row.status)).toEqual(["running"])
  })

  it("does not resurrect a starting session killed while the box is booting", async () => {
    let release!: () => void
    const gate = new Promise<void>(resolve => {
      release = resolve
    })
    const stopSpy = vi.fn(async () => {})
    const gatedProvider: SandboxProvider = {
      async boot() {
        await gate
        return {
          mcpUrl: `${box.gateway.url}/mcp`,
          sandboxId: "sbx_cancelled_1",
          stop: stopSpy,
        }
      },
    }
    const original = await resolveSandboxProviderSpy("fake")
    deps.resolveSandboxProvider = vi.fn(async (slug: string) =>
      slug === "fake" && original ? { ...original, provider: gatedProvider } : null,
    )

    const spawn = spawnAgentSession(deps, {
      adapter: "fake-cli",
      cwd: workspace,
      sandbox: "fake",
    })

    for (let i = 0; i < 200 && registry.list().length === 0; i++) {
      await new Promise(resolve => setTimeout(resolve, 5))
    }
    const starting = registry.list()
    expect(starting).toHaveLength(1)
    const id = starting[0]!.id
    expect(registry.kill(id)).toBe(true)

    // The create was still pending. Now let it finish: the boot must notice
    // the cancellation, tear the box down, and never register the session.
    release()
    const result = await spawn

    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.code).toBe("sandbox_boot_cancelled")
    // The operator's kill is the row's terminal state: it stays visible as
    // "killed" instead of vanishing from the registry.
    expect(registry.get(id)?.status).toBe("killed")
    expect(stopSpy).toHaveBeenCalled()
  })

  it("round-trips a prompt through the proxy: agent_prompt/agent_output reach the box and come back", async () => {
    const result = await spawnAgentSession(deps, {
      adapter: "fake-cli",
      cwd: workspace,
      sandbox: "fake",
      prompt: "hello from the host",
      wait: true,
    })

    expect(result.ok).toBe(true)
    if (!result.ok) return

    // The box's own fake adapter actually received the (role-composed) prompt.
    expect(receivedPrompts).toHaveLength(1)
    expect(receivedPrompts[0]).toContain("hello from the host")

    // The echoed reply flowed back through the proxy into the HOST's own
    // transcript/output — proving event-shape parity with the local path.
    expect(result.output?.some(line => line.includes("echo: "))).toBe(true)
  })

  it("forwards a routed API-key launch to the fresh sandbox daemon", async () => {
    const result = await spawnAgentSession(deps, {
      adapter: "fake-cli",
      cwd: workspace,
      sandbox: "fake",
      model: "kimi-k2.7-code",
      route: { gateway: "moonshot" },
      auth: { mode: "api-key", apiKey: "test-moonshot-key" },
    })

    expect(result.ok).toBe(true)
    expect(receivedStarts[0]).toMatchObject({
      auth: {
        mode: "api-key",
        credential: "test-moonshot-key",
        setEnv: "ANTHROPIC_AUTH_TOKEN",
      },
    })
  })

  it("forwards a CONFIG-default wallet to the fresh sandbox daemon — the host resolves the credential the box cannot", async () => {
    // The wallet lives in the HOST's `defaults.adapters.<slug>.auth`; a fresh
    // box has no config and no keychain, so the host must resolve the
    // credential and hand it over — otherwise the sandboxed child shows
    // "no wallet" and bills nothing.
    const hostResolver = vi.fn(async (slug: string) =>
      slug === "fake-cli"
        ? {
            commandPreview: "fake-cli (host)",
            authDescriptor: CLAUDE_SDK_GATEWAY_AUTH,
            async startSession(): Promise<AgentSessionLike> {
              throw new Error("a sandboxed spawn must never start the host adapter")
            },
          }
        : null,
    )
    const result = await spawnAgentSession(
      {
        ...deps,
        resolveAgentAdapter: hostResolver,
        loadDefaultsConfig: async () => ({
          adapters: { "fake-cli": { auth: { mode: "api-key", apiKey: "cfg-default-key" } } },
        }),
      },
      { adapter: "fake-cli", cwd: workspace, sandbox: "fake" },
    )

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(receivedStarts[0]).toMatchObject({
      auth: {
        mode: "api-key",
        credential: "cfg-default-key",
        setEnv: "ANTHROPIC_API_KEY",
      },
    })
    // The host descriptor echoes the wallet it forwarded — the UI's access
    // chip reads this instead of showing "no wallet".
    expect(result.descriptor.auth).toMatchObject({ mode: "api-key", provider: "anthropic" })
  })

  it("fails LOUD when a config-default wallet needs the host adapter and the adapter is not resolvable on the host", async () => {
    const result = await spawnAgentSession(
      {
        ...deps,
        loadDefaultsConfig: async () => ({
          adapters: { "fake-cli": { auth: { mode: "api-key", apiKey: "cfg-default-key" } } },
        }),
      },
      { adapter: "fake-cli", cwd: workspace, sandbox: "fake" },
    )
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.code).toBe("access_profile_ineligible")
    expect(result.message).toContain("configured default wallet")
    expect(registry.list()).toHaveLength(0)
  })

  it("an UNCONFIGURED sandbox spawn resolves no host wallet — the box stays credential-free, no host adapter call", async () => {
    const result = await spawnAgentSession(deps, {
      adapter: "fake-cli",
      cwd: workspace,
      sandbox: "fake",
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(deps.resolveAgentAdapter).not.toHaveBeenCalled()
    expect(result.descriptor.auth).toBeUndefined()
    expect(result.descriptor.accessProfile).toBeUndefined()
    const boxAuth = receivedStarts[0]?.auth as Record<string, unknown> | undefined
    expect(boxAuth?.credential).toBeUndefined()
  })

  it("agent_kill tears down the fake box, and the conversation stays readable after kill (amendment)", async () => {
    const result = await spawnAgentSession(deps, {
      adapter: "fake-cli",
      cwd: workspace,
      sandbox: "fake",
      prompt: "please respond",
      wait: true,
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const id = result.descriptor.id

    const killed = registry.kill(id)
    expect(killed).toBe(true)
    // `registry.kill` fires `agentSession.close()` without awaiting it
    // (same fire-and-forget shape as a local adapter's close) — the
    // proxy's close() does a real `agent_kill` + daemon-close round-trip
    // to the box before calling `stop()`, so poll instead of asserting
    // synchronously.
    await vi.waitFor(() => expect(box.stopSpy).toHaveBeenCalledTimes(1))

    const desc = registry.get(id)
    expect(desc?.status).toBe("killed")

    // Transcript survives the (now-stopped) box — read via the HOST's own
    // registry, no round-trip to the box required. The terminal row's live
    // ring has been dropped, so this is the registry's final-text fallback.
    // The composed prompt is multi-line (role context + the literal prompt),
    // so "please respond" (the tail) and the "echo: " prefix (only on the
    // FIRST resulting line) are asserted separately rather than as one
    // substring.
    const lines = registry.readOutputTail(id, 500)
    expect(lines.some(line => line.includes("please respond"))).toBe(true)
    expect(lines.some(line => line.includes("echo:"))).toBe(true)
  })

  it("rejects a sandboxed spawn past the caller scope's maxDepth BEFORE the sandbox provider is ever resolved", async () => {
    const callerScope: OrchestratorScope = {
      token: "tok",
      tools: new Set(["agent_start"]),
      ownerSessionId: "deep-parent",
      depth: 3,
      maxDepth: 3,
      maxChildren: 8,
      role: "supervisor",
    }
    const result = await spawnAgentSession(
      { ...deps, callerScope },
      { adapter: "fake-cli", cwd: workspace, sandbox: "fake" },
    )
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.code).toBe("orchestrator_max_depth_exceeded")
    expect(resolveSandboxProviderSpy).not.toHaveBeenCalled()
    expect(registry.list()).toHaveLength(0)
  })

  it("returns sandbox_provider_not_found for an unknown slug, without booting anything", async () => {
    const result = await spawnAgentSession(deps, {
      adapter: "fake-cli",
      cwd: workspace,
      sandbox: "does-not-exist",
    })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.code).toBe("sandbox_provider_not_found")
    // The failed spawn stays visible as an error row rather than being
    // silently forgotten.
    const rows = registry.list()
    expect(rows).toHaveLength(1)
    expect(rows[0]?.status).toBe("error")
    expect(rows[0]?.lastError).toContain("does-not-exist")
  })

  it("returns sandbox_provider_not_found when no resolver is wired at all", async () => {
    const result = await spawnAgentSession(
      { ...deps, resolveSandboxProvider: undefined },
      { adapter: "fake-cli", cwd: workspace, sandbox: "fake" },
    )
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.code).toBe("sandbox_provider_not_found")
  })

  it("returns sandbox_boot_failed when the provider's boot() throws", async () => {
    const failingProvider: SandboxProvider = {
      async boot() {
        throw new Error("box never came up")
      },
    }
    const failingResolver = vi.fn(async (slug: string): Promise<SandboxProviderHandle | null> => {
      if (slug !== "fake-fail") return null
      return {
        provider: failingProvider,
        slug: "fake-fail",
        name: "Fake (fails)",
        version: "test",
        description: "always fails to boot",
        requiresSetup: false,
        capabilities: { networkEgress: false, mounts: false, lifecyclePause: false, readOnly: false },
        async check() {
          return true
        },
      }
    })

    const result = await spawnAgentSession(
      { ...deps, resolveSandboxProvider: failingResolver },
      { adapter: "fake-cli", cwd: workspace, sandbox: "fake-fail" },
    )
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.code).toBe("sandbox_boot_failed")
    expect(result.message).toContain("box never came up")
  })

  it("keeps a failed sandbox boot visible as an error session instead of forgetting it", async () => {
    // A failed boot used to call registry.forget(): the row was retired and its
    // transcript marked `.forgotten`, so the session disappeared from every
    // listing -- cold history included -- exactly when someone needed to read
    // the failure. It must end as a readable "error" row instead.
    const failingProvider: SandboxProvider = {
      async boot() {
        throw new Error(
          "box never came up: https://user:hunter2pw@example.test\n\n--- boot diagnostics ---\nDIAGNOSTICS-BODY",
        )
      },
    }
    const failingResolver = vi.fn(async (slug: string): Promise<SandboxProviderHandle | null> => {
      if (slug !== "fake-fail") return null
      return {
        provider: failingProvider,
        slug: "fake-fail",
        name: "Fake (fails)",
        version: "test",
        description: "always fails to boot",
        requiresSetup: false,
        capabilities: { networkEgress: false, mounts: false, lifecyclePause: false, readOnly: false },
        async check() {
          return true
        },
      }
    })

    const result = await spawnAgentSession(
      { ...deps, resolveSandboxProvider: failingResolver },
      { adapter: "fake-cli", cwd: workspace, sandbox: "fake-fail" },
    )
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.code).toBe("sandbox_boot_failed")

    const rows = registry.list({ includeArchived: true })
    expect(rows).toHaveLength(1)
    expect(rows[0]?.status).toBe("error")
    expect(rows[0]?.lastError).toContain("box never came up")
    expect(rows[0]?.lastError).not.toMatch(/hunter2pw|DIAGNOSTICS-BODY/)
    // The durable transcript carries the failure too, so a later reader sees
    // WHY the session ended, not just that it did.
    const transcriptPath = sessionEventsPath(rows[0]!.id, join(workspace, "transcripts"))
    await vi.waitFor(
      async () => {
        const transcript = await readFile(transcriptPath, "utf8").catch(() => "")
        expect(transcript).toContain("[error]")
        expect(transcript).toContain("box never came up")
      },
      { timeout: 2000 },
    )
  })

  it("returns sandbox_proxy_failed when the box's own agent_start rejects the adapter", async () => {
    const result = await spawnAgentSession(deps, {
      // "unknown-adapter" isn't registered on the box's fake resolver, so
      // the box's own agent_start returns adapter_not_found.
      adapter: "unknown-adapter",
      cwd: workspace,
      sandbox: "fake",
    })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.code).toBe("sandbox_proxy_failed")
  })
})

// #3071 - an api-key sandbox spawn, then session_restart: the restart's own
// agent_start must reach the SAME box host, and the restarted session must run
// a turn there (not return a session whose box start never happened).
describe("agent_start sandbox - restart of an api-key spawn reaches the same box", () => {
  it("re-attaches the box, starts the adapter there with the spawn's key, and runs a turn", async () => {
    const receivedPrompts: string[] = []
    const receivedStarts: Array<Record<string, unknown>> = []
    const box = await bootFakeBox(receivedPrompts, receivedStarts)
    // A shared/anchor box outlives the session: its stop must not end the daemon.
    const bootBox = box.provider.boot.bind(box.provider)
    box.provider.boot = async (spec, ctx) => ({ ...(await bootBox(spec, ctx)), async stop() {} })
    const connectCalls: string[] = []
    box.provider.connect = async (sandboxId: string) => {
      connectCalls.push(sandboxId)
      return { mcpUrl: `${box.gateway.url}/mcp`, sandboxId, async stop() {} }
    }
    const workspace = await mkdtemp(join(tmpdir(), "agentproto-sandbox-host-"))
    const registry = createSessionsRegistry({ persist: false, transcriptDir: join(workspace, "transcripts") })
    const providerResolver = async (slug: string): Promise<SandboxProviderHandle | null> =>
      slug !== "fake"
        ? null
        : {
            provider: box.provider,
            slug: "fake",
            name: "Fake",
            version: "test",
            description: "test double",
            requiresSetup: false,
            capabilities: { networkEgress: false, mounts: false, lifecyclePause: false, readOnly: false },
            async check() {
              return true
            },
          }
    const deps: SpawnAgentSessionDeps = {
      registry,
      resolveAgentAdapter: makeFakeCliResolver([], []),
      resolveSandboxProvider: providerResolver,
      loadDefaultsConfig: async () => undefined,
      loadRoleRegistry: async () => ({}),
    }
    try {
      const spawned = await spawnAgentSession(deps, {
        adapter: "fake-cli",
        cwd: workspace,
        sandbox: "fake",
        // A labelled spawn is what the box daemon's implicit dedupe keys on: the
        // restart (same label, no prompt) used to be answered with the prior,
        // killed box row.
        label: "conf-fake-main-1",
        auth: { mode: "api-key", apiKey: "sk-test-restart-key-9999" },
      })
      expect(spawned.ok).toBe(true)
      if (!spawned.ok) return
      expect(receivedStarts).toHaveLength(1)
      registry.kill(spawned.descriptor.id)
      const prev = registry.get(spawned.descriptor.id)!

      const restarted = await restartAgentSession(registry, makeFakeCliResolver([], []), prev, {
        resolveSandboxProvider: providerResolver,
      })
      // The restart's agent_start reached the same box host, with the key.
      expect(connectCalls).toEqual(["sbx_fake_1"])
      expect(receivedStarts).toHaveLength(2)
      // A NEW box session, not the killed prior row handed back.
      expect(restarted.desc.sandboxRemoteSessionId).toBeDefined()
      expect(restarted.desc.sandboxRemoteSessionId).not.toBe(prev.sandboxRemoteSessionId)
      expect(JSON.stringify(receivedStarts[1]?.auth ?? null)).toContain("sk-test-restart-key-9999")
      expect(box.gateway.sessions.list().filter(r => r.status === "running")).not.toHaveLength(0)

      await registry.sendPrompt(restarted.desc.id, "after restart")
      await vi.waitFor(() => expect(receivedPrompts.some(p => p.includes("after restart"))).toBe(true), { timeout: 5000 })
    } finally {
      registry.shutdown()
      await box.gateway.stop()
      await rm(workspace, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
      await rm(box.workspace, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
    }
  })
})

describe("agent_start sandbox — parent relay (#3534)", () => {
  it("forwards a remote parent at spawn and relays the box's message_parent to the host parent", async () => {
    const savedUrl = process.env.AGENTPROTO_PARENT_RELAY_URL
    const receivedPrompts: string[] = []
    const receivedStarts: Array<Record<string, unknown>> = []
    const box = await bootFakeBox(receivedPrompts, receivedStarts)
    const workspace = await mkdtemp(join(tmpdir(), "agentproto-sandbox-relay-"))
    const registry = createSessionsRegistry({ persist: false, transcriptDir: join(workspace, "transcripts") })
    clearParentRelayGrants()
    clearRelayTokens()

    const parent = registry.spawnAgent({
      workspaceSlug: "default",
      cwd: workspace,
      agentSession: { sessionId: "parent_acp", async *send() {}, async cancel() {}, async close() {} },
      adapterSlug: "fake-cli",
    })
    const ledgerPath = join(workspace, "delivery-ledger.jsonl")

    // Minimal real HTTP relay endpoint on the host, exercising the actual
    // box → host POST and the host's token-authenticated delivery path.
    const relayServer = createHttpServer(async (req, res) => {
      const reply = (status: number, body: unknown): void => {
        res.writeHead(status, { "content-type": "application/json" })
        res.end(JSON.stringify(body))
      }
      try {
        if (req.method !== "POST" || req.url !== PARENT_RELAY_PATH) return reply(404, { error: "not_found" })
        let raw = ""
        for await (const chunk of req) raw += chunk
        const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {}
        const header = req.headers[PARENT_RELAY_TOKEN_HEADER]
        const token = Array.isArray(header) ? header[0] : header
        const result = await deliverParentRelayMessage({
          token,
          payload: {
            message: String(body.message ?? ""),
            kind: (body.kind ?? "report") as MessageKind,
            urgency: (body.urgency ?? "next-turn") as MessageUrgency,
          },
          registry,
          ledgerPath,
        })
        if (!result.ok) {
          reply(result.code === "relay_token_unknown" ? 401 : 400, { error: result.code, message: result.message })
          return
        }
        reply(200, {
          ok: true,
          messageId: result.messageId,
          delivery: result.delivery,
          urgencyApplied: result.urgencyApplied,
        })
      } catch (err) {
        reply(500, { error: "relay_failed", message: err instanceof Error ? err.message : String(err) })
      }
    })
    await new Promise<void>((resolve, reject) => {
      relayServer.once("error", reject)
      relayServer.listen(0, "127.0.0.1", () => resolve())
    })
    const relayUrl = `http://127.0.0.1:${(relayServer.address() as AddressInfo).port}`

    const providerResolver = async (slug: string): Promise<SandboxProviderHandle | null> =>
      slug !== "fake"
        ? null
        : {
            provider: box.provider,
            slug: "fake",
            name: "Fake",
            version: "test",
            description: "test double",
            requiresSetup: false,
            capabilities: { networkEgress: false, mounts: false, lifecyclePause: false, readOnly: false },
            async check() {
              return true
            },
          }
    const deps: SpawnAgentSessionDeps = {
      registry,
      resolveAgentAdapter: makeFakeCliResolver(receivedPrompts, receivedStarts),
      resolveSandboxProvider: providerResolver,
      loadDefaultsConfig: async () => undefined,
      loadRoleRegistry: async () => ({}),
    }
    let client: Client | undefined
    try {
      process.env.AGENTPROTO_PARENT_RELAY_URL = relayUrl
      const enqueue = vi.spyOn(registry, "enqueuePrompt").mockResolvedValue({ queued: false })
      const spawned = await spawnAgentSession(deps, {
        adapter: "fake-cli",
        cwd: workspace,
        sandbox: "fake",
        parentSessionId: parent.id,
      })
      expect(spawned.ok).toBe(true)
      if (!spawned.ok) return

      // The box daemon's row records the non-secret remote parent and keeps
      // the relay token in memory only; the host holds a matching grant bound
      // to the host-side proxy row.
      const boxRow = box.gateway.sessions.list().find(r => r.remoteParent?.sessionId === parent.id)
      expect(boxRow).toBeDefined()
      expect(boxRow!.remoteParent).toEqual({ sessionId: parent.id, url: relayUrl })
      const token = relayTokenForSession(boxRow!.id)
      expect(token).toEqual(expect.any(String))
      expect(resolveParentRelayGrant(token!)).toMatchObject({
        parentSessionId: parent.id,
        boxSessionId: spawned.descriptor.id,
      })

      // Call message_parent FROM INSIDE the box over its real MCP endpoint.
      client = new Client({ name: "parent-relay-test", version: "0" })
      await client.connect(
        new StreamableHTTPClientTransport(
          new URL(`${box.gateway.url}/mcp?callerSessionId=${encodeURIComponent(boxRow!.id)}`),
        ),
      )
      const result = (await client.callTool({
        name: "message_parent",
        arguments: { message: "report from the E2B-style box", kind: "report" },
      })) as { content: Array<{ text: string }>; isError?: boolean }
      expect(result.isError).toBeFalsy()
      expect(JSON.parse(result.content[0]!.text)).toMatchObject({
        ok: true,
        relayed: true,
        parentSessionId: parent.id,
      })

      // The host delivered it to the parent as an attested child report.
      expect(enqueue).toHaveBeenCalledTimes(1)
      const [recipient, text, opts] = enqueue.mock.calls[0] as unknown as [
        string,
        string,
        { envelope?: { from?: { sessionId?: string; relation?: string }; kind?: string }; source?: string },
      ]
      expect(recipient).toBe(parent.id)
      expect(text).toBe("report from the E2B-style box")
      expect(opts.envelope?.from?.sessionId).toBe(spawned.descriptor.id)
      expect(opts.envelope?.from?.relation).toBe("child")
      expect(opts.envelope?.kind).toBe("report")
      expect(opts.source).toBe(`child:${spawned.descriptor.id}`)
    } finally {
      if (client) await client.close().catch(() => undefined)
      await new Promise<void>(resolve => relayServer.close(() => resolve()))
      clearParentRelayGrants()
      clearRelayTokens()
      registry.shutdown()
      await box.gateway.stop()
      await rm(workspace, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
      await rm(box.workspace, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
      if (savedUrl === undefined) delete process.env.AGENTPROTO_PARENT_RELAY_URL
      else process.env.AGENTPROTO_PARENT_RELAY_URL = savedUrl
    }
  })
})
