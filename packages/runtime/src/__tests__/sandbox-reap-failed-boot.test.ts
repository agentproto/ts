/**
 * Failed-boot sandbox reaping — a spawn that fails AFTER the provider
 * created/returned a box must pause-or-kill that box exactly once and
 * stamp the sandbox ledger with the outcome. Covers:
 *   - fresh boot whose daemon MCP connect fails → box killed, ledger "stopped"
 *   - reconnect (reuse) whose daemon MCP connect fails → box paused (when
 *     the provider supports it), ledger "paused"
 *   - the box's own `agent_start` failing → box killed, ledger "stopped"
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest"
import { mkdtemp, rm, readFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createServer, type AddressInfo } from "node:net"
import { SandboxBootCancelledError, type BootedSandbox, type SandboxProvider } from "@agentproto/sandbox"

import { spawnAgentSession, type SpawnAgentSessionDeps } from "../spawn/session-spawn.js"
import { createSessionsRegistry } from "../sessions/sessions.js"
import { readSandboxLedger, recordSandboxBoot, recordSandboxState } from "../sandbox/ledger.js"
import { isSandboxRetained, releaseSandboxAfterFailure, retainSandbox } from "../sandbox/retention.js"
import type { SandboxProviderHandle } from "../sandbox/providers/types.js"

const DEAD_MCP_URL = "http://127.0.0.1:9/mcp" // discard port — ECONNREFUSED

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

/** A provider whose boxes exist but whose daemon endpoint is unreachable —
 *  the exact "box created, MCP connect failed" accumulation shape. */
function makeDeadBoxProvider(opts: { pause?: boolean } = {}): {
  provider: SandboxProvider
  stops: string[]
  pauses: string[]
} {
  const stops: string[] = []
  const pauses: string[] = []
  const boot = (sandboxId: string): BootedSandbox => ({
    mcpUrl: DEAD_MCP_URL,
    sandboxId,
    stop: async () => {
      stops.push(sandboxId)
    },
    ...(opts.pause
      ? {
          pause: async () => {
            pauses.push(sandboxId)
          },
        }
      : {}),
  })
  const provider: SandboxProvider = {
    async boot(_spec, opts) {
      opts.onRetainedSandboxCreated?.("sbx_dead_fresh")
      return boot("sbx_dead_fresh")
    },
    async connect(sandboxId) {
      return boot(sandboxId)
    },
  }
  return { provider, stops, pauses }
}

function makeHandle(provider: SandboxProvider): SandboxProviderHandle {
  return {
    provider,
    slug: "fake",
    name: "Fake",
    version: "test",
    description: "test double with an unreachable box daemon",
    requiresSetup: false,
    capabilities: { networkEgress: false, mounts: false, lifecyclePause: false, readOnly: false },
    async check() {
      return true
    },
  }
}

describe("failed-boot sandbox reaping", () => {
  let workspace: string
  let ledgerPath: string
  let registry: ReturnType<typeof createSessionsRegistry>
  let deps: SpawnAgentSessionDeps

  beforeEach(async () => {
    workspace = await mkdtemp(join(tmpdir(), "agentproto-reap-test-"))
    ledgerPath = join(workspace, "sandboxes.json")
    process.env.AGENTPROTO_SANDBOX_LEDGER = ledgerPath
    registry = createSessionsRegistry({
      persist: false,
      transcriptDir: join(workspace, "transcripts"),
    })
    deps = {
      registry,
      resolveAgentAdapter: async () => null,
      loadDefaultsConfig: async () => undefined,
      loadRoleRegistry: async () => ({}),
    }
  })

  afterEach(async () => {
    registry.shutdown()
    delete process.env.AGENTPROTO_SANDBOX_LEDGER
    await rm(workspace, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
  })

  it("a fresh boot that fails after the box was created kills the box exactly once and marks the ledger stopped", async () => {
    const fake = makeDeadBoxProvider()
    const result = await spawnAgentSession(
      { ...deps, resolveSandboxProvider: async slug => (slug === "fake" ? makeHandle(fake.provider) : null) },
      { adapter: "anything", cwd: workspace, sandbox: "fake" },
    )

    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.code).toBe("sandbox_boot_failed")
    expect(fake.stops).toEqual(["sbx_dead_fresh"])
    expect(fake.pauses).toEqual([])

    const entries = readSandboxLedger(ledgerPath)
    const entry = entries.find(e => e.sandboxId === "sbx_dead_fresh")
    expect(entry?.state).toBe("stopped")
    expect(entry?.provider).toBe("fake")
  })

  it("a reconnect failure pauses the (already-existing) box once when the provider supports pause and marks the ledger paused", async () => {
    const fake = makeDeadBoxProvider({ pause: true })
    const result = await spawnAgentSession(
      { ...deps, resolveSandboxProvider: async slug => (slug === "fake" ? makeHandle(fake.provider) : null) },
      {
        adapter: "anything",
        cwd: workspace,
        sandbox: { provider: "fake", config: {}, reuse: "sbx_prior_box" },
      },
    )

    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.code).toBe("sandbox_reconnect_failed")
    expect(fake.pauses).toEqual(["sbx_prior_box"])
    expect(fake.stops).toEqual([])

    const entry = readSandboxLedger(ledgerPath).find(e => e.sandboxId === "sbx_prior_box")
    expect(entry?.state).toBe("paused")
  })

  it("keeps a retained box when connecting to its daemon fails after creation", async () => {
    const fake = makeDeadBoxProvider({ pause: true })
    fake.provider.protectFromExpiry = async () => undefined
    fake.provider.pause = async id => { fake.pauses.push(id) }
    const result = await spawnAgentSession(
      { ...deps, resolveSandboxProvider: async () => makeHandle(fake.provider) },
      { adapter: "anything", cwd: workspace, sandbox: { provider: "fake", config: { retain: true } } },
    )

    expect(result.ok).toBe(false)
    expect(fake.stops).toEqual([])
    expect(fake.pauses).toEqual(["sbx_dead_fresh"])
    expect(readSandboxLedger(ledgerPath)).toMatchObject([{ sandboxId: "sbx_dead_fresh", state: "paused" }])
  })

  it("rejects config.retain when the provider does not expose pause()", async () => {
    const fake = makeDeadBoxProvider({ pause: true })
    fake.provider.protectFromExpiry = async () => undefined
    const result = await spawnAgentSession(
      { ...deps, resolveSandboxProvider: async () => makeHandle(fake.provider) },
      { adapter: "anything", cwd: workspace, sandbox: { provider: "fake", config: { retain: true } } },
    )
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.code).toBe("sandbox_spec_invalid")
    expect(result.message).toMatch(/does not support config\.retain/)
    expect(fake.pauses).toEqual([])
    expect(fake.stops).toEqual([])
  })

  it("a generic retained boot failure still stamps the callback row paused and records its origin session", async () => {
    const fake = makeDeadBoxProvider({ pause: true })
    fake.provider.protectFromExpiry = async () => undefined
    fake.provider.pause = async id => { fake.pauses.push(id) }
    fake.provider.boot = async (_spec, opts) => {
      opts.onRetainedSandboxCreated?.("sbx_failed_retained")
      await fake.provider.pause!("sbx_failed_retained")
      throw new Error("daemon never became healthy")
    }
    const result = await spawnAgentSession(
      { ...deps, resolveSandboxProvider: async () => makeHandle(fake.provider) },
      { adapter: "anything", cwd: workspace, sandbox: { provider: "fake", config: { retain: true } } },
    )
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.code).toBe("sandbox_boot_failed")
    const entry = readSandboxLedger(ledgerPath).find(e => e.sandboxId === "sbx_failed_retained")
    expect(entry?.state).toBe("paused")
    expect(entry?.originSessionId).toBeTruthy()
  })

  it("a cancelled retained boot reports sandbox_boot_cancelled and stamps the ledger paused", async () => {
    const fake = makeDeadBoxProvider({ pause: true })
    fake.provider.protectFromExpiry = async () => undefined
    fake.provider.pause = async id => { fake.pauses.push(id) }
    fake.provider.boot = async (_spec, opts) => {
      opts.onRetainedSandboxCreated?.("sbx_cancelled_retained")
      throw new SandboxBootCancelledError("sandbox boot cancelled", "sbx_cancelled_retained")
    }
    const result = await spawnAgentSession(
      { ...deps, resolveSandboxProvider: async () => makeHandle(fake.provider) },
      { adapter: "anything", cwd: workspace, sandbox: { provider: "fake", config: { retain: true } } },
    )
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.code).toBe("sandbox_boot_cancelled")
    expect(readSandboxLedger(ledgerPath)).toMatchObject([
      { sandboxId: "sbx_cancelled_retained", state: "paused" },
    ])
    expect(fake.stops).toEqual([])
  })

  it("a retained daemon-connect failure with no pause() uses a raw stop, stamps stopped and releases the marker", async () => {
    const fake = makeDeadBoxProvider({ pause: false })
    fake.provider.protectFromExpiry = async () => undefined
    fake.provider.pause = async () => undefined
    const result = await spawnAgentSession(
      { ...deps, resolveSandboxProvider: async () => makeHandle(fake.provider) },
      { adapter: "anything", cwd: workspace, sandbox: { provider: "fake", config: { retain: true } } },
    )
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.code).toBe("sandbox_boot_failed")
    expect(fake.stops).toEqual(["sbx_dead_fresh"])
    expect(fake.pauses).toEqual([])
    expect(readSandboxLedger(ledgerPath)).toMatchObject([{ sandboxId: "sbx_dead_fresh", state: "stopped" }])
    expect(isSandboxRetained("sbx_dead_fresh")).toBe(false)
  })

  it("a failed pause on retained boot keeps the callback ledger row booted and its marker", async () => {
    const fake = makeDeadBoxProvider({ pause: true })
    fake.provider.protectFromExpiry = async () => undefined
    fake.provider.pause = async () => undefined
    fake.provider.boot = async (_spec, opts) => {
      opts.onRetainedSandboxCreated?.("sbx_pause_failed")
      const err = new Error("pause refused") as Error & { retainedPauseFailed?: boolean }
      err.retainedPauseFailed = true
      throw err
    }
    const result = await spawnAgentSession(
      { ...deps, resolveSandboxProvider: async () => makeHandle(fake.provider) },
      { adapter: "anything", cwd: workspace, sandbox: { provider: "fake", config: { retain: true } } },
    )
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.code).toBe("sandbox_boot_failed")
    expect(readSandboxLedger(ledgerPath).find(e => e.sandboxId === "sbx_pause_failed")?.state).toBe("booted")
    expect(isSandboxRetained("sbx_pause_failed")).toBe(true)
  })

  it("releaseSandboxAfterFailure without pause() calls stop({force:true}); a failed stop keeps the marker", async () => {
    recordSandboxBoot({ sandboxId: "sbx_force_ok", provider: "fake", state: "booted" })
    retainSandbox("sbx_force_ok")
    const stopOk = vi.fn(async () => {})
    await releaseSandboxAfterFailure({ sandboxId: "sbx_force_ok", stop: stopOk })
    expect(stopOk).toHaveBeenCalledWith({ force: true })
    expect(readSandboxLedger(ledgerPath).find(e => e.sandboxId === "sbx_force_ok")?.state).toBe("stopped")
    expect(isSandboxRetained("sbx_force_ok")).toBe(false)

    recordSandboxBoot({ sandboxId: "sbx_force_fail", provider: "fake", state: "booted" })
    retainSandbox("sbx_force_fail")
    const stopFail = vi.fn(async () => { throw new Error("stop refused") })
    await releaseSandboxAfterFailure({ sandboxId: "sbx_force_fail", stop: stopFail })
    expect(stopFail).toHaveBeenCalledWith({ force: true })
    expect(readSandboxLedger(ledgerPath).find(e => e.sandboxId === "sbx_force_fail")?.state).toBe("booted")
    expect(isSandboxRetained("sbx_force_fail")).toBe(true)
  })

  it("a non-retained cleanup failure records a booted origin-linked ledger row so GC can reap the box", async () => {
    const stops: string[] = []
    const provider: SandboxProvider = {
      async boot() {
        return {
          mcpUrl: DEAD_MCP_URL,
          sandboxId: "sbx_cleanup_failed",
          stop: async () => {
            stops.push("sbx_cleanup_failed")
            throw new Error("provider stop failed")
          },
        }
      },
    }
    const result = await spawnAgentSession(
      { ...deps, resolveSandboxProvider: async () => makeHandle(provider) },
      { adapter: "anything", cwd: workspace, sandbox: "fake" },
    )
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.code).toBe("sandbox_boot_failed")
    expect(stops).toEqual(["sbx_cleanup_failed"])
    const entry = readSandboxLedger(ledgerPath).find(e => e.sandboxId === "sbx_cleanup_failed")
    expect(entry).toMatchObject({ state: "booted", provider: "fake" })
    expect(entry?.originSessionId).toBeTruthy()
  })

  it("the box's own agent_start failing kills the box and marks the ledger stopped", { timeout: 30_000 }, async () => {
    // A healthy fake box daemon whose agent_start rejects the adapter.
    const stops: string[] = []
    const { createGateway } = await import("../index.js")
    const port = await freePort()
    const boxWorkspace = await mkdtemp(join(tmpdir(), "agentproto-reap-box-"))
    const gateway = await createGateway({
      workspace: boxWorkspace,
      specs: [],
      port,
      boot: false,
      persist: false,
      persistPath: join(boxWorkspace, "sessions.json"),
      resolveAgentAdapter: async () => null, // every agent_start fails
    })
    const provider: SandboxProvider = {
      async boot() {
        return {
          mcpUrl: `${gateway.url}/mcp`,
          sandboxId: "sbx_proxy_fail",
          stop: async () => {
            stops.push("sbx_proxy_fail")
          },
        }
      },
    }
    try {
      const result = await spawnAgentSession(
        { ...deps, resolveSandboxProvider: async slug => (slug === "fake" ? makeHandle(provider) : null) },
        { adapter: "no-such-adapter", cwd: workspace, sandbox: "fake" },
      )
      expect(result.ok).toBe(false)
      if (result.ok) return
      expect(result.code).toBe("sandbox_proxy_failed")
      expect(stops).toEqual(["sbx_proxy_fail"])
      const entry = readSandboxLedger(ledgerPath).find(e => e.sandboxId === "sbx_proxy_fail")
      expect(entry?.state).toBe("stopped")
    } finally {
      await gateway.stop()
      await rm(boxWorkspace, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
    }
  })

  it("the ledger file on disk carries the stamped state (JSON parseable)", async () => {
    const fake = makeDeadBoxProvider()
    await spawnAgentSession(
      { ...deps, resolveSandboxProvider: async slug => (slug === "fake" ? makeHandle(fake.provider) : null) },
      { adapter: "anything", cwd: workspace, sandbox: "fake" },
    )
    const raw = JSON.parse(await readFile(ledgerPath, "utf8")) as {
      sandboxes: Array<{ sandboxId: string; state: string }>
    }
    expect(raw.sandboxes.some(e => e.sandboxId === "sbx_dead_fresh" && e.state === "stopped")).toBe(
      true,
    )
  })

  /** A provider whose cancelled boot/connect leaves the teardown unconfirmed. */
  function cancelledProvider(sandboxId: string, extra: Partial<SandboxProvider>): SandboxProvider {
    const cancel = async (): Promise<never> => {
      throw new SandboxBootCancelledError("sandbox boot cancelled", sandboxId)
    }
    return { boot: cancel, connect: cancel, ...extra }
  }
  const spawnCancelled = (provider: SandboxProvider, reuse?: string) =>
    spawnAgentSession(
      { ...deps, resolveSandboxProvider: async () => makeHandle(provider) },
      { adapter: "anything", cwd: workspace, sandbox: { provider: "fake", config: {}, ...(reuse ? { reuse } : {}) } },
    )
  const row = (sandboxId: string) => readSandboxLedger(ledgerPath).find(e => e.sandboxId === sandboxId)

  it("a cancelled boot removes the box before recording it stopped", async () => {
    const removed: string[] = []
    await spawnCancelled(cancelledProvider("sbx_c1", { remove: async id => void removed.push(id) }))
    expect(removed).toEqual(["sbx_c1"])
    expect(row("sbx_c1")?.state).toBe("stopped")
  })

  it("a cancelled boot whose box cannot be removed stays on the books for gc", async () => {
    const remove = async (): Promise<void> => {
      throw new Error("service unavailable")
    }
    await spawnCancelled(cancelledProvider("sbx_c2", { remove }))
    expect(row("sbx_c2")?.state).toBe("booted")
    expect(row("sbx_c2")?.originSessionId).toBeTruthy()
  })

  it("a cancelled boot never asks another provider about an unresolved provider's box", async () => {
    const removed: string[] = []
    // The composite provider tags the concrete one, which does not resolve.
    const composite: SandboxProvider = {
      async boot() {
        throw Object.assign(new SandboxBootCancelledError("sandbox boot cancelled", "sbx_c5"), { provider: "other" })
      },
      remove: async id => {
        removed.push(id)
        throw new Error("sandbox not found")
      },
    }
    await spawnAgentSession(
      { ...deps, resolveSandboxProvider: async slug => (slug === "fake" ? makeHandle(composite) : null) },
      { adapter: "anything", cwd: workspace, sandbox: "fake" },
    )
    expect(removed).toEqual([])
    expect(row("sbx_c5")).toMatchObject({ provider: "other", state: "booted" })
  })

  it("a cancelled reconnect pauses the box it may have woken", async () => {
    recordSandboxBoot({ sandboxId: "sbx_c3", provider: "fake", state: "booted" })
    recordSandboxState("sbx_c3", "paused")
    expect(row("sbx_c3")?.state).toBe("paused")
    const paused: string[] = []
    const removed: string[] = []
    await spawnCancelled(
      cancelledProvider("sbx_c3", {
        pause: async id => void paused.push(id),
        remove: async id => void removed.push(id),
      }),
      "sbx_c3",
    )
    expect(paused).toEqual(["sbx_c3"])
    expect(removed).toEqual([])
    expect(row("sbx_c3")?.state).toBe("paused")
  })

  it("a stop that fails is not recorded as stopped", async () => {
    recordSandboxBoot({ sandboxId: "sbx_c4", provider: "fake", state: "booted" })
    await releaseSandboxAfterFailure({
      sandboxId: "sbx_c4",
      stop: async () => {
        throw new Error("service unavailable")
      },
    })
    expect(row("sbx_c4")?.state).toBe("booted")
  })
})
