/**
 * `turnRetry` DEFAULT for executor / sandbox spawns (graceful retry is on
 * out of the box). A spawn that gave no `turnRetry` (explicit, or via a
 * preset) gets the default policy in session-spawn.ts: rate-limit,
 * upstream-5xx, no-output-stall; 6 retries) while a supervisor spawn keeps
 * the old opt-in behaviour. An explicit opt-out (`turnRetry: null`, or an
 * empty `on`) still disables it. A FREE OpenCode current model also rotates
 * on 5xx by default, and its rotate list is free ids only.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createServer } from "node:net"
import type { AddressInfo } from "node:net"
import type { SandboxProvider } from "@agentproto/sandbox"

import { spawnAgentSession, type SpawnAgentSessionDeps } from "../spawn/session-spawn.js"
import { inModelList } from "@agentproto/model-catalog/lists"
import { DEFAULT_ROTATION_LIST_ID, SEED_MODEL_LISTS, saveModelList, seedModelListSource, ZERO_COST_LIST_ID } from "../model-list-store.js"
import { createGateway, type GatewayHandle } from "../index.js"
import { createSessionsRegistry, type AgentSessionLike, type SessionsRegistry, type AgentStreamEvent } from "../sessions/sessions.js"
import type { AgentAdapterResolver } from "../http/http-server.js"
import type { SandboxProviderHandle } from "../sandbox/providers/types.js"

// The shipped default rotation, read from the seed, never copied: its members
// change when a model is retired. ROTATION_MEMBER is one member of it (the
// last one: not necessarily a free model, only a rotation-list member).
const FREE_ROTATE_IDS: string[] = [
  ...(SEED_MODEL_LISTS.find(l => l.id === DEFAULT_ROTATION_LIST_ID)?.ids ?? []),
]
const ROTATION_MEMBER = FREE_ROTATE_IDS[FREE_ROTATE_IDS.length - 1]!
const [ROT_FIRST, ROT_SECOND] = FREE_ROTATE_IDS as [string, string]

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

function fakeAgent(): AgentSessionLike {
  return {
    sessionId: "fake_agent_1",
    async *send(): AsyncIterable<AgentStreamEvent> {
      yield { kind: "turn-end", reason: "completed" }
    },
    async cancel() {},
    async close() {},
  }
}

const fakeAdapterResolver: AgentAdapterResolver = async slug =>
  slug === "fake-cli"
    ? { commandPreview: "fake-cli (test double)", startSession: async () => fakeAgent() }
    : null

function makeDeps(registry: SessionsRegistry): SpawnAgentSessionDeps {
  return {
    registry,
    resolveAgentAdapter: fakeAdapterResolver,
    loadDefaultsConfig: async () => undefined,
    loadRoleRegistry: async () => ({}),
  }
}

let home: string
const dirs: string[] = []
const cleanups: Array<() => Promise<void>> = []
const savedHome: Record<string, string | undefined> = {}

beforeEach(async () => {
  // Both, not just HOME: the sandbox cases boot a real in-process daemon, and
  // every state path it opens derives from `agentprotoHome()`. With only HOME
  // set, a module that read the home before this hook still resolves the
  // developer's own `~/.agentproto`, which the test-home guard then refuses.
  for (const k of ["HOME", "USERPROFILE", "AGENTPROTO_HOME"]) savedHome[k] = process.env[k]
  home = await mkdtemp(join(tmpdir(), "agentproto-tr-default-home-"))
  dirs.push(home)
  process.env.HOME = home
  process.env.USERPROFILE = home
  process.env.AGENTPROTO_HOME = join(home, ".agentproto")
})

afterEach(async () => {
  for (const [k, v] of Object.entries(savedHome)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  for (const fn of cleanups.splice(0)) await fn().catch(() => {})
  await rm(home, { recursive: true, force: true })
})

function spawnLocal(deps: SpawnAgentSessionDeps, opts: Partial<Parameters<typeof spawnAgentSession>[1]> = {}) {
  return spawnAgentSession(deps, {
    adapter: "fake-cli",
    cwd: "/tmp",
    prompt: "do the thing",
    ...opts,
  })
}

async function descriptorOf(
  deps: SpawnAgentSessionDeps,
  opts: Partial<Parameters<typeof spawnAgentSession>[1]> = {},
) {
  const result = await spawnLocal(deps, opts)
  expect(result.ok).toBe(true)
  if (!result.ok) throw new Error("spawn failed")
  return result.descriptor
}

function turnRetryOf(desc: Awaited<ReturnType<typeof descriptorOf>>) {
  return desc.turnRetry
}

describe("agent_start turnRetry default for executor agents", () => {
  it("a default-role (supervisor) spawn gets NO policy, an executor role gets the default one", async () => {
    const registry = createSessionsRegistry({ persist: false })
    cleanups.push(() => Promise.resolve(registry.shutdown()))
    const deps = makeDeps(registry)

    // Omitted role at depth 0 resolves to supervisor (no default policy).
    const supervisor = await descriptorOf(deps)
    expect(turnRetryOf(supervisor)).toBeUndefined()

    const executor = await descriptorOf(deps, { role: "executor" })
    expect(turnRetryOf(executor)).toMatchObject({
      on: ["rate-limit", "upstream-5xx", "no-output-stall"],
      maxRetries: 6,
    })
  })

  it("an explicit policy stays untouched; a null or empty `on` disables the default", async () => {
    const registry = createSessionsRegistry({ persist: false })
    cleanups.push(() => Promise.resolve(registry.shutdown()))
    const deps = makeDeps(registry)

    const explicit = await descriptorOf(deps, {
      role: "executor",
      turnRetry: { on: ["rate-limit"], maxRetries: 1 },
    })
    expect(turnRetryOf(explicit)).toMatchObject({ on: ["rate-limit"], maxRetries: 1 })
    expect(turnRetryOf(explicit)?.rotate).toBeUndefined()

    const nulled = await descriptorOf(deps, { role: "executor", turnRetry: null })
    expect(turnRetryOf(nulled)?.on).toEqual([])

    const emptied = await descriptorOf(deps, { role: "executor", turnRetry: { on: [] } })
    expect(turnRetryOf(emptied)?.on).toEqual([])
  })

  it("a free model's default rotates on every class, to free ids minus the current one", async () => {
    const registry = createSessionsRegistry({ persist: false })
    cleanups.push(() => Promise.resolve(registry.shutdown()))
    const deps = makeDeps(registry)

    const free = await descriptorOf(deps, { role: "executor", model: ROTATION_MEMBER })
    const policy = turnRetryOf(free)
    expect(policy?.rotateOn).toEqual(["rate-limit", "upstream-5xx", "no-output-stall"])
    expect(policy?.rotate?.map(t => t.model)).toEqual(
      FREE_ROTATE_IDS.filter(m => m !== ROTATION_MEMBER),
    )
    for (const target of policy?.rotate ?? []) {
      expect(inModelList(target.model, ZERO_COST_LIST_ID, seedModelListSource())).toBe(true)
    }

    // A paid model never rotates by default.
    const paid = await descriptorOf(deps, { role: "executor", model: "claude-sonnet-4-5" })
    const paidPolicy = turnRetryOf(paid)
    expect(paidPolicy?.on).toMatchObject(["rate-limit", "upstream-5xx", "no-output-stall"])
    expect(paidPolicy?.rotate).toBeUndefined()
  })
  it("a preset carry-over turnRetry loses to an explicit null opt-out", async () => {
    const registry = createSessionsRegistry({ persist: false })
    cleanups.push(() => Promise.resolve(registry.shutdown()))
    const deps = makeDeps(registry)

    // The preloaded preset pins a turnRetry; the spawn itself opts out with
    // an explicit null, which must win.
    const optedOut = await descriptorOf(deps, {
      role: "executor",
      preset: { id: "retry-fast", label: "Retry fast", turnRetry: { on: ["rate-limit"], maxRetries: 3 } },
      turnRetry: null,
    })
    expect(turnRetryOf(optedOut)?.on).toEqual([])
    expect(turnRetryOf(optedOut)?.rotate).toBeUndefined()

    // Without the explicit null the preset's policy still lands.
    const presetted = await descriptorOf(deps, {
      role: "executor",
      preset: { id: "retry-fast", label: "Retry fast", turnRetry: { on: ["rate-limit"], maxRetries: 3 } },
    })
    expect(turnRetryOf(presetted)).toMatchObject({ on: ["rate-limit"], maxRetries: 3 })
  })
})

describe("agent_start turnRetry default for sandbox agents", () => {
  async function withSandboxDeps() {
    const workspace = await mkdtemp(join(tmpdir(), "agentproto-tr-default-sandbox-"))
    dirs.push(workspace)
    const port = await freePort()
    // The box is a real in-process daemon with the same fake adapter.
    const gateway: GatewayHandle = await createGateway({
      workspace,
      specs: [],
      port,
      boot: false,
      persist: false,
      persistPath: join(workspace, "sessions.json"),
      resolveAgentAdapter: fakeAdapterResolver,
    })
    cleanups.push(async () => {
      await gateway.stop()
    })
    const provider: SandboxProvider = {
      async boot() {
        return { mcpUrl: `${gateway.url}/mcp`, sandboxId: "sbx_tr_default_1", stop: async () => {} }
      },
    }
    const registry = createSessionsRegistry({ persist: false })
    const deps: SpawnAgentSessionDeps = {
      registry,
      resolveAgentAdapter: async () => null,
      resolveSandboxProvider: async slug => {
        if (slug !== "fake") return null
        return {
          provider,
          slug: "fake",
          name: "Fake",
          version: "test",
          description: "test double",
          requiresSetup: false,
          capabilities: { networkEgress: false, mounts: false, lifecyclePause: false, readOnly: false },
          check: async () => true,
          subaccount: undefined,
        }
      },
      loadDefaultsConfig: async () => undefined,
      loadRoleRegistry: async () => ({}),
    }
    cleanups.push(() => Promise.resolve(registry.shutdown()))
    return deps
  }

  it("even a supervisor role gets the default policy when the session runs in a box", async () => {
    const deps = await withSandboxDeps()
    const result = await spawnLocal(deps, { sandbox: "fake" })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.descriptor.remote).toBe(true)
    expect(turnRetryOf(result.descriptor)).toMatchObject({
      on: ["rate-limit", "upstream-5xx", "no-output-stall"],
      maxRetries: 6,
    })
  }, 20_000)

  it("an explicit opt-out beats the sandbox default", async () => {
    const deps = await withSandboxDeps()
    const result = await spawnLocal(deps, { sandbox: "fake", turnRetry: null })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(turnRetryOf(result.descriptor)?.on).toEqual([])
  }, 20_000)
})

describe("default rotation is a list, filtered by the session policy", () => {
  it("defaultTurnRetryForSpawn for a free opencode model is the default-rotation list minus the current model", async () => {
    const { defaultTurnRetryForSpawn, validateTurnRetryRotate } = await import("../lifecycle/turn-retry-policy.js")
    const input = defaultTurnRetryForSpawn(ROTATION_MEMBER)
    expect(input.rotate?.map(t => t.model)).toEqual(
      FREE_ROTATE_IDS.filter(m => m !== ROTATION_MEMBER),
    )
    expect(validateTurnRetryRotate(input.rotate, { allow: [ZERO_COST_LIST_ID] })).toBeUndefined()
    expect(validateTurnRetryRotate(input.rotate, undefined)).toBeUndefined()
  })

  it("a model outside default-rotation gets no default rotate list", async () => {
    const { defaultTurnRetryForSpawn } = await import("../lifecycle/turn-retry-policy.js")
    expect(defaultTurnRetryForSpawn("claude-sonnet-4-5").rotate).toBeUndefined()
    expect(defaultTurnRetryForSpawn("acme/unlisted-model").rotate).toBeUndefined()
    expect(defaultTurnRetryForSpawn(undefined).rotate).toBeUndefined()
  })

  it("resolveTurnRetryPolicy leaves the default's rotate list intact", async () => {
    const { defaultTurnRetryForSpawn, resolveTurnRetryPolicy } = await import("../lifecycle/turn-retry-policy.js")
    const policy = resolveTurnRetryPolicy(defaultTurnRetryForSpawn(ROTATION_MEMBER))
    expect(policy.rotate?.map(t => t.model)).toEqual(
      FREE_ROTATE_IDS.filter(m => m !== ROTATION_MEMBER),
    )
  })

  it("editing default-rotation changes the default rotate list", async () => {
    const { defaultTurnRetryForSpawn } = await import("../lifecycle/turn-retry-policy.js")
    await saveModelList({
      id: DEFAULT_ROTATION_LIST_ID,
      label: "Default rotation targets",
      ids: ["acme/unlisted-model", ROTATION_MEMBER, ROT_SECOND],
    })
    const input = defaultTurnRetryForSpawn(ROT_SECOND)
    expect(input.rotate?.map(t => t.model)).toEqual([
      "acme/unlisted-model",
      ROTATION_MEMBER,
    ])
  })

  it("the session policy filters the default rotate list", async () => {
    const { defaultTurnRetryForSpawn } = await import("../lifecycle/turn-retry-policy.js")
    await saveModelList({
      id: DEFAULT_ROTATION_LIST_ID,
      label: "Default rotation targets",
      ids: ["acme/codex-model", "acme/unlisted-model", ROTATION_MEMBER],
    })
    await saveModelList({ id: "no-codex", ids: ["acme/codex-model"] })
    expect(
      defaultTurnRetryForSpawn(ROTATION_MEMBER).rotate?.map(t => t.model),
    ).toEqual(["acme/codex-model", "acme/unlisted-model"])
    expect(
      defaultTurnRetryForSpawn(ROTATION_MEMBER, { block: ["no-codex"] }).rotate?.map(t => t.model),
    ).toEqual(["acme/unlisted-model"])
  })
})
