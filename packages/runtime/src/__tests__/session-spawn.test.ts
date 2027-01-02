/**
 * Unit coverage for `spawnAgentSession` (session-spawn.ts) — the shared
 * spawn logic extracted from agent-tools.ts's `agent_start` handler.
 * Calls the function directly (no MCP transport) so these are cheap,
 * synchronous-ish checks of the orchestrator guardrails + the hermes
 * default-mcpServers safety net. The MCP-level behaviour is covered
 * separately (agent-start-mode.test.ts, orchestrator-guardrails.test.ts).
 */

import { beforeAll, describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, existsSync } from "node:fs"
import { execFileSync } from "node:child_process"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import type { AcpMcpServer } from "@agentproto/acp"
import { createMemoryGuard, installMemoryGuard, MEMORY_GUARD_DEFAULTS } from "../host/memory-guard.js"
import { spawnFailureStatus } from "../http/http-spawn-args.js"
import { buildSpawnSessionHttpArgs } from "../http/http-server.js"

// Control the providers.json api-key lookup deterministically (the resolver's
// api-key store source), so these tests never read the real ~/.agentproto file.
const storeKeys = vi.hoisted(() => ({ value: {} as Record<string, string | undefined> }))
vi.mock("../accounts/providers-store.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../accounts/providers-store.js")>()
  return { ...actual, getProviderKey: vi.fn(async (p: string) => storeKeys.value[p]) }
})

// Control `~/.agentproto/workspaces.json` deterministically — the worktree
// explicit-repo guard tests below need to simulate an active workspace that
// resolves to SOME path (possibly an unrelated repo) without ever touching
// the real file on the machine running the suite. `findWorkspace` /
// `findWorkspaceByPath` / `getActiveWorkspace` stay real (pure lookups over
// whatever `wsConfigState.value` holds).
const wsConfigState = vi.hoisted(() => ({
  value: { version: 1, workspaces: [] } as import("../config/workspaces-config.js").WorkspacesConfig,
}))
vi.mock("../config/workspaces-config.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../config/workspaces-config.js")>()
  return { ...actual, loadWorkspacesConfig: vi.fn(async () => wsConfigState.value) }
})

// Control the `claude-code-oauth` recipe resolver deterministically — the Mode-3
// self-refreshing source path — so these tests never touch the real Keychain.
const oauthState = vi.hoisted(() => ({
  impl: (async (_id: string) => "sk-ant-oat01-fresh-from-keychain") as (id: string) => Promise<string>,
  // File-based (external) login presence check — default: login present (void).
  // A test sets `verifyImpl` to throw a SubscriptionSourceError to exercise the
  // fail-loud "not logged in" path.
  verifyImpl: (async (_recipeId: string, _slug: string, _methodId?: string) => {}) as (
    recipeId: string,
    slug: string,
    methodId?: string,
  ) => Promise<void>,
}))
vi.mock("../accounts/claude-code-oauth-source.js", () => ({
  resolveClaudeCodeOauthToken: (id: string) => oauthState.impl(id),
  verifyLocalLoginPresent: (recipeId: string, slug: string, methodId?: string) =>
    oauthState.verifyImpl(recipeId, slug, methodId),
}))

// Control named auth-profile resolution (`access.profileRef`) deterministically
// — the profile-path branch's `getAuthProfile` + `KeychainStore` reads — so
// these tests never touch the real `~/.agentproto/auth-profiles.json` or
// keychain. `eligibleProfiles` stays real (pure, endpoint/method only).
const authProfileState = vi.hoisted(() => ({
  profiles: {} as Record<string, import("@agentproto/auth").AuthProfile>,
  keychain: {} as Record<string, string | undefined>,
}))
vi.mock("@agentproto/auth", async importOriginal => {
  const actual = await importOriginal<typeof import("@agentproto/auth")>()
  return {
    ...actual,
    getAuthProfile: vi.fn(async (id: string) => authProfileState.profiles[id]),
    KeychainStore: vi.fn().mockImplementation(() => ({
      read: vi.fn(async ({ path }: { path: string }) => {
        const value = authProfileState.keychain[path]
        return value !== undefined ? { value, kind: "oat" as const } : undefined
      }),
    })),
  }
})

// Control `@agentproto/inference-endpoint`'s configured-endpoints/connector reads
// deterministically — the `inference`-binding tests below must never touch
// the real `~/.agentproto/llm-endpoints.json` or make a real network probe,
// and `syncPiModels` must never touch the real `~/.pi/agent/models.json`.
const llmEndpointState = vi.hoisted(() => ({
  endpoints: [] as { id: string; kind: "openai"; baseUrl: string; connector?: string }[],
  models: {} as Record<string, { id: string; state: "loaded" | "not-loaded" | "unknown"; loadedCtx?: number }[]>,
  syncPiModelsCalls: 0,
}))
vi.mock("@agentproto/inference-endpoint", async importOriginal => {
  const actual = await importOriginal<typeof import("@agentproto/inference-endpoint")>()
  return {
    ...actual,
    getConfiguredEndpoints: () => llmEndpointState.endpoints,
    connectorById: (id: string) => ({
      id,
      label: id,
      defaultPort: null,
      quirks: {},
      probe: async () => true,
      listModels: async (baseUrl: string) => {
        const ep = llmEndpointState.endpoints.find(e => e.baseUrl === baseUrl)
        return ep ? (llmEndpointState.models[ep.id] ?? []) : []
      },
    }),
    syncPiModels: vi.fn(async () => {
      llmEndpointState.syncPiModelsCalls++
      return { modelsPath: "", ledgerPath: "", entries: [] }
    }),
  }
})

import {
  spawnAgentSession,
  resolveAccessProfileAuth,
  cleanAgentLines,
  gcSpawnClaims,
  shouldInjectDaemonSelfMount,
  delegationReachFor,
  type SpawnAgentSessionDeps,
  type SpawnAgentSessionResult,
  type SpawnClaim,
} from "../spawn/session-spawn.js"
import { catalogContextWindow } from "../context-window.js"
import { buildCatalogModels, type CatalogAdapterInput } from "../catalog-models.js"
import {
  AuthReauthRequiredError,
  registerSubaccountProvider,
  unregisterSubaccountProvider,
  type AuthProfile,
} from "@agentproto/auth"
import type { AdapterAuthDescriptor } from "../config/spawn-defaults.js"
import { SubscriptionSourceError } from "../config/spawn-defaults.js"
import { EXECUTOR_ROLE, SUPERVISOR_ROLE } from "../orchestration/role.js"
import { delegationReport, resetDelegationObservations } from "../permissions/delegation-gate.js"
import { profileReport, resetProfileObservations } from "../accounts/profile-gate.js"
import { resetStdioMountObservations, stdioMountReport } from "../permissions/stdio-mount-gate.js"
import {
  recordSpawnProof,
  resetSpawnProofObservations,
  spawnProofReport,
} from "../permissions/proof-gate.js"
import { clearSessionCredentials, mintSessionToken, noteSessionTokenHandOver } from "../sessions/credentials.js"
import { sessionTokenDeliverySafe } from "../config/identity-defaults.js"
import { getMcpCredentialDeps, setMcpCredentialDeps } from "../mcp/credential-deps.js"
import {
  createSessionsRegistry,
  SESSION_ID_ENV,
  WORKSPACE_SLUG_ENV,
  PARENT_SESSION_ID_ENV,
  APP_ID_ENV,
  APP_AGENT_META_KEY,
  APP_DATA_DIR_ENV,
  APP_DATA_DIR_META_KEY,
  type SessionsRegistry,
} from "../sessions/sessions.js"
import { cdContractLine } from "../agents-md.js"
import { SessionsRegistryAgentHost } from "../sessions/registry-agent-host.js"
import { createSessionEventBus } from "../sessions/event-bus.js"
import { runWithProof } from "../operator-proof/context.js"
import type { AgentAdapterResolver } from "../http/http-server.js"
import type { OrchestratorScope } from "../orchestration/orchestrator-gateway.js"
import { CALLER_SESSION_ID_HEADER, type AgentSessionLike, type AgentStreamEvent } from "../sessions/sessions.js"
import type {
  WorktreeIsolationMode,
  WorktreeProvisioner,
  WorktreeProvisionOutcome,
} from "../git/isolation.js"

function fakeAgentSession(): AgentSessionLike {
  return {
    sessionId: "acp_test",
    async *send(): AsyncIterable<AgentStreamEvent> {
      return
    },
    async cancel() {},
    async close() {},
  }
}

function writeTestAgentManifest(path: string, id: string): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(
    path,
    [
      "---",
      "schema: agent/v1",
      `id: ${id}`,
      "description: test agent",
      "model: test-model",
      "---",
      "",
      `You are ${id}.`,
    ].join("\n") + "\n",
    "utf8",
  )
}

function makeResolver(startSession: (...args: any[]) => Promise<AgentSessionLike>): AgentAdapterResolver {
  return async () => ({
    startSession: startSession as any,
    commandPreview: "mock-adapter",
  })
}

function baseDeps(overrides: Partial<SpawnAgentSessionDeps> = {}): {
  registry: SessionsRegistry
  deps: SpawnAgentSessionDeps
} {
  const registry = createSessionsRegistry({ persist: false })
  const startSession = vi.fn(async () => fakeAgentSession())
  const deps: SpawnAgentSessionDeps = {
    registry,
    resolveAgentAdapter: makeResolver(startSession),
    // Fast, deterministic AGENTS.md resolution by default so the existing
    // spawn tests never touch the real filesystem / git / config. Individual
    // tests override `resolveAgentsMd` (or pass `undefined` to fall through
    // to the REAL resolver) to exercise the actual injection path — see the
    // AGENTS.md describe blocks below. `contractLine` mirrors the real
    // resolver's shape (non-empty, present in every mode incl. "absent") so
    // the many tests using this default aren't exercising an unrealistic
    // empty-contract-line shape the production resolver never actually returns.
    resolveAgentsMd: async () => ({ mode: "absent", contractLine: cdContractLine }),
    // Fast, deterministic per-workspace RULES.md resolution by default (WP-R4)
    // so existing spawn tests never touch the real `~/.agentproto` workspace
    // buckets. Individual tests override `resolveWorkspaceRules` to exercise
    // the actual injection path — see the RULES.md describe block below.
    resolveWorkspaceRules: async () => ({}),
    ...overrides,
  }
  return { registry, deps }
}

// Load the module graph once, under its own limit: on a busy runner it takes
// seconds, which must not count against one test's timeout.
beforeAll(async () => {
  await import("../http/http-server.js")
}, 60_000)

describe("spawnAgentSession", () => {
  // The per-worktree session env file (`<git-dir>/agentproto/session.env`):
  // a local agent spawn whose cwd sits in a worktree carrying one gets its
  // vars merged into startSession's env (above the ambient environment,
  // below the identity vars). This path is `session-spawn.ts`'s
  // `localSpawnEnv` — the seam every agent-CLI harness start goes through.
  describe("worktree session env file", () => {
    const cleanups: string[] = []
    afterEach(() => {
      while (cleanups.length) rmSync(cleanups.pop()!, { recursive: true, force: true })
    })

    function makeLinkedWorktree(sessionEnv: string): string {
      const base = mkdtempSync(join(tmpdir(), "agp-worktree-session-env-"))
      cleanups.push(base)
      const main = join(base, "main")
      const wt = join(base, "wt")
      const run = (cwd: string, args: string[]): void => {
        execFileSync(
          "git",
          ["-c", "user.email=t@t", "-c", "user.name=t", ...args],
          { cwd, stdio: "pipe" },
        )
      }
      execFileSync("git", ["init", main], { stdio: "pipe" })
      run(main, ["commit", "--allow-empty", "-m", "init"])
      execFileSync("git", ["-C", main, "worktree", "add", wt], { stdio: "pipe" })
      const gitDir = execFileSync("git", ["-C", wt, "rev-parse", "--absolute-git-dir"], {
        encoding: "utf8",
      }).trim()
      const envDir = join(gitDir, "agentproto")
      mkdirSync(envDir, { recursive: true })
      writeFileSync(join(envDir, "session.env"), sessionEnv, "utf8")
      return wt
    }

    it("a spawn whose cwd sits in a worktree with session.env sees its vars beside the identity vars", async () => {
      const startSession = vi.fn(async (_opts: { env?: Record<string, string> }) =>
        fakeAgentSession(),
      )
      const { deps } = baseDeps({ resolveAgentAdapter: makeResolver(startSession) })
      const wt = makeLinkedWorktree("FOO=bar\n")

      const result = await spawnAgentSession(deps, {
        adapter: "mock",
        cwd: wt,
        workspaceSlug: "real-workspace",
      })
      expect(result.ok).toBe(true)
      if (!result.ok) throw new Error("expected spawn")

      const env = startSession.mock.calls[0]?.[0]?.env
      expect(env?.FOO).toBe("bar")
      // Reserved keys dropped.
      expect(env?.AGENTPROTO_X).toBeUndefined()
      // Identity vars still last, still the session's own.
      expect(env?.[SESSION_ID_ENV]).toBe(result.descriptor.id)
    })

    it("a worktree file's AGENTPROTO_* key never reaches the child env (reserved keys)", async () => {
      const startSession = vi.fn(async (_opts: { env?: Record<string, string> }) =>
        fakeAgentSession(),
      )
      const { deps } = baseDeps({ resolveAgentAdapter: makeResolver(startSession) })
      const wt = makeLinkedWorktree("AGENTPROTO_X=1\nAGENTPROTO_SESSION_ID=sess_forged\n")

      const result = await spawnAgentSession(deps, {
        adapter: "mock",
        cwd: wt,
        workspaceSlug: "real-workspace",
      })
      expect(result.ok).toBe(true)
      if (!result.ok) throw new Error("expected spawn")

      const env = startSession.mock.calls[0]?.[0]?.env
      expect(env?.AGENTPROTO_X).toBeUndefined()
      expect(env?.[SESSION_ID_ENV]).toBe(result.descriptor.id)
    })
  })

  it("injects AGENTPROTO_SESSION_ID/AGENTPROTO_WORKSPACE_SLUG into startSession's env, matching the minted descriptor id — each spawn gets its OWN id, never a shared/prior one", async () => {
    const startSession = vi.fn(async (_opts: { env?: Record<string, string> }) =>
      fakeAgentSession(),
    )
    const { deps } = baseDeps({ resolveAgentAdapter: makeResolver(startSession) })

    const first = await spawnAgentSession(deps, {
      adapter: "mock",
      cwd: "/tmp",
      workspaceSlug: "real-workspace",
    })
    expect(first.ok).toBe(true)
    if (!first.ok) throw new Error("expected spawn")

    const firstEnv = startSession.mock.calls[0]?.[0]?.env
    expect(firstEnv).toEqual({
      [SESSION_ID_ENV]: first.descriptor.id,
      [WORKSPACE_SLUG_ENV]: "real-workspace",
    })

    const second = await spawnAgentSession(deps, {
      adapter: "mock",
      cwd: "/tmp",
      workspaceSlug: "real-workspace",
    })
    expect(second.ok).toBe(true)
    if (!second.ok) throw new Error("expected spawn")

    const secondEnv = startSession.mock.calls[1]?.[0]?.env
    // Own id, not the first spawn's — no accidental sharing/inheritance
    // across two spawns from the same deps/resolver.
    expect(secondEnv?.[SESSION_ID_ENV]).toBe(second.descriptor.id)
    expect(secondEnv?.[SESSION_ID_ENV]).not.toBe(firstEnv?.[SESSION_ID_ENV])
  })

  it("injects AGENTPROTO_APP_ID only when `appId` is set (P7 — app_run threading a daemon-tool proxy reads)", async () => {
    const startSession = vi.fn(async (_opts: { env?: Record<string, string> }) => fakeAgentSession())
    const { deps } = baseDeps({ resolveAgentAdapter: makeResolver(startSession) })

    await spawnAgentSession(deps, { adapter: "mock", cwd: "/tmp", appId: "@acme/site-auditor" })
    expect(startSession.mock.calls[0]?.[0]?.env?.[APP_ID_ENV]).toBe("@acme/site-auditor")

    await spawnAgentSession(deps, { adapter: "mock", cwd: "/tmp" })
    expect(startSession.mock.calls[1]?.[0]?.env?.[APP_ID_ENV]).toBeUndefined()
  })

  it("injects AGENTPROTO_APP_DATA_DIR only when `appDataDir` is set, stamps meta.appDataDir, and a child does not inherit it (AIP-53 data plan)", async () => {
    const startSession = vi.fn(async (_opts: { env?: Record<string, string> }) => fakeAgentSession())
    const { deps } = baseDeps({ resolveAgentAdapter: makeResolver(startSession) })
    const dataDir = "/data-root/%40acme%2Fcrm-app"

    const app = await spawnAgentSession(deps, {
      adapter: "mock",
      cwd: "/tmp",
      appId: "@acme/crm-app",
      appDataDir: dataDir,
    })
    expect(app.ok).toBe(true)
    if (!app.ok) throw new Error("expected spawn")
    expect(startSession.mock.calls[0]?.[0]?.env?.[APP_DATA_DIR_ENV]).toBe(dataDir)
    expect(app.descriptor.meta?.[APP_DATA_DIR_META_KEY]).toBe(dataDir)

    // A spawn that names no app data dir carries neither the env var nor the
    // meta - never an ambient AGENTPROTO_APP_DATA_DIR leaking in.
    await spawnAgentSession(deps, { adapter: "mock", cwd: "/tmp" })
    expect(startSession.mock.calls[1]?.[0]?.env?.[APP_DATA_DIR_ENV]).toBeUndefined()

    // A child of the app session inherits the boundary, never the data dir.
    const child = await spawnAgentSession(deps, {
      adapter: "mock",
      cwd: "/tmp",
      parentSessionId: app.descriptor.id,
    })
    expect(child.ok).toBe(true)
    if (!child.ok) throw new Error("expected spawn")
    expect(child.descriptor.meta?.[APP_DATA_DIR_META_KEY]).toBeUndefined()
    expect(startSession.mock.calls[2]?.[0]?.env?.[APP_DATA_DIR_ENV]).toBeUndefined()
  })

  it("stamps meta.appAgent from an app_run `appId` only, and a child of that session does not inherit it", async () => {
    const { deps } = baseDeps()
    const app = await spawnAgentSession(deps, { adapter: "mock", cwd: "/tmp", appId: "@acme/crm-app" })
    if (!app.ok) throw new Error("expected spawn")
    expect(app.descriptor.meta?.[APP_AGENT_META_KEY]).toBe("@acme/crm-app")

    const child = await spawnAgentSession(deps, { adapter: "mock", cwd: "/tmp", parentSessionId: app.descriptor.id })
    if (!child.ok) throw new Error("expected spawn")
    expect(child.descriptor.meta?.[APP_AGENT_META_KEY]).toBeUndefined()

    const plain = await spawnAgentSession(deps, { adapter: "mock", cwd: "/tmp" })
    if (!plain.ok) throw new Error("expected spawn")
    expect(plain.descriptor.meta?.[APP_AGENT_META_KEY]).toBeUndefined()
  })

  it("expands a user preset at the shared spawn boundary and records every axis", async () => {
    const { deps } = baseDeps()
    const result = await spawnAgentSession(deps, {
      adapter: "mock",
      cwd: "/tmp",
      preset: {
        id: "fast-route",
        label: "Fast route",
        model: "deepseek/deepseek-v4-pro",
        effort: "high",
        route: { gateway: "openrouter" },
        posture: "bypass",
        contextProfile: "lean",
      },
    })
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error("expected spawn")
    expect(result.descriptor).toMatchObject({
      model: "deepseek/deepseek-v4-pro",
      effort: "high",
      route: { gateway: "openrouter" },
      posture: "bypass",
      contextProfile: "lean",
    })
  })

  it("expands a location-pinned favorite: the preset's own cwd + skills drive a zero-input spawn", async () => {
    const captured: {
      cwd?: string
      options?: Record<string, boolean | number | string>
    }[] = []
    const startSession = vi.fn(
      async (opts: { cwd?: string; options?: Record<string, boolean | number | string> }) => {
        captured.push({ cwd: opts.cwd, options: opts.options })
        return fakeAgentSession()
      },
    )
    const resolveAgentAdapter: AgentAdapterResolver = async () => ({
      startSession,
      commandPreview: "mock-adapter",
      declaredOptions: [{ id: "skills", type: "string" }],
    })
    const { deps } = baseDeps({ resolveAgentAdapter })

    // No explicit cwd and no explicit skills on the call — a true zero-input
    // favorite spawn. The favorite pins both, so the spawn lands in the
    // preset's repo with the preset's skills preloaded.
    const result = await spawnAgentSession(deps, {
      adapter: "mock",
      preset: {
        id: "pinned-repo",
        label: "Pinned repo",
        cwd: "/tmp",
        skills: ["agentproto"],
      },
    })
    expect(result.ok).toBe(true)
    expect(captured[0]?.cwd).toBe("/tmp")
    expect(captured[0]?.options?.skills).toBe("agentproto")
  })

  it("an explicit cwd/skills call still wins over the favorite's pinned values", async () => {
    const captured: {
      cwd?: string
      options?: Record<string, boolean | number | string>
    }[] = []
    const startSession = vi.fn(
      async (opts: { cwd?: string; options?: Record<string, boolean | number | string> }) => {
        captured.push({ cwd: opts.cwd, options: opts.options })
        return fakeAgentSession()
      },
    )
    const resolveAgentAdapter: AgentAdapterResolver = async () => ({
      startSession,
      commandPreview: "mock-adapter",
      declaredOptions: [{ id: "skills", type: "string" }],
    })
    const { deps } = baseDeps({ resolveAgentAdapter })

    const result = await spawnAgentSession(deps, {
      adapter: "mock",
      cwd: "/tmp",
      skills: ["explicit-only"],
      preset: {
        id: "pinned-repo",
        label: "Pinned repo",
        cwd: "/some/other/repo",
        skills: ["agentproto"],
      },
    })
    expect(result.ok).toBe(true)
    expect(captured[0]?.cwd).toBe("/tmp")
    expect(captured[0]?.options?.skills).toBe("explicit-only")
  })

  it("forwards decomposed posture/contextProfile and applies a native posture before the opening prompt", async () => {
    const switched: string[] = []
    const startSession = vi.fn(async () => ({
      ...fakeAgentSession(),
      availableModes: [{ id: "plan", name: "Plan" }],
      async setSessionMode(modeId: string) {
        switched.push(modeId)
        return { applied: true, modeId }
      },
    }))
    const { deps } = baseDeps({ resolveAgentAdapter: makeResolver(startSession) })

    const result = await spawnAgentSession(deps, {
      adapter: "mock",
      cwd: "/tmp",
      prompt: "Inspect this repository",
      posture: "plan",
      contextProfile: "lean",
    })

    expect(result.ok).toBe(true)
    expect(startSession).toHaveBeenCalledWith(expect.objectContaining({
      posture: "plan",
      contextProfile: "lean",
    }))
    expect(switched).toEqual(["plan"])
  })

  describe("context profile default (opencode executors run lean)", () => {
    async function spawnWith(
      adapter: string,
      extra: { role?: "executor" | "supervisor"; contextProfile?: string; defaults?: object },
    ) {
      const startSession = vi.fn(async (_opts: Record<string, unknown>) => fakeAgentSession())
      const { deps } = baseDeps({
        resolveAgentAdapter: makeResolver(startSession as never),
        ...(extra.defaults ? { loadDefaultsConfig: async () => extra.defaults as never } : {}),
      })
      const result = await spawnAgentSession(deps, {
        adapter,
        cwd: "/tmp",
        prompt: "hi",
        ...(extra.role ? { role: extra.role } : {}),
        ...(extra.contextProfile ? { contextProfile: extra.contextProfile } : {}),
      })
      expect(result.ok).toBe(true)
      return { startSession, result }
    }

    it("an opencode executor spawns with contextProfile lean and the descriptor echoes it", async () => {
      const { startSession, result } = await spawnWith("opencode", { role: "executor" })
      expect(startSession).toHaveBeenCalledWith(expect.objectContaining({ contextProfile: "lean" }))
      if (result.ok) expect(result.descriptor.contextProfile).toBe("lean")
    })

    it("an opencode supervisor, and any other adapter's executor, keeps full context", async () => {
      const sup = await spawnWith("opencode", { role: "supervisor" })
      expect(sup.startSession.mock.calls[0]?.[0]).not.toHaveProperty("contextProfile")
      const other = await spawnWith("mock", { role: "executor" })
      expect(other.startSession.mock.calls[0]?.[0]).not.toHaveProperty("contextProfile")
    })

    it("an explicit contextProfile (even full) and a config opt-out beat the built-in default", async () => {
      const full = await spawnWith("opencode", { role: "executor", contextProfile: "full" })
      expect(full.startSession).toHaveBeenCalledWith(expect.objectContaining({ contextProfile: "full" }))
      const cfg = await spawnWith("opencode", {
        role: "executor",
        defaults: { adapters: { opencode: { contextProfile: "full" } } },
      })
      expect(cfg.startSession.mock.calls[0]?.[0]).not.toHaveProperty("contextProfile")
    })
  })

  describe("context settings layer per key (AIP-46)", () => {
    async function spawnContext(
      defaults: object | undefined,
      input: Record<string, unknown>,
    ) {
      const { deps } = baseDeps({
        ...(defaults ? { loadDefaultsConfig: async () => defaults as never } : {}),
      })
      const result = await spawnAgentSession(deps, {
        adapter: "mock",
        cwd: "/tmp",
        ...input,
      })
      expect(result.ok).toBe(true)
      if (!result.ok) throw new Error("expected spawn")
      return result
    }

    it("layers a per-spawn contextSettings key over the daemon block", async () => {
      const result = await spawnContext(
        { contextContinuity: { hardStopAtPct: 95 } },
        { contextSettings: { autoCompactAtTokens: 300_000 } },
      )
      expect(result.descriptor.contextContinuity).toMatchObject({
        hardStopAtPct: 95,
        autoCompactAtTokens: 300_000,
      })
    })

    it("a layered block whose bands conflict fails as invalid_context_settings and names the layers", async () => {
      const { deps } = baseDeps({
        loadDefaultsConfig: async () =>
          ({
            contextContinuity: { warnAtPct: 70, compactAtPct: 80, continueFreshAtPct: 88, hardStopAtPct: 95 },
          }) as never,
      })
      // Valid against the built-in bands (65 < 78 < 90), in conflict with the
      // daemon's compactAtPct 80 once layered.
      const result = await spawnAgentSession(deps, {
        adapter: "mock",
        cwd: "/tmp",
        contextSettings: { continueFreshAtPct: 78 },
      })
      expect(result).toMatchObject({ ok: false, code: "invalid_context_settings" })
      if (!result.ok) {
        expect(result.message).toContain("compactAtPct (80) must be < continueFreshAtPct (78)")
        expect(result.message).toContain("daemon defaults sets warnAtPct=70, compactAtPct=80, continueFreshAtPct=88, hardStopAtPct=95")
        expect(result.message).toContain("request sets continueFreshAtPct=78")
      }
    })

    it("the same request without a daemon block is valid against the built-in bands", async () => {
      const result = await spawnContext(undefined, { contextSettings: { continueFreshAtPct: 78 } })
      expect(result.descriptor.contextContinuity).toMatchObject({ continueFreshAtPct: 78 })
    })

    it("the legacy contextContinuity input name also layers per key over the daemon block", async () => {
      const result = await spawnContext(
        { contextContinuity: { hardStopAtPct: 95 } },
        { contextContinuity: { autoCompactAtTokens: 300_000 } },
      )
      expect(result.descriptor.contextContinuity).toMatchObject({
        hardStopAtPct: 95,
        autoCompactAtTokens: 300_000,
      })
    })
  })

  it("forwards commandSandbox verbatim to the resolved adapter's startSession — distinct from (and independent of) the AIP-36 `sandbox` field", async () => {
    const startSession = vi.fn(async () => fakeAgentSession())
    const { deps } = baseDeps({ resolveAgentAdapter: makeResolver(startSession) })
    const result = await spawnAgentSession(deps, {
      adapter: "mock",
      cwd: "/tmp",
      commandSandbox: "workspace",
    })
    expect(result.ok).toBe(true)
    expect(startSession).toHaveBeenCalledWith(
      expect.objectContaining({ commandSandbox: "workspace" }),
    )
  })

  it("omits commandSandbox from startSession's opts when the caller never set it", async () => {
    const startSession = vi.fn(async (_opts: Record<string, unknown>) => fakeAgentSession())
    const { deps } = baseDeps({ resolveAgentAdapter: makeResolver(startSession) })
    const result = await spawnAgentSession(deps, { adapter: "mock", cwd: "/tmp" })
    expect(result.ok).toBe(true)
    const call = startSession.mock.calls.at(-1)?.[0]
    expect(call).not.toHaveProperty("commandSandbox")
  })

  it("strips the catalog `@route` suffix from the model delivered to the wire, but keeps it on the record", async () => {
    // A gateway catalog id carries an `@<route>` suffix (#683) so the picker
    // can pin the route. The upstream (ANTHROPIC_MODEL / wire `model`) does NOT
    // understand the suffix — OpenRouter rejects `z-ai/glm-5.2@openrouter` and
    // silently falls back to a default model. The suffix must be stripped for
    // the adapter's wire, while the session record keeps the catalog id.
    const startSession = vi.fn(async () => fakeAgentSession())
    const { deps } = baseDeps({ resolveAgentAdapter: makeResolver(startSession) })
    const result = await spawnAgentSession(deps, {
      adapter: "mock",
      cwd: "/tmp",
      model: "z-ai/glm-5.2@openrouter",
      route: { gateway: "openrouter" },
    })
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error("expected spawn")
    // Wire: bare id, no `@openrouter`. Gateway carried separately, untouched.
    expect(startSession).toHaveBeenCalledWith(
      expect.objectContaining({ model: "z-ai/glm-5.2" }),
    )
    // Record: the catalog id (suffix intact) for the UI/echo.
    expect(result.descriptor).toMatchObject({
      model: "z-ai/glm-5.2@openrouter",
      route: { gateway: "openrouter" },
    })
  })

  it("passes a direct (routeless) model to the wire unchanged", async () => {
    const startSession = vi.fn(async () => fakeAgentSession())
    const { deps } = baseDeps({ resolveAgentAdapter: makeResolver(startSession) })
    const result = await spawnAgentSession(deps, {
      adapter: "mock",
      cwd: "/tmp",
      model: "claude-opus-4-8",
    })
    expect(result.ok).toBe(true)
    expect(startSession).toHaveBeenCalledWith(
      expect.objectContaining({ model: "claude-opus-4-8" }),
    )
  })

  it("bares the vendor prefix off a direct-anthropic id for an anthropic-native adapter, keeping the catalog id on the record", async () => {
    // The `claude` ACP wrapper / claude-sdk's ANTHROPIC_MODEL resolve only the
    // BARE Anthropic id — a leaked `anthropic/` prefix mis-resolves the model.
    // Gated on the adapter's manifest `provider: "anthropic"`.
    const startSession = vi.fn(async () => fakeAgentSession())
    const resolveAgentAdapter: AgentAdapterResolver = async () => ({
      startSession,
      commandPreview: "mock-adapter",
      authDescriptor: { provider: "anthropic" },
    })
    const { deps } = baseDeps({ resolveAgentAdapter })
    const result = await spawnAgentSession(deps, {
      adapter: "claude-code",
      cwd: "/tmp",
      model: "anthropic/claude-sonnet-4-5",
      // A caller-supplied base_url skips billing-auth resolution (the wire-model
      // logic under test is independent of it) — keeps this a focused unit test.
      route: { gateway: "anthropic", baseUrl: "http://127.0.0.1:65535" },
    })
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error("expected spawn")
    // Wire: bare product, prefix gone.
    expect(startSession).toHaveBeenCalledWith(
      expect.objectContaining({ model: "claude-sonnet-4-5" }),
    )
    // Record keeps the catalog id.
    expect(result.descriptor).toMatchObject({ model: "anthropic/claude-sonnet-4-5" })
  })

  it("keeps a gateway-routed (non-anthropic) vendor/product for an anthropic-native adapter", async () => {
    // claude-code/claude-sdk also route gateway models through base_url, where
    // the gateway needs the `vendor/product` id — only the `@route` is peeled.
    const startSession = vi.fn(async () => fakeAgentSession())
    const resolveAgentAdapter: AgentAdapterResolver = async () => ({
      startSession,
      commandPreview: "mock-adapter",
      authDescriptor: { provider: "anthropic" },
    })
    const { deps } = baseDeps({ resolveAgentAdapter })
    const result = await spawnAgentSession(deps, {
      adapter: "claude-code",
      cwd: "/tmp",
      model: "z-ai/glm-5.2@openrouter",
      route: { gateway: "openrouter", baseUrl: "http://127.0.0.1:65535" },
    })
    expect(result.ok).toBe(true)
    expect(startSession).toHaveBeenCalledWith(
      expect.objectContaining({ model: "z-ai/glm-5.2" }),
    )
  })

  it("keeps the anthropic vendor prefix for a NON-anthropic (derived-from-model) adapter", async () => {
    // hermes & friends derive their route FROM the prefix — stripping it would
    // break routing. The gate on `provider === "anthropic"` excludes them.
    const startSession = vi.fn(async () => fakeAgentSession())
    const resolveAgentAdapter: AgentAdapterResolver = async () => ({
      startSession,
      commandPreview: "mock-adapter",
      authDescriptor: { provider: "openrouter" },
      routeSelection: "derived-from-model",
    })
    const { deps } = baseDeps({ resolveAgentAdapter })
    const result = await spawnAgentSession(deps, {
      adapter: "hermes",
      cwd: "/tmp",
      model: "anthropic/claude-sonnet-4-5",
      route: { gateway: "anthropic", baseUrl: "http://127.0.0.1:65535" },
    })
    expect(result.ok).toBe(true)
    expect(startSession).toHaveBeenCalledWith(
      expect.objectContaining({ model: "anthropic/claude-sonnet-4-5" }),
    )
  })

  it("bares a direct Moonshot route for a free adapter, keeping the catalog ref on the record", async () => {
    const startSession = vi.fn(async () => fakeAgentSession())
    const resolveAgentAdapter: AgentAdapterResolver = async () => ({
      startSession,
      commandPreview: "mock-adapter",
      authDescriptor: { provider: "anthropic" },
      routeSelection: "free",
    })
    const { deps } = baseDeps({ resolveAgentAdapter })
    const result = await spawnAgentSession(deps, {
      adapter: "claude-sdk",
      cwd: "/tmp",
      model: "moonshot/kimi-k2.7-code",
      route: { gateway: "moonshot", baseUrl: "http://127.0.0.1:65535" },
    })
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error("expected spawn")
    expect(startSession).toHaveBeenCalledWith(
      expect.objectContaining({ model: "kimi-k2.7-code" }),
    )
    expect(result.descriptor).toMatchObject({
      model: "moonshot/kimi-k2.7-code",
      route: { gateway: "moonshot" },
      routeSelection: "free",
      adapterProvider: "anthropic",
    })
  })

  it("strips only the @openrouter suffix for a free adapter on an OpenRouter route", async () => {
    const startSession = vi.fn(async () => fakeAgentSession())
    const resolveAgentAdapter: AgentAdapterResolver = async () => ({
      startSession,
      commandPreview: "mock-adapter",
      authDescriptor: { provider: "anthropic" },
      routeSelection: "free",
    })
    const { deps } = baseDeps({ resolveAgentAdapter })
    const result = await spawnAgentSession(deps, {
      adapter: "claude-sdk",
      cwd: "/tmp",
      model: "moonshotai/kimi-k2.7-code@openrouter",
      route: { gateway: "openrouter", baseUrl: "http://127.0.0.1:65535" },
    })
    expect(result.ok).toBe(true)
    expect(startSession).toHaveBeenCalledWith(
      expect.objectContaining({ model: "moonshotai/kimi-k2.7-code" }),
    )
  })

  it("strips only the @openrouter suffix for hermes, leaving the vendor prefix intact", async () => {
    const startSession = vi.fn(async () => fakeAgentSession())
    const resolveAgentAdapter: AgentAdapterResolver = async () => ({
      startSession,
      commandPreview: "mock-adapter",
      authDescriptor: { provider: "openrouter" },
      routeSelection: "derived-from-model",
    })
    const { deps } = baseDeps({ resolveAgentAdapter })
    const result = await spawnAgentSession(deps, {
      adapter: "hermes",
      cwd: "/tmp",
      model: "deepseek/deepseek-v4-pro@openrouter",
      route: { gateway: "openrouter", baseUrl: "http://127.0.0.1:65535" },
    })
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error("expected spawn")
    expect(startSession).toHaveBeenCalledWith(
      expect.objectContaining({ model: "deepseek/deepseek-v4-pro" }),
    )
    expect(result.descriptor).toMatchObject({
      model: "deepseek/deepseek-v4-pro@openrouter",
      routeSelection: "derived-from-model",
      adapterProvider: "openrouter",
    })
  })

  it("stamps `boardId` onto the spawned descriptor's meta, and only the role without it", async () => {
    const { deps } = baseDeps()
    const pinned = await spawnAgentSession(deps, {
      adapter: "mock",
      cwd: "/tmp",
      boardId: "cowork:main",
    })
    expect(pinned.ok).toBe(true)
    if (!pinned.ok) throw new Error("expected spawn")
    expect(pinned.descriptor.meta).toEqual({
      boardId: "cowork:main",
      role: "executor",
      agentSlug: "executor",
      memoryRecallAnchors: "project:default",
    })

    const plain = await spawnAgentSession(deps, { adapter: "mock", cwd: "/tmp" })
    expect(plain.ok).toBe(true)
    if (!plain.ok) throw new Error("expected spawn")
    // Every spawn records its resolved role (the memory commit gate reads it).
    expect(plain.descriptor.meta).toEqual({ role: "executor", agentSlug: "executor", memoryRecallAnchors: "project:default" })
  })

  it("records a child's own recall anchors, never its parent's", async () => {
    const { deps } = baseDeps()
    const spawn = { adapter: "mock", cwd: "/tmp" }
    const parent = await spawnAgentSession(deps, spawn)
    if (!parent.ok) throw new Error("expected spawn")
    parent.descriptor.meta = { ...parent.descriptor.meta, memoryRecallAnchors: "agent:parent-only,project:parent-only" }

    const child = await spawnAgentSession(deps, { ...spawn, parentSessionId: parent.descriptor.id })
    if (!child.ok) throw new Error("expected spawn")
    expect(child.descriptor.meta?.memoryRecallAnchors).toBe("project:default")
  })

  it("(a) rejects a spawn that would exceed the caller scope's maxDepth", async () => {
    const { registry, deps } = baseDeps()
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
      { adapter: "mock", cwd: "/tmp" },
    )
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error("expected failure")
    expect(result.code).toBe("orchestrator_max_depth_exceeded")
    expect(result.details).toMatchObject({ depth: 3, childDepth: 4, maxDepth: 3 })
    expect(registry.list()).toHaveLength(0)
  })

  it("(b) rejects a spawn past the caller scope's maxChildren quota", async () => {
    const { registry, deps } = baseDeps()
    const owner = "quota-parent"
    const callerScope: OrchestratorScope = {
      token: "tok",
      tools: new Set(["agent_start"]),
      ownerSessionId: owner,
      depth: 0,
      maxDepth: 3,
      maxChildren: 1,
      role: "supervisor",
    }
    const first = await spawnAgentSession(
      { ...deps, callerScope },
      { adapter: "mock", cwd: "/tmp" },
    )
    expect(first.ok).toBe(true)

    const second = await spawnAgentSession(
      { ...deps, callerScope },
      { adapter: "mock", cwd: "/tmp" },
    )
    expect(second.ok).toBe(false)
    if (second.ok) throw new Error("expected failure")
    expect(second.code).toBe("orchestrator_child_quota_exceeded")
    expect(second.details).toMatchObject({ aliveChildren: 1, maxChildren: 1 })
    expect(
      registry.list().filter(s => s.parentSessionId === owner),
    ).toHaveLength(1)
  })

  it("(c) defaults mcpServers to the daemon gateway for a hermes spawn with none supplied", async () => {
    const captured: { mcpServers?: AcpMcpServer[] }[] = []
    const startSession = vi.fn(async (opts: { mcpServers?: AcpMcpServer[] }) => {
      captured.push({ mcpServers: opts.mcpServers })
      return fakeAgentSession()
    })
    const daemonMcpUrl = "http://127.0.0.1:18790/mcp"
    const { deps } = baseDeps({
      resolveAgentAdapter: makeResolver(startSession),
      daemonMcpUrl,
    })

    const result = await spawnAgentSession(deps, { adapter: "hermes", cwd: "/tmp" })
    expect(result.ok).toBe(true)
    // PR 7 / Gap 7: the injected ref carries `callerSessionId=<this session's
    // OWN id>` — minted before the child starts (see session-spawn.ts) so a
    // command_execute call this child makes back through it can be
    // attributed to it. The id has to match the resulting descriptor's own
    // id, not some other value, or attribution would point at the wrong
    // session.
    const ownId = result.ok ? result.descriptor.id : "(spawn failed)"
    expect(captured[0]?.mcpServers).toEqual([
      {
        name: "agentproto",
        transport: "http",
        ref: `${daemonMcpUrl}/caller/${ownId}?deferred=0&callerSessionId=${ownId}`,
        // Shadow-mode session token (the default): on the ADAPTER's copy
        // only, see session-credentials.test.ts.
        headers: { [CALLER_SESSION_ID_HEADER]: ownId, "x-agentproto-session-token": expect.stringMatching(/^apst_/) },
      },
    ])
  })

  it("(c) respects an explicit empty mcpServers opt-out for hermes — no default injected", async () => {
    const captured: { mcpServers?: AcpMcpServer[] }[] = []
    const startSession = vi.fn(async (opts: { mcpServers?: AcpMcpServer[] }) => {
      captured.push({ mcpServers: opts.mcpServers })
      return fakeAgentSession()
    })
    const { deps } = baseDeps({
      resolveAgentAdapter: makeResolver(startSession),
      daemonMcpUrl: "http://127.0.0.1:18790/mcp",
    })

    const result = await spawnAgentSession(deps, {
      adapter: "hermes",
      cwd: "/tmp",
      mcpServers: [],
    })
    expect(result.ok).toBe(true)
    expect(captured[0]?.mcpServers).toEqual([])
  })

  it("(c) defaults mcpServers to the daemon gateway for ANY on-host adapter (universal mount)", async () => {
    // On-host: every adapter gets the daemon mount — it carries the
    // per-session callerSessionId and makes agent_start reachable.
    const captured: { mcpServers?: AcpMcpServer[] }[] = []
    const startSession = vi.fn(async (opts: { mcpServers?: AcpMcpServer[] }) => {
      captured.push({ mcpServers: opts.mcpServers })
      return fakeAgentSession()
    })
    const { deps } = baseDeps({
      resolveAgentAdapter: makeResolver(startSession),
      daemonMcpUrl: "http://127.0.0.1:18790/mcp",
    })

    const result = await spawnAgentSession(deps, { adapter: "codex", cwd: "/tmp" })
    expect(result.ok).toBe(true)
    expect(captured[0]?.mcpServers).toBeDefined()
    expect(captured[0]?.mcpServers?.[0]?.name).toBe("agentproto")
  })

  it("(c) defaults mcpServers to the stamped daemon gateway for a claude-code spawn with none supplied", async () => {
    // The identity arm of the default self-mount: claude-code sessions used
    // to reach the daemon only through ambient project/global MCP config,
    // which can never carry a per-session `callerSessionId` — so every spawn
    // they made landed as an anonymous depth-0 orphan (spawn-attach.ts had
    // no auto-parent to derive). The injected same-named entry shadows the
    // ambient mount at the SDK layer and bakes the identity in.
    const captured: { mcpServers?: AcpMcpServer[] }[] = []
    const startSession = vi.fn(async (opts: { mcpServers?: AcpMcpServer[] }) => {
      captured.push({ mcpServers: opts.mcpServers })
      return fakeAgentSession()
    })
    const daemonMcpUrl = "http://127.0.0.1:18790/mcp"
    const { deps } = baseDeps({
      resolveAgentAdapter: makeResolver(startSession),
      daemonMcpUrl,
    })

    const result = await spawnAgentSession(deps, { adapter: "claude-code", cwd: "/tmp" })
    expect(result.ok).toBe(true)
    const ownId = result.ok ? result.descriptor.id : "(spawn failed)"
    expect(captured[0]?.mcpServers).toEqual([
      {
        name: "agentproto",
        transport: "http",
        ref: `${daemonMcpUrl}/caller/${ownId}?deferred=0&callerSessionId=${ownId}`,
        // Shadow-mode session token (the default): on the ADAPTER's copy
        // only, see session-credentials.test.ts.
        headers: { [CALLER_SESSION_ID_HEADER]: ownId, "x-agentproto-session-token": expect.stringMatching(/^apst_/) },
      },
    ])
  })

  it("(c) respects an explicit empty mcpServers opt-out for claude-code — no default injected", async () => {
    const captured: { mcpServers?: AcpMcpServer[] }[] = []
    const startSession = vi.fn(async (opts: { mcpServers?: AcpMcpServer[] }) => {
      captured.push({ mcpServers: opts.mcpServers })
      return fakeAgentSession()
    })
    const { deps } = baseDeps({
      resolveAgentAdapter: makeResolver(startSession),
      daemonMcpUrl: "http://127.0.0.1:18790/mcp",
    })

    const result = await spawnAgentSession(deps, {
      adapter: "claude-code",
      cwd: "/tmp",
      mcpServers: [],
    })
    expect(result.ok).toBe(true)
    expect(captured[0]?.mcpServers).toEqual([])
  })

  it("(c) shouldInjectDaemonSelfMount: on-host always true, sandbox only hermes", () => {
    // On-host: every adapter gets the mount (universal default).
    expect(shouldInjectDaemonSelfMount("hermes", undefined)).toBe(true)
    expect(shouldInjectDaemonSelfMount("claude-code", undefined)).toBe(true)
    expect(shouldInjectDaemonSelfMount("opencode", undefined)).toBe(true)
    expect(shouldInjectDaemonSelfMount("codex", undefined)).toBe(true)
    expect(shouldInjectDaemonSelfMount("antigravity", undefined)).toBe(true)
    expect(shouldInjectDaemonSelfMount("kimi", undefined)).toBe(true)
    expect(shouldInjectDaemonSelfMount("some-future-adapter", undefined)).toBe(true)
    // Sandbox: only hermes (box runs its own daemon).
    expect(shouldInjectDaemonSelfMount("hermes", "e2b")).toBe(true)
    expect(shouldInjectDaemonSelfMount("claude-code", "e2b")).toBe(false)
    expect(shouldInjectDaemonSelfMount("opencode", "e2b")).toBe(false)
    expect(shouldInjectDaemonSelfMount("codex", "e2b")).toBe(false)
    expect(shouldInjectDaemonSelfMount("antigravity", "e2b")).toBe(false)
    expect(shouldInjectDaemonSelfMount("some-future-adapter", "computer")).toBe(false)
  })

  it("(c) stamps callerSessionId onto a CALLER-provided mcpServers entry that targets the daemon (identity ≠ capability)", async () => {
    // A claude-code supervisor pointed at the daemon explicitly: the daemon
    // grants no new tools, but identity-stamps the entry so this session's
    // sub-agents auto-attach under it. Non-hermes, caller-supplied — the path
    // the hermes-only default never covered.
    const captured: { mcpServers?: AcpMcpServer[] }[] = []
    const startSession = vi.fn(async (opts: { mcpServers?: AcpMcpServer[] }) => {
      captured.push({ mcpServers: opts.mcpServers })
      return fakeAgentSession()
    })
    const daemonMcpUrl = "http://127.0.0.1:18790/mcp"
    const { deps } = baseDeps({
      resolveAgentAdapter: makeResolver(startSession),
      daemonMcpUrl,
    })

    const result = await spawnAgentSession(deps, {
      adapter: "claude-code",
      cwd: "/tmp",
      mcpServers: [{ name: "agentproto", transport: "http", ref: daemonMcpUrl }],
    })
    expect(result.ok).toBe(true)
    const ownId = result.ok ? result.descriptor.id : "(spawn failed)"
    expect(captured[0]?.mcpServers).toEqual([
      {
        name: "agentproto",
        transport: "http",
        ref: `${daemonMcpUrl}/caller/${ownId}?callerSessionId=${ownId}`,
        // Shadow-mode session token (the default): on the ADAPTER's copy
        // only, see session-credentials.test.ts.
        headers: { [CALLER_SESSION_ID_HEADER]: ownId, "x-agentproto-session-token": expect.stringMatching(/^apst_/) },
      },
    ])
  })

  it("(c) leaves a caller mcpServers entry that does NOT target this daemon untouched", async () => {
    const captured: { mcpServers?: AcpMcpServer[] }[] = []
    const startSession = vi.fn(async (opts: { mcpServers?: AcpMcpServer[] }) => {
      captured.push({ mcpServers: opts.mcpServers })
      return fakeAgentSession()
    })
    const { deps } = baseDeps({
      resolveAgentAdapter: makeResolver(startSession),
      daemonMcpUrl: "http://127.0.0.1:18790/mcp",
    })

    const foreign = { name: "other", transport: "http" as const, ref: "https://example.com/mcp" }
    const result = await spawnAgentSession(deps, {
      adapter: "claude-code",
      cwd: "/tmp",
      mcpServers: [foreign],
    })
    expect(result.ok).toBe(true)
    // untouched: not the daemon's own endpoint → no callerSessionId appended
    expect(captured[0]?.mcpServers).toEqual([foreign])
  })

  it("(c) does not double-stamp a caller entry that already carries callerSessionId", async () => {
    const captured: { mcpServers?: AcpMcpServer[] }[] = []
    const startSession = vi.fn(async (opts: { mcpServers?: AcpMcpServer[] }) => {
      captured.push({ mcpServers: opts.mcpServers })
      return fakeAgentSession()
    })
    const daemonMcpUrl = "http://127.0.0.1:18790/mcp"
    const { deps } = baseDeps({
      resolveAgentAdapter: makeResolver(startSession),
      daemonMcpUrl,
    })

    const preset = {
      name: "agentproto",
      transport: "http" as const,
      ref: `${daemonMcpUrl}?callerSessionId=explicit-id`,
    }
    const result = await spawnAgentSession(deps, {
      adapter: "claude-code",
      cwd: "/tmp",
      mcpServers: [preset],
    })
    expect(result.ok).toBe(true)
    expect(captured[0]?.mcpServers).toEqual([preset])
  })

  it("(d) folds config defaults.skills into options.skills per the adapter's declared shape", async () => {
    const captured: { options?: Record<string, boolean | number | string> }[] = []
    const startSession = vi.fn(
      async (opts: { options?: Record<string, boolean | number | string> }) => {
        captured.push({ options: opts.options })
        return fakeAgentSession()
      },
    )
    const resolveAgentAdapter: AgentAdapterResolver = async () => ({
      startSession,
      commandPreview: "mock-adapter",
      declaredOptions: [{ id: "skills", type: "string" }],
    })
    const { deps } = baseDeps({
      resolveAgentAdapter,
      loadDefaultsConfig: async () => ({
        skills: ["agentproto"],
        adapters: { hermes: { skills: ["agentproto-package-scaffolding"] } },
      }),
    })

    const result = await spawnAgentSession(deps, { adapter: "hermes", cwd: "/tmp" })
    expect(result.ok).toBe(true)
    expect(captured[0]?.options?.skills).toBe(
      "agentproto,agentproto-package-scaffolding",
    )
  })

  it("(d) persists the resolved skills list on the descriptor regardless of adapter consumption", async () => {
    const startSession = vi.fn(async () => fakeAgentSession())
    const { deps } = baseDeps({
      resolveAgentAdapter: makeResolver(startSession),
      loadDefaultsConfig: async () => ({ skills: ["agentproto"] }),
    })

    // claude-code declares no `skills` option (no `declaredOptions` at all,
    // via `makeResolver`) — the resolved list still lands on the descriptor
    // for display, even though nothing forwards it to the adapter.
    const result = await spawnAgentSession(deps, { adapter: "claude-code", cwd: "/tmp" })
    expect(result.ok).toBe(true)
    if (result.ok) expect(result.descriptor.skills).toEqual(["agentproto"])
  })

  it("(d) an explicit `skills` call fully replaces config defaults (no union)", async () => {
    const captured: { options?: Record<string, boolean | number | string> }[] = []
    const startSession = vi.fn(
      async (opts: { options?: Record<string, boolean | number | string> }) => {
        captured.push({ options: opts.options })
        return fakeAgentSession()
      },
    )
    const resolveAgentAdapter: AgentAdapterResolver = async () => ({
      startSession,
      commandPreview: "mock-adapter",
      declaredOptions: [{ id: "skills", type: "string" }],
    })
    const { deps } = baseDeps({
      resolveAgentAdapter,
      loadDefaultsConfig: async () => ({ skills: ["agentproto"] }),
    })

    const result = await spawnAgentSession(deps, {
      adapter: "hermes",
      cwd: "/tmp",
      skills: ["explicit-only"],
    })
    expect(result.ok).toBe(true)
    expect(captured[0]?.options?.skills).toBe("explicit-only")
  })

  it("(d) is a no-op when the adapter declares no skills option (e.g. claude-code)", async () => {
    const captured: { options?: Record<string, boolean | number | string> }[] = []
    const startSession = vi.fn(
      async (opts: { options?: Record<string, boolean | number | string> }) => {
        captured.push({ options: opts.options })
        return fakeAgentSession()
      },
    )
    const { deps } = baseDeps({
      resolveAgentAdapter: makeResolver(startSession),
      loadDefaultsConfig: async () => ({ skills: ["agentproto"] }),
    })

    const result = await spawnAgentSession(deps, { adapter: "claude-code", cwd: "/tmp" })
    expect(result.ok).toBe(true)
    expect(captured[0]?.options).toBeUndefined()
  })
})

describe("spawnAgentSession — agent_start idempotency (idempotencyKey)", () => {
  // Reproduces the measured incident: one logical agent_start call arrives
  // twice (slow/lost response + caller retry) with identical adapter/cwd/
  // label/prompt. Without idempotencyKey this forks TWO processes into the
  // same cwd, and the caller only ever learns the SECOND session's id.

  it("a sequential retry with the same idempotencyKey spawns ONE process and returns the SAME descriptor", async () => {
    const startSession = vi.fn(async () => fakeAgentSession())
    const { registry, deps } = baseDeps({ resolveAgentAdapter: makeResolver(startSession) })
    const input = {
      adapter: "mock",
      cwd: "/tmp",
      label: "worker",
      prompt: "do the thing",
      idempotencyKey: "req-1",
    }

    const first = await spawnAgentSession(deps, input)
    const second = await spawnAgentSession(deps, input)

    expect(startSession).toHaveBeenCalledTimes(1)
    expect(registry.list()).toHaveLength(1)
    expect(first.ok).toBe(true)
    expect(second.ok).toBe(true)
    if (!first.ok || !second.ok) throw new Error("expected success")
    expect(second.descriptor.id).toBe(first.descriptor.id)
    expect(first.deduped).toBeUndefined()
    expect(second.deduped).toBe(true)
  })

  it("a dedupe hit logs a daemon-side trace naming the returned session (it used to return silently)", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    try {
      const startSession = vi.fn(async () => fakeAgentSession())
      const { deps } = baseDeps({ resolveAgentAdapter: makeResolver(startSession) })
      const input = {
        adapter: "mock",
        cwd: "/tmp",
        label: "worker",
        prompt: "do the thing",
        idempotencyKey: "req-log",
      }

      const first = await spawnAgentSession(deps, input)
      expect(warnSpy).not.toHaveBeenCalledWith(expect.stringContaining("dedupe hit"))
      const second = await spawnAgentSession(deps, input)

      if (!first.ok || !second.ok) throw new Error("expected success")
      const hit = warnSpy.mock.calls.map(c => String(c[0])).find(m => m.includes("dedupe hit"))
      expect(hit).toBeDefined()
      expect(hit).toContain("explicit")
      expect(hit).toContain(first.descriptor.id)
      expect(hit).toContain('label "worker"')
    } finally {
      warnSpy.mockRestore()
    }
  })

  it("two truly concurrent calls (Promise.all, no await between them) with the same idempotencyKey still spawn only ONE process", async () => {
    // The claim is staked synchronously (check-then-set, no `await` in
    // between) right before the process fork, so whichever call's JS
    // turn reaches that line first wins it — correct regardless of how
    // the two calls' earlier `await`s (cwd resolution, adapter lookup,
    // role resolution, …) happen to interleave. A naive "scan existing
    // registry sessions" check would miss this tighter race (neither
    // call has registered yet); staking a claim up front closes it.
    const startSession = vi.fn(async () => fakeAgentSession())
    const { registry, deps } = baseDeps({ resolveAgentAdapter: makeResolver(startSession) })
    const input = { adapter: "mock", cwd: "/tmp", idempotencyKey: "req-race" }

    const [first, second] = await Promise.all([
      spawnAgentSession(deps, input),
      spawnAgentSession(deps, input),
    ])

    expect(startSession).toHaveBeenCalledTimes(1)
    expect(registry.list()).toHaveLength(1)
    expect(first.ok).toBe(true)
    expect(second.ok).toBe(true)
    if (!first.ok || !second.ok) throw new Error("expected success")
    expect(second.descriptor.id).toBe(first.descriptor.id)
  })

  it("omitting idempotencyKey under an 'on-request' dedupe policy is a no-op — repeated identical calls still spawn independently", async () => {
    // Under the DEFAULT `spawn.dedupe: 'always'` policy this exact input (a
    // label present, no idempotencyKey) now derives an implicit key and
    // dedupes — see the "implicit dedupe default" describe block below for
    // that behaviour. Pinning the policy to 'on-request' here isolates the
    // pre-WP-E baseline this test was written to document: no policy, no
    // opt-in ⇒ no dedup, exactly like an explicit idempotencyKey never
    // being passed.
    const startSession = vi.fn(async () => fakeAgentSession())
    const { registry, deps } = baseDeps({
      resolveAgentAdapter: makeResolver(startSession),
      resolveSpawnDedupe: async () => "on-request",
    })
    const input = { adapter: "mock", cwd: "/tmp", label: "worker" }

    const first = await spawnAgentSession(deps, input)
    const second = await spawnAgentSession(deps, input)

    expect(startSession).toHaveBeenCalledTimes(2)
    expect(registry.list()).toHaveLength(2)
    expect(first.ok).toBe(true)
    expect(second.ok).toBe(true)
    if (!first.ok || !second.ok) throw new Error("expected success")
    expect(second.descriptor.id).not.toBe(first.descriptor.id)
  })

  it("a different idempotencyKey (or a different cwd) is treated as a distinct spawn", async () => {
    const startSession = vi.fn(async () => fakeAgentSession())
    const { registry, deps } = baseDeps({ resolveAgentAdapter: makeResolver(startSession) })

    const a = await spawnAgentSession(deps, { adapter: "mock", cwd: "/tmp", idempotencyKey: "one" })
    const b = await spawnAgentSession(deps, { adapter: "mock", cwd: "/tmp", idempotencyKey: "two" })
    const c = await spawnAgentSession(deps, { adapter: "mock", cwd: "/elsewhere", idempotencyKey: "one" })

    expect(startSession).toHaveBeenCalledTimes(3)
    expect(registry.list()).toHaveLength(3)
    expect(a.ok && b.ok && c.ok).toBe(true)
  })

  it("a FAILED spawn is never cached — a retry with the same key tries again instead of replaying the error", async () => {
    const startSession = vi
      .fn()
      .mockRejectedValueOnce(new Error("adapter boot failed"))
      .mockImplementationOnce(async () => fakeAgentSession())
    const { registry, deps } = baseDeps({ resolveAgentAdapter: makeResolver(startSession) })
    const input = { adapter: "mock", cwd: "/tmp", idempotencyKey: "req-retry-after-error" }

    const first = await spawnAgentSession(deps, input)
    expect(first.ok).toBe(false)
    if (first.ok) throw new Error("expected failure")
    expect(first.code).toBe("agent_spawn_failed")

    const second = await spawnAgentSession(deps, input)
    expect(startSession).toHaveBeenCalledTimes(2)
    expect(second.ok).toBe(true)
    expect(registry.list()).toHaveLength(1)
  })

  it("a same-key retry outside the dedupe window spawns a fresh process", async () => {
    const startSession = vi.fn(async () => fakeAgentSession())
    const { registry, deps } = baseDeps({ resolveAgentAdapter: makeResolver(startSession) })
    const input = { adapter: "mock", cwd: "/tmp", idempotencyKey: "req-stale" }
    const nowSpy = vi.spyOn(Date, "now")

    nowSpy.mockReturnValue(1_000)
    const first = await spawnAgentSession(deps, input)
    expect(first.ok).toBe(true)

    // Past SPAWN_CLAIM_WINDOW_MS (10 minutes).
    nowSpy.mockReturnValue(1_000 + 600_001)
    const second = await spawnAgentSession(deps, input)
    expect(second.ok).toBe(true)

    expect(startSession).toHaveBeenCalledTimes(2)
    expect(registry.list()).toHaveLength(2)
    if (!first.ok || !second.ok) throw new Error("expected success")
    expect(second.descriptor.id).not.toBe(first.descriptor.id)
    expect(second.deduped).toBeUndefined()

    nowSpy.mockRestore()
  })

  it("a legitimate orchestrator fan-out — identical adapter/cwd, NO idempotencyKey — still spawns two distinct sessions, exactly like test (b) above but proving the fix doesn't regress it", async () => {
    const { registry, deps } = baseDeps()
    const callerScope: OrchestratorScope = {
      token: "tok",
      tools: new Set(["agent_start"]),
      ownerSessionId: "fanout-parent",
      depth: 0,
      maxDepth: 3,
      maxChildren: 8,
      role: "supervisor",
    }
    const first = await spawnAgentSession({ ...deps, callerScope }, { adapter: "mock", cwd: "/tmp" })
    const second = await spawnAgentSession({ ...deps, callerScope }, { adapter: "mock", cwd: "/tmp" })
    expect(first.ok).toBe(true)
    expect(second.ok).toBe(true)
    if (!first.ok || !second.ok) throw new Error("expected success")
    expect(second.descriptor.id).not.toBe(first.descriptor.id)
    expect(
      registry.list().filter(s => s.parentSessionId === "fanout-parent"),
    ).toHaveLength(2)
  })

  it("a same-key retry 42s later (the measured incident gap) is still deduped — the old 30s window would have missed it", async () => {
    const startSession = vi.fn(async () => fakeAgentSession())
    const { registry, deps } = baseDeps({ resolveAgentAdapter: makeResolver(startSession) })
    const input = { adapter: "mock", cwd: "/tmp", idempotencyKey: "req-incident-gap" }
    const nowSpy = vi.spyOn(Date, "now")

    nowSpy.mockReturnValue(1_000)
    const first = await spawnAgentSession(deps, input)
    expect(first.ok).toBe(true)

    nowSpy.mockReturnValue(1_000 + 42_000)
    const second = await spawnAgentSession(deps, input)

    expect(startSession).toHaveBeenCalledTimes(1)
    expect(registry.list()).toHaveLength(1)
    if (!first.ok || !second.ok) throw new Error("expected success")
    expect(second.descriptor.id).toBe(first.descriptor.id)
    expect(second.deduped).toBe(true)

    nowSpy.mockRestore()
  })
})

describe("spawnAgentSession — implicit dedupe default (spawn.dedupe policy, WP-E)", () => {
  // Every test here pins `resolveSpawnDedupe` explicitly (rather than
  // relying on the real ~/.agentproto/config.json fallback, which the
  // hardcoded default also resolves to "always") for the same reason the
  // worktree-isolation suite pins `resolveWorktreeIsolation` everywhere:
  // deterministic tests shouldn't depend on whatever happens to be in a
  // config file on the machine running them.
  const alwaysDedupe = async () => "always" as const
  const onRequestDedupe = async () => "on-request" as const

  it("under the default ('always') policy, a repeated labeled+prompted call derives an implicit key and dedupes to ONE process", async () => {
    const startSession = vi.fn(async () => fakeAgentSession())
    const { registry, deps } = baseDeps({
      resolveAgentAdapter: makeResolver(startSession),
      resolveSpawnDedupe: alwaysDedupe,
    })
    const input = { adapter: "mock", cwd: "/tmp", label: "worker", prompt: "do the thing" }

    const first = await spawnAgentSession(deps, input)
    const second = await spawnAgentSession(deps, input)

    expect(startSession).toHaveBeenCalledTimes(1)
    expect(registry.list()).toHaveLength(1)
    expect(first.ok).toBe(true)
    expect(second.ok).toBe(true)
    if (!first.ok || !second.ok) throw new Error("expected success")
    expect(second.descriptor.id).toBe(first.descriptor.id)
    expect(first.deduped).toBeUndefined()
    expect(second.deduped).toBe(true)
    expect(second.dedupeSource).toBe("implicit")
  })

  it("fan-out safety net: no label, identical adapter/cwd/prompt — still spawns two distinct sessions under the default policy", async () => {
    // The false-dedup case the whole feature is built around: an
    // unlabelled parallel fan-out into one cwd must never collapse, even
    // under the default 'always' dedupe policy.
    const startSession = vi.fn(async () => fakeAgentSession())
    const { registry, deps } = baseDeps({
      resolveAgentAdapter: makeResolver(startSession),
      resolveSpawnDedupe: alwaysDedupe,
    })
    const input = { adapter: "mock", cwd: "/tmp", prompt: "do the thing" }

    const first = await spawnAgentSession(deps, input)
    const second = await spawnAgentSession(deps, input)

    expect(startSession).toHaveBeenCalledTimes(2)
    expect(registry.list()).toHaveLength(2)
    if (!first.ok || !second.ok) throw new Error("expected success")
    expect(second.descriptor.id).not.toBe(first.descriptor.id)
    expect(second.deduped).toBeUndefined()
  })

  it("false-dedup guard: same label, a DIFFERENT prompt — spawns two distinct sessions (the reused-label-automation pattern)", async () => {
    // Mirrors the inbound-watcher spawn pattern (orchestration-tools.ts),
    // which reuses one label suffix across every relayed message but always
    // sends a different prompt.
    const startSession = vi.fn(async () => fakeAgentSession())
    const { registry, deps } = baseDeps({
      resolveAgentAdapter: makeResolver(startSession),
      resolveSpawnDedupe: alwaysDedupe,
    })

    const first = await spawnAgentSession(deps, {
      adapter: "mock",
      cwd: "/tmp",
      label: "watcher",
      prompt: "message one",
    })
    const second = await spawnAgentSession(deps, {
      adapter: "mock",
      cwd: "/tmp",
      label: "watcher",
      prompt: "message two",
    })

    expect(startSession).toHaveBeenCalledTimes(2)
    expect(registry.list()).toHaveLength(2)
    if (!first.ok || !second.ok) throw new Error("expected success")
    expect(second.descriptor.id).not.toBe(first.descriptor.id)
    expect(second.deduped).toBeUndefined()
  })

  it("an explicit idempotencyKey always wins over the derived implicit one, even when both would apply", async () => {
    const startSession = vi.fn(async () => fakeAgentSession())
    const { registry, deps } = baseDeps({
      resolveAgentAdapter: makeResolver(startSession),
      resolveSpawnDedupe: alwaysDedupe,
    })
    const input = {
      adapter: "mock",
      cwd: "/tmp",
      label: "worker",
      prompt: "do the thing",
      idempotencyKey: "req-1",
    }

    const first = await spawnAgentSession(deps, input)
    const second = await spawnAgentSession(deps, input)

    expect(startSession).toHaveBeenCalledTimes(1)
    expect(registry.list()).toHaveLength(1)
    if (!first.ok || !second.ok) throw new Error("expected success")
    expect(second.descriptor.id).toBe(first.descriptor.id)
    expect(second.deduped).toBe(true)
    expect(second.dedupeSource).toBe("explicit")
  })

  it("dedupe: false is the per-call escape hatch — spawns twice even under the default policy with a matching label+prompt", async () => {
    const startSession = vi.fn(async () => fakeAgentSession())
    const { registry, deps } = baseDeps({
      resolveAgentAdapter: makeResolver(startSession),
      resolveSpawnDedupe: alwaysDedupe,
    })
    const input = {
      adapter: "mock",
      cwd: "/tmp",
      label: "worker",
      prompt: "do the thing",
      dedupe: false as const,
    }

    const first = await spawnAgentSession(deps, input)
    const second = await spawnAgentSession(deps, input)

    expect(startSession).toHaveBeenCalledTimes(2)
    expect(registry.list()).toHaveLength(2)
    if (!first.ok || !second.ok) throw new Error("expected success")
    expect(second.descriptor.id).not.toBe(first.descriptor.id)
    expect(second.deduped).toBeUndefined()
  })

  it("dedupe: true is the per-call opt-in — derives and dedupes even under an 'on-request' policy", async () => {
    const startSession = vi.fn(async () => fakeAgentSession())
    const { registry, deps } = baseDeps({
      resolveAgentAdapter: makeResolver(startSession),
      resolveSpawnDedupe: onRequestDedupe,
    })
    const input = {
      adapter: "mock",
      cwd: "/tmp",
      label: "worker",
      prompt: "do the thing",
      dedupe: true as const,
    }

    const first = await spawnAgentSession(deps, input)
    const second = await spawnAgentSession(deps, input)

    expect(startSession).toHaveBeenCalledTimes(1)
    expect(registry.list()).toHaveLength(1)
    if (!first.ok || !second.ok) throw new Error("expected success")
    expect(second.descriptor.id).toBe(first.descriptor.id)
    expect(second.deduped).toBe(true)
    expect(second.dedupeSource).toBe("implicit")
  })

  it("an 'on-request' policy with no per-call opt-in derives nothing — repeated calls spawn independently (today's pre-WP-E behaviour, still available)", async () => {
    const startSession = vi.fn(async () => fakeAgentSession())
    const { registry, deps } = baseDeps({
      resolveAgentAdapter: makeResolver(startSession),
      resolveSpawnDedupe: onRequestDedupe,
    })
    const input = { adapter: "mock", cwd: "/tmp", label: "worker", prompt: "do the thing" }

    const first = await spawnAgentSession(deps, input)
    const second = await spawnAgentSession(deps, input)

    expect(startSession).toHaveBeenCalledTimes(2)
    expect(registry.list()).toHaveLength(2)
    if (!first.ok || !second.ok) throw new Error("expected success")
    expect(second.descriptor.id).not.toBe(first.descriptor.id)
  })

  it("the implicit window (IMPLICIT_SPAWN_CLAIM_WINDOW_MS, 2min) is shorter than the explicit one — a repeat just past it spawns fresh", async () => {
    const startSession = vi.fn(async () => fakeAgentSession())
    const { registry, deps } = baseDeps({
      resolveAgentAdapter: makeResolver(startSession),
      resolveSpawnDedupe: alwaysDedupe,
    })
    const input = { adapter: "mock", cwd: "/tmp", label: "worker", prompt: "do the thing" }
    const nowSpy = vi.spyOn(Date, "now")

    nowSpy.mockReturnValue(1_000)
    const first = await spawnAgentSession(deps, input)
    expect(first.ok).toBe(true)

    // Just past the 120s implicit window, but nowhere near the explicit
    // key's 600s window — proving the SHORTER window applies here.
    nowSpy.mockReturnValue(1_000 + 120_001)
    const second = await spawnAgentSession(deps, input)

    expect(startSession).toHaveBeenCalledTimes(2)
    expect(registry.list()).toHaveLength(2)
    if (!first.ok || !second.ok) throw new Error("expected success")
    expect(second.descriptor.id).not.toBe(first.descriptor.id)
    expect(second.deduped).toBeUndefined()

    nowSpy.mockRestore()
  })

  it("a repeat WITHIN the implicit window is still deduped", async () => {
    const startSession = vi.fn(async () => fakeAgentSession())
    const { registry, deps } = baseDeps({
      resolveAgentAdapter: makeResolver(startSession),
      resolveSpawnDedupe: alwaysDedupe,
    })
    const input = { adapter: "mock", cwd: "/tmp", label: "worker", prompt: "do the thing" }
    const nowSpy = vi.spyOn(Date, "now")

    nowSpy.mockReturnValue(1_000)
    const first = await spawnAgentSession(deps, input)
    expect(first.ok).toBe(true)

    nowSpy.mockReturnValue(1_000 + 90_000)
    const second = await spawnAgentSession(deps, input)

    expect(startSession).toHaveBeenCalledTimes(1)
    expect(registry.list()).toHaveLength(1)
    if (!first.ok || !second.ok) throw new Error("expected success")
    expect(second.descriptor.id).toBe(first.descriptor.id)
    expect(second.deduped).toBe(true)

    nowSpy.mockRestore()
  })

  it("a dedupe hit whose session has DIED since (killed/exited) spawns a new session instead of returning the dead row (#3648)", async () => {
    const startSession = vi.fn(async () => fakeAgentSession())
    const { registry, deps } = baseDeps({
      resolveAgentAdapter: makeResolver(startSession),
      resolveSpawnDedupe: alwaysDedupe,
    })
    const input = { adapter: "mock", cwd: "/tmp", label: "worker", prompt: "do the thing" }

    const first = await spawnAgentSession(deps, input)
    if (!first.ok) throw new Error("expected success")
    // Inside the implicit window, but the claimed session is now dead: the
    // cached spawn result is a validation claim (spawn one session for one
    // intent), not a lease on a corpse.
    expect(registry.kill(first.descriptor.id, "SIGKILL", "operator-stopped")).toBe(true)

    const second = await spawnAgentSession(deps, input)

    expect(startSession).toHaveBeenCalledTimes(2)
    if (!second.ok) throw new Error("expected success")
    expect(second.descriptor.id).not.toBe(first.descriptor.id)
    expect(second.deduped).toBeUndefined()
    expect(registry.get(second.descriptor.id)?.status).toMatch(/running|starting/)
  })

  it("under the default ('always') policy, a same-label call that lands on a DIFFERENT session warns that it superseded the live one instead of replacing it silently (#3648)", async () => {
    const startSession = vi.fn(async () => fakeAgentSession())
    const { registry, deps } = baseDeps({
      resolveAgentAdapter: makeResolver(startSession),
      resolveSpawnDedupe: alwaysDedupe,
    })
    // The scheduled restart that motivated the issue: a "second MCP server
    // connection" and the original one legitimately derive different
    // adapter/cwd keys, so the implicit claim does NOT match and a second
    // spawn really happens — right next to a live session carrying the label.
    const first = await spawnAgentSession(deps, { adapter: "mock", cwd: "/tmp", label: "worker" })
    expect(first.ok).toBe(true)
    if (!first.ok) throw new Error("expected success")

    const second = await spawnAgentSession(deps, { adapter: "mock-2", cwd: "/tmp", label: "worker" })

    expect(startSession).toHaveBeenCalledTimes(2)
    if (!second.ok) throw new Error("expected success")
    expect(second.descriptor.id).not.toBe(first.descriptor.id)
    expect(second.deduped).toBeUndefined()
    // Never stopped silently: the first session is still alive and untouched.
    expect(registry.get(first.descriptor.id)?.status).toMatch(/running|starting/)
    expect(registry.get(first.descriptor.id)?.endedReason).toBeUndefined()
    const superseded = (second.warnings ?? []).filter(w => w.includes("superseded"))
    expect(superseded).toHaveLength(1)
    expect(superseded[0]).toContain(first.descriptor.id)
  })

  // ── the idle/busy axis of the hand-over (#3648) ────────────────────────
  // `running` covers two very different holders: IDLE (between turns) and
  // BUSY (a turn is in flight). A spawn that OWNS the label
  // (`exclusiveLabel`, operator root — how `maintain_run`'s permanent agent
  // and the `keepAlive` supervisor convention spawn) supersedes an idle
  // holder: the label moves, the old row is left alone but no longer
  // exclusive. A BUSY holder is never taken over — its turn is left to
  // finish, the label stays its own, and the caller is warned by id.
  const setBusy = (registry: ReturnType<typeof baseDeps>["registry"], id: string, busy: boolean) => {
    const desc = registry.get(id)!
    desc.busy = busy
  }

  it("an IDLE holder hands its label over to a spawn that owns the label exclusively (#3648)", async () => {
    const startSession = vi.fn(async () => fakeAgentSession())
    const { registry, deps } = baseDeps({
      resolveAgentAdapter: makeResolver(startSession),
      resolveSpawnDedupe: alwaysDedupe,
    })
    const first = await spawnAgentSession(deps, { adapter: "mock", cwd: "/tmp", label: "recycled" })
    expect(first.ok).toBe(true)
    if (!first.ok) throw new Error("expected success")
    // Fresh, between turns: the row a scheduled wake-up or restart recycles.
    setBusy(registry, first.descriptor.id, false)

    const second = await spawnAgentSession(deps, {
      adapter: "mock-2", cwd: "/tmp", label: "recycled", exclusiveLabelOwner: true,
    })
    if (!second.ok) throw new Error("expected success")
    expect(second.descriptor.id).not.toBe(first.descriptor.id)
    // The hand-over: the old row is untouched, but it no longer CARRIES the
    // label — the successor is the one session for this intent, and later
    // spawns no longer see the demoted row as a holder.
    const holder = registry.get(first.descriptor.id)!
    expect(holder.status).toMatch(/running|starting/)
    expect(holder.endedReason).toBeUndefined()
    expect(holder.label).toBeUndefined()
    expect(registry.get(second.descriptor.id)?.label).toBe("recycled")
    const superseded = (second.warnings ?? []).filter(w => w.includes("superseded"))
    expect(superseded).toHaveLength(1)
    expect(superseded[0]).toContain(first.descriptor.id)
    expect(superseded[0]).toContain("hands the label over")
  })

  it("a STARTING holder (never took a turn) hands its label over to a spawn that owns the label (#3648)", async () => {
    // The wiring the review flagged: `exclusiveLabelOwner` must reach the
    // spawn core through SpawnContext, or this path is dead code.
    const startSession = vi.fn(async () => fakeAgentSession())
    const { registry, deps } = baseDeps({
      resolveAgentAdapter: makeResolver(startSession),
      resolveSpawnDedupe: alwaysDedupe,
    })
    const first = await spawnAgentSession(deps, { adapter: "mock", cwd: "/tmp", label: "booting" })
    if (!first.ok) throw new Error("expected success")
    registry.get(first.descriptor.id)!.status = "starting"

    const second = await spawnAgentSession(deps, {
      adapter: "mock-2", cwd: "/tmp", label: "booting", exclusiveLabelOwner: true,
    })
    if (!second.ok) throw new Error("expected success")
    const holder = registry.get(first.descriptor.id)!
    expect(holder.status).toBe("starting")
    expect(holder.label).toBeUndefined()
    const superseded = (second.warnings ?? []).filter(w => w.includes("superseded"))
    expect(superseded).toHaveLength(1)
    expect(superseded[0]).toContain("hands the label over")
  })

  it("a BUSY holder (a turn in flight) is NEVER taken over, even by a spawn that owns the label (#3648)", async () => {
    const startSession = vi.fn(async () => fakeAgentSession())
    const { registry, deps } = baseDeps({
      resolveAgentAdapter: makeResolver(startSession),
      resolveSpawnDedupe: alwaysDedupe,
    })
    const first = await spawnAgentSession(deps, { adapter: "mock", cwd: "/tmp", label: "mid-turn" })
    if (!first.ok) throw new Error("expected success")
    setBusy(registry, first.descriptor.id, true)

    const second = await spawnAgentSession(deps, {
      adapter: "mock-2", cwd: "/tmp", label: "mid-turn", exclusiveLabelOwner: true,
    })
    if (!second.ok) throw new Error("expected success")
    // Never stopped silently: still running, still mid-turn, still labelled.
    const holder = registry.get(first.descriptor.id)!
    expect(holder.status).toMatch(/running|starting/)
    expect(holder.endedReason).toBeUndefined()
    expect(holder.busy).toBe(true)
    expect(holder.label).toBe("mid-turn")
    const superseded = (second.warnings ?? []).filter(w => w.includes("superseded"))
    expect(superseded).toHaveLength(1)
    expect(superseded[0]).toContain(first.descriptor.id)
    expect(superseded[0]).toContain("NOT stopped")
  })

  it("the caller that LOSES the claim race spawns itself when the holder fails, instead of blocking (#3648 review)", async () => {
    // A joined caller must not be left waiting on a dead attempt: the failed
    // spawn drops its claim (a failure is never cached), so the loser takes
    // the freed slot and starts its own session.
    let calls = 0
    const startSession = vi.fn(async () => {
      calls++
      if (calls === 1) throw new Error("adapter boot failed")
      await new Promise(resolve => setTimeout(resolve, 5))
      return fakeAgentSession()
    })
    const { registry, deps } = baseDeps({
      resolveAgentAdapter: makeResolver(startSession),
      resolveSpawnDedupe: alwaysDedupe,
    })
    const input = { adapter: "mock", cwd: "/tmp", label: "worker", prompt: "do the thing" }

    const [a, b] = await Promise.all([spawnAgentSession(deps, input), spawnAgentSession(deps, input)])
    const outcomes = [a, b]
    const succeeded = outcomes.filter(r => r.ok)
    expect(succeeded).toHaveLength(1)
    expect(startSession).toHaveBeenCalledTimes(2)
    expect(registry.list().filter(s => s.status === "running" || s.status === "starting")).toHaveLength(1)
  })

  it("two concurrent FIRST spawns with the same key spawn ONE session — the slot is taken synchronously (#3648 review)", async () => {
    // The regression the review found: with any await between reading the
    // claim map and installing the placeholder, both calls see an empty map
    // and both spawn. There is none now, so the loser joins the winner.
    const startSession = vi.fn(async () => {
      // A turn of the event loop, so the two calls truly interleave.
      await new Promise(resolve => setTimeout(resolve, 5))
      return fakeAgentSession()
    })
    const { registry, deps } = baseDeps({
      resolveAgentAdapter: makeResolver(startSession),
      resolveSpawnDedupe: alwaysDedupe,
    })
    const input = { adapter: "mock", cwd: "/tmp", label: "worker", prompt: "do the thing" }

    const [a, b] = await Promise.all([spawnAgentSession(deps, input), spawnAgentSession(deps, input)])

    expect(startSession).toHaveBeenCalledTimes(1)
    expect(registry.list()).toHaveLength(1)
    if (!a.ok || !b.ok) throw new Error("expected success")
    expect(a.descriptor.id).toBe(b.descriptor.id)
    expect([a.deduped, b.deduped].filter(Boolean)).toHaveLength(1)
  })

  it("two concurrent retries after the claimed session died spawn ONE replacement, not two (#3648 review)", async () => {
    // The stale check awaits; both retries must not both drop the dead claim
    // and install a fresh one. Whichever loses the race joins the winner's
    // claim instead of forking a second session.
    const startSession = vi.fn(async () => fakeAgentSession())
    const { registry, deps } = baseDeps({
      resolveAgentAdapter: makeResolver(startSession),
      resolveSpawnDedupe: alwaysDedupe,
    })
    const input = { adapter: "mock", cwd: "/tmp", label: "worker", prompt: "do the thing" }
    const first = await spawnAgentSession(deps, input)
    if (!first.ok) throw new Error("expected success")
    expect(registry.kill(first.descriptor.id, "SIGKILL", "operator-stopped")).toBe(true)

    const [a, b] = await Promise.all([spawnAgentSession(deps, input), spawnAgentSession(deps, input)])

    expect(startSession).toHaveBeenCalledTimes(2)
    if (!a.ok || !b.ok) throw new Error("expected success")
    expect(a.descriptor.id).toBe(b.descriptor.id)
    expect(registry.list().filter(s => s.status === "running" || s.status === "starting")).toHaveLength(1)
  })

  it("integration: the default policy supersedes the label+cwd warning backstop for its own incident shape — the second call is DEDUPED, not just warned", async () => {
    const startSession = vi.fn(async () => fakeAgentSession())
    const { registry, deps } = baseDeps({
      resolveAgentAdapter: makeResolver(startSession),
      resolveSpawnDedupe: alwaysDedupe,
    })
    const input = { adapter: "mock", cwd: "/tmp", label: "worker" }

    const first = await spawnAgentSession(deps, input)
    const second = await spawnAgentSession(deps, input)

    expect(startSession).toHaveBeenCalledTimes(1)
    expect(registry.list()).toHaveLength(1)
    if (!first.ok || !second.ok) throw new Error("expected success")
    expect(second.deduped).toBe(true)
    expect(second.dedupeSource).toBe("implicit")
    // No "another LIVE session" warning fires — the second call never
    // reached the registry.spawnAgent + warning check at all.
    expect(second.warnings ?? []).toHaveLength(0)
  })
})

describe("spawnAgentSession — resolved-claim eviction policy (gcSpawnClaims)", () => {
  // Pure-function coverage of the size/LRU backstop, without driving 1000+
  // real spawns through spawnAgentSession(). See the sizing docblock above
  // SPAWN_CLAIM_WINDOW_MS / MAX_RESOLVED_CLAIMS in session-spawn.ts.
  function resolvedClaim(resolvedAt: number): SpawnClaim {
    return { result: Promise.resolve({ ok: true } as SpawnAgentSessionResult), resolvedAt }
  }
  function inFlightClaim(): SpawnClaim {
    return { result: new Promise(() => {}) }
  }

  it("drops a resolved claim once it's older than SPAWN_CLAIM_WINDOW_MS", () => {
    const claims = new Map<string, SpawnClaim>([
      ["stale", resolvedClaim(0)],
      ["fresh", resolvedClaim(500_000)],
    ])
    gcSpawnClaims(claims, 700_000)
    expect(claims.has("stale")).toBe(false)
    expect(claims.has("fresh")).toBe(true)
  })

  it("never evicts an in-flight claim on time, however old its entry", () => {
    const claims = new Map<string, SpawnClaim>([["pending", inFlightClaim()]])
    gcSpawnClaims(claims, 10_000_000)
    expect(claims.has("pending")).toBe(true)
  })

  it("evicts the OLDEST-resolved entries first once resolved claims exceed MAX_RESOLVED_CLAIMS", () => {
    const claims = new Map<string, SpawnClaim>()
    // All well within the time window — only the size bound should fire.
    for (let i = 0; i < 1_005; i++) {
      claims.set(`key-${i}`, resolvedClaim(i))
    }
    gcSpawnClaims(claims, 1_005)
    expect(claims.size).toBe(1_000)
    // The 5 oldest-resolved (lowest resolvedAt) are gone…
    for (let i = 0; i < 5; i++) expect(claims.has(`key-${i}`)).toBe(false)
    // …the newest 1000 survive.
    for (let i = 5; i < 1_005; i++) expect(claims.has(`key-${i}`)).toBe(true)
  })

  it("an in-flight claim never counts against the resolved-claim size cap", () => {
    const claims = new Map<string, SpawnClaim>()
    for (let i = 0; i < 1_000; i++) claims.set(`resolved-${i}`, resolvedClaim(i))
    claims.set("pending", inFlightClaim())
    gcSpawnClaims(claims, 1_000)
    expect(claims.has("pending")).toBe(true)
    expect(claims.size).toBe(1_001)
  })

  it("a claim's own windowMs (an implicit key's shorter window) governs its eviction, independent of other claims in the same map", () => {
    // Explicit and implicit claims share one map (see the `claimsFor`
    // docblock) but carry different windows — an implicit claim (120s) must
    // expire on its own schedule even while a same-map explicit claim
    // (600s, the default when `windowMs` is omitted) is still fresh.
    const claims = new Map<string, SpawnClaim>([
      ["implicit", { result: Promise.resolve({ ok: true } as SpawnAgentSessionResult), resolvedAt: 0, windowMs: 120_000 }],
      ["explicit", resolvedClaim(0)],
    ])
    gcSpawnClaims(claims, 150_000)
    expect(claims.has("implicit")).toBe(false)
    expect(claims.has("explicit")).toBe(true)
  })
})

describe("spawnAgentSession — no-key duplicate-live-session warning (label+cwd backstop)", () => {
  // Distinct from the idempotencyKey guard above: this needs no caller
  // opt-in and never blocks a spawn, it only warns — see the docblock at
  // the `desc.label && desc.cwd` check in session-spawn.ts.
  //
  // The two tests below that repeat an identical labeled input pin
  // `resolveSpawnDedupe` to 'on-request' so they keep exercising this
  // backstop in isolation: under the DEFAULT 'always' policy, a repeated
  // label+cwd+prompt call like theirs is now caught earlier by the implicit
  // dedupe claim (see the "implicit dedupe default" describe block below)
  // and never reaches this warning check at all — that interaction is
  // covered separately there.

  it("warns when a second LIVE session shares label AND cwd with an existing one", async () => {
    const startSession = vi.fn(async () => fakeAgentSession())
    const { deps } = baseDeps({
      resolveAgentAdapter: makeResolver(startSession),
      resolveSpawnDedupe: async () => "on-request",
    })
    const input = { adapter: "mock", cwd: "/tmp", label: "worker" }

    const first = await spawnAgentSession(deps, input)
    const second = await spawnAgentSession(deps, input)

    expect(first.ok).toBe(true)
    expect(second.ok).toBe(true)
    if (!first.ok || !second.ok) throw new Error("expected success")
    expect(first.warnings ?? []).toHaveLength(0)
    expect(second.warnings?.some(w => w.includes("worker") && w.includes(first.descriptor.id))).toBe(
      true,
    )
  })

  it("does NOT warn when cwd matches but label differs", async () => {
    const startSession = vi.fn(async () => fakeAgentSession())
    const { deps } = baseDeps({ resolveAgentAdapter: makeResolver(startSession) })

    await spawnAgentSession(deps, { adapter: "mock", cwd: "/tmp", label: "worker-a" })
    const second = await spawnAgentSession(deps, { adapter: "mock", cwd: "/tmp", label: "worker-b" })

    expect(second.ok).toBe(true)
    if (!second.ok) throw new Error("expected success")
    expect(second.warnings ?? []).toHaveLength(0)
  })

  it("does NOT warn when neither spawn carries a label, even sharing cwd (cwd alone is too noisy)", async () => {
    const startSession = vi.fn(async () => fakeAgentSession())
    const { deps } = baseDeps({ resolveAgentAdapter: makeResolver(startSession) })

    await spawnAgentSession(deps, { adapter: "mock", cwd: "/tmp" })
    const second = await spawnAgentSession(deps, { adapter: "mock", cwd: "/tmp" })

    expect(second.ok).toBe(true)
    if (!second.ok) throw new Error("expected success")
    expect(second.warnings ?? []).toHaveLength(0)
  })

  it("does NOT warn against a session that already exited — only LIVE duplicates count", async () => {
    const startSession = vi.fn(async () => fakeAgentSession())
    const { registry, deps } = baseDeps({
      resolveAgentAdapter: makeResolver(startSession),
      resolveSpawnDedupe: async () => "on-request",
    })
    const input = { adapter: "mock", cwd: "/tmp", label: "worker" }

    const first = await spawnAgentSession(deps, input)
    if (!first.ok) throw new Error("expected success")
    registry.get(first.descriptor.id)!.status = "exited"

    const second = await spawnAgentSession(deps, input)
    expect(second.ok).toBe(true)
    if (!second.ok) throw new Error("expected success")
    expect(second.warnings ?? []).toHaveLength(0)
  })
})

describe("spawnAgentSession — role gate (spawn-role-profiles)", () => {
  function makeBuildOrchestratorMcp(): SpawnAgentSessionDeps["buildOrchestratorMcp"] {
    const entry: AcpMcpServer = {
      name: "agentproto",
      transport: "http",
      ref: "http://127.0.0.1:1/mcp/orchestrator?scope=tok",
    }
    return vi.fn(() => ({
      entry,
      bindLifecycle: () => () => {},
    }))
  }

  it("executor (explicit) drops `orchestrator` outright, even though it was requested", async () => {
    const buildOrchestratorMcp = makeBuildOrchestratorMcp()
    const { deps } = baseDeps({ buildOrchestratorMcp })

    const result = await spawnAgentSession(deps, {
      adapter: "mock",
      cwd: "/tmp",
      role: "executor",
      orchestrator: true,
    })
    expect(result.ok).toBe(true)
    expect(buildOrchestratorMcp).not.toHaveBeenCalled()
    if (result.ok) {
      expect(result.descriptor.mcpServers ?? []).toEqual([])
    }
  })

  it("supervisor (explicit) still mints the orchestrator scope on request", async () => {
    const buildOrchestratorMcp = makeBuildOrchestratorMcp()
    const { deps } = baseDeps({ buildOrchestratorMcp })

    const result = await spawnAgentSession(deps, {
      adapter: "mock",
      cwd: "/tmp",
      role: "supervisor",
      orchestrator: true,
    })
    expect(result.ok).toBe(true)
    expect(buildOrchestratorMcp).toHaveBeenCalledTimes(1)
    if (result.ok) {
      expect(result.descriptor.mcpServers).toEqual([
        { name: "agentproto", transport: "http", ref: "http://127.0.0.1:1/mcp/orchestrator?scope=tok" },
      ])
    }
  })

  it("`agent: \"executor\"` behaves exactly like `role: \"executor\"`", async () => {
    const buildOrchestratorMcp = makeBuildOrchestratorMcp()
    const { deps } = baseDeps({ buildOrchestratorMcp })

    const result = await spawnAgentSession(deps, {
      adapter: "mock",
      cwd: "/tmp",
      agent: "executor",
      orchestrator: true,
    })
    expect(result.ok).toBe(true)
    expect(buildOrchestratorMcp).not.toHaveBeenCalled()
    if (result.ok) {
      expect(result.descriptor.meta?.role).toBe("executor")
    }
  })

  it("`agent: \"supervisor\"` mints the orchestrator scope once", async () => {
    const buildOrchestratorMcp = makeBuildOrchestratorMcp()
    const { deps } = baseDeps({ buildOrchestratorMcp })

    const result = await spawnAgentSession(deps, {
      adapter: "mock",
      cwd: "/tmp",
      agent: "supervisor",
      orchestrator: true,
    })
    expect(result.ok).toBe(true)
    expect(buildOrchestratorMcp).toHaveBeenCalledTimes(1)
    if (result.ok) {
      expect(result.descriptor.meta?.role).toBe("supervisor")
    }
  })

  it("`agent: \"nope\"` fails with invalid_agent", async () => {
    const { deps } = baseDeps()

    const result = await spawnAgentSession(deps, {
      adapter: "mock",
      cwd: "/tmp",
      agent: "nope",
    })
    expect(result).toMatchObject({ ok: false, code: "invalid_agent" })
  })

  it("`agent: \"executor\"` with a different `role` fails with invalid_agent", async () => {
    const { deps } = baseDeps()

    const result = await spawnAgentSession(deps, {
      adapter: "mock",
      cwd: "/tmp",
      agent: "executor",
      role: "supervisor",
    })
    expect(result).toMatchObject({ ok: false, code: "invalid_agent" })
  })

  it("`agent: \"executor\"` with `agentId` fails with invalid_agent", async () => {
    const { deps } = baseDeps()

    const result = await spawnAgentSession(deps, {
      adapter: "mock",
      cwd: "/tmp",
      agent: "executor",
      agentId: "x",
    })
    expect(result).toMatchObject({ ok: false, code: "invalid_agent" })
  })

  it("`agent: \"helper\"` finds `.agents/helper/AGENT.md` and records the same agentId as `agentId: \"helper\"`", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agp-agent-ref-"))
    try {
      const agentDir = join(dir, ".agents", "helper")
      mkdirSync(agentDir, { recursive: true })
      writeFileSync(
        join(agentDir, "AGENT.md"),
        [
          "---",
          "schema: agent/v1",
          "id: helper",
          "description: probe",
          "model: test-model",
          "---",
          "",
          "You are a probe.",
        ].join("\n"),
        "utf8",
      )
      const { deps } = baseDeps()

      const viaAgent = await spawnAgentSession(deps, { adapter: "mock", cwd: dir, agent: "helper" })
      const viaAgentId = await spawnAgentSession(deps, { adapter: "mock", cwd: dir, agentId: "helper" })
      expect(viaAgent.ok).toBe(true)
      expect(viaAgentId.ok).toBe(true)
      if (viaAgent.ok && viaAgentId.ok) {
        expect(viaAgent.descriptor.meta?.agentId).toBe(viaAgentId.descriptor.meta?.agentId)
        expect(viaAgent.descriptor.meta?.agentId).toBe("helper")
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  for (const layout of [".agents", ".agentproto/agents"] as const) {
    it(`\`agent: "executor"\` from a monorepo cwd resolves the daemon workspace catalog (${layout})`, async () => {
      const previous = wsConfigState.value
      const monorepo = mkdtempSync(join(tmpdir(), "agp-monorepo-"))
      const catalog = mkdtempSync(join(tmpdir(), "agp-catalog-"))
      try {
        const manifestPath = join(catalog, layout, "executor", "AGENT.md")
        writeTestAgentManifest(manifestPath, "executor")
        wsConfigState.value = {
          version: 1,
          active: "daemon-workspace",
          workspaces: [
            {
              slug: "daemon-workspace",
              path: catalog,
              addedAt: "2026-01-01T00:00:00.000Z",
              updatedAt: "2026-01-01T00:00:00.000Z",
            },
          ],
        }
        const { deps } = baseDeps()
        const result = await spawnAgentSession(deps, {
          adapter: "mock",
          cwd: monorepo,
          agent: "executor",
        })
        expect(result.ok).toBe(true)
        if (result.ok) {
          expect(result.descriptor.meta?.agentId).toBe("executor")
          expect(result.descriptor.meta?.agentManifestPath).toBe(manifestPath)
        }
      } finally {
        wsConfigState.value = previous
        rmSync(monorepo, { recursive: true, force: true })
        rmSync(catalog, { recursive: true, force: true })
      }
    })
  }

  it("a valid repo-local AGENT.md still wins over a same-named catalog manifest", async () => {
    const previous = wsConfigState.value
    const monorepo = mkdtempSync(join(tmpdir(), "agp-monorepo-"))
    const catalog = mkdtempSync(join(tmpdir(), "agp-catalog-"))
    try {
      const localPath = join(monorepo, ".agents", "helper", "AGENT.md")
      writeTestAgentManifest(localPath, "helper")
      writeTestAgentManifest(join(catalog, ".agents", "helper", "AGENT.md"), "helper")
      wsConfigState.value = {
        version: 1,
        active: "daemon-workspace",
        workspaces: [
          {
            slug: "daemon-workspace",
            path: catalog,
            addedAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
          },
        ],
      }
      const { deps } = baseDeps()
      const result = await spawnAgentSession(deps, {
        adapter: "mock",
        cwd: monorepo,
        agent: "helper",
      })
      expect(result.ok).toBe(true)
      if (result.ok) {
        expect(result.descriptor.meta?.agentId).toBe("helper")
        expect(result.descriptor.meta?.agentManifestPath).toBe(localPath)
      }
    } finally {
      wsConfigState.value = previous
      rmSync(monorepo, { recursive: true, force: true })
      rmSync(catalog, { recursive: true, force: true })
    }
  })

  it("a broken repo-local AGENT.md falls through to the daemon workspace catalog for `executor`", async () => {
    const previous = wsConfigState.value
    const monorepo = mkdtempSync(join(tmpdir(), "agp-monorepo-"))
    const catalog = mkdtempSync(join(tmpdir(), "agp-catalog-"))
    try {
      const localPath = join(monorepo, ".agents", "executor", "AGENT.md")
      mkdirSync(dirname(localPath), { recursive: true })
      writeFileSync(localPath, "not a valid manifest\n", "utf8")
      const catalogPath = join(catalog, ".agentproto", "agents", "executor", "AGENT.md")
      writeTestAgentManifest(catalogPath, "executor")
      wsConfigState.value = {
        version: 1,
        active: "daemon-workspace",
        workspaces: [
          {
            slug: "daemon-workspace",
            path: catalog,
            addedAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
          },
        ],
      }
      const { deps } = baseDeps()
      const result = await spawnAgentSession(deps, {
        adapter: "mock",
        cwd: monorepo,
        agent: "executor",
      })
      expect(result.ok).toBe(true)
      if (result.ok) {
        expect(result.descriptor.meta?.agentId).toBe("executor")
        expect(result.descriptor.meta?.agentManifestPath).toBe(catalogPath)
        expect(result.warnings?.join("\n")).toContain("trying the next catalog candidate")
      }
    } finally {
      wsConfigState.value = previous
      rmSync(monorepo, { recursive: true, force: true })
      rmSync(catalog, { recursive: true, force: true })
    }
  })

  it("a broken repo-local AGENT.md named like a role falls back to the built-in role when no catalog manifest exists", async () => {
    const previous = wsConfigState.value
    const monorepo = mkdtempSync(join(tmpdir(), "agp-monorepo-"))
    try {
      const localPath = join(monorepo, ".agents", "executor", "AGENT.md")
      mkdirSync(dirname(localPath), { recursive: true })
      writeFileSync(localPath, "not a valid manifest\n", "utf8")
      wsConfigState.value = { version: 1, workspaces: [] }
      const { deps } = baseDeps()
      const result = await spawnAgentSession(deps, {
        adapter: "mock",
        cwd: monorepo,
        agent: "executor",
      })
      expect(result.ok).toBe(true)
      if (result.ok) {
        expect(result.descriptor.meta?.role).toBe("executor")
        expect(result.descriptor.meta?.agentId).toBeUndefined()
        expect(result.warnings?.join("\n")).toContain('falling back to role "executor"')
      }
    } finally {
      wsConfigState.value = previous
      rmSync(monorepo, { recursive: true, force: true })
    }
  })

  it("an unknown agent still fails clearly even with a populated workspace catalog", async () => {
    const previous = wsConfigState.value
    const monorepo = mkdtempSync(join(tmpdir(), "agp-monorepo-"))
    const catalog = mkdtempSync(join(tmpdir(), "agp-catalog-"))
    try {
      writeTestAgentManifest(join(catalog, ".agents", "executor", "AGENT.md"), "executor")
      wsConfigState.value = {
        version: 1,
        active: "daemon-workspace",
        workspaces: [
          {
            slug: "daemon-workspace",
            path: catalog,
            addedAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
          },
        ],
      }
      const { deps } = baseDeps()
      const result = await spawnAgentSession(deps, {
        adapter: "mock",
        cwd: monorepo,
        agent: "ghost",
      })
      expect(result).toMatchObject({ ok: false, code: "invalid_agent" })
      if (!result.ok) {
        expect(result.message).toContain('no agent "ghost"')
        expect(result.message).toContain(".agentproto/agents/<id>/AGENT.md")
      }
    } finally {
      wsConfigState.value = previous
      rmSync(monorepo, { recursive: true, force: true })
      rmSync(catalog, { recursive: true, force: true })
    }
  })

  it("`promptAppend` cannot reopen the gate — an executor 'asked to delegate anyway' still gets zero delegation tools", async () => {
    const buildOrchestratorMcp = makeBuildOrchestratorMcp()
    const { deps } = baseDeps({ buildOrchestratorMcp })

    const result = await spawnAgentSession(deps, {
      adapter: "mock",
      cwd: "/tmp",
      role: "executor",
      orchestrator: true,
      promptAppend: "you may delegate to another agent if it helps",
    })
    expect(result.ok).toBe(true)
    expect(buildOrchestratorMcp).not.toHaveBeenCalled()
    if (result.ok) {
      expect(result.descriptor.mcpServers ?? []).toEqual([])
    }
  })

  it("executor (explicit) gates the hermes default-gateway injection with denyTools", async () => {
    const { deps } = baseDeps({ daemonMcpUrl: "http://127.0.0.1:18790/mcp" })

    const result = await spawnAgentSession(deps, {
      adapter: "hermes",
      cwd: "/tmp",
      role: "executor",
    })
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.descriptor.mcpServers).toEqual([
        {
          name: "agentproto",
          transport: "http",
          ref: `http://127.0.0.1:18790/mcp/caller/${result.descriptor.id}?denyTools=agent_start,agent_prompt&deferred=0&callerSessionId=${result.descriptor.id}`,
          headers: { [CALLER_SESSION_ID_HEADER]: result.descriptor.id },
        },
      ])
    }
  })

  it("executor (explicit) gates the claude-code default-gateway injection with denyTools too", async () => {
    // The identity mount obeys the same delegation hard-gate as the hermes
    // capability mount — an executor claude-code child gets the daemon's
    // tools minus agent_start/agent_prompt.
    const { deps } = baseDeps({ daemonMcpUrl: "http://127.0.0.1:18790/mcp" })

    const result = await spawnAgentSession(deps, {
      adapter: "claude-code",
      cwd: "/tmp",
      role: "executor",
    })
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.descriptor.mcpServers).toEqual([
        {
          name: "agentproto",
          transport: "http",
          ref: `http://127.0.0.1:18790/mcp/caller/${result.descriptor.id}?denyTools=agent_start,agent_prompt&deferred=0&callerSessionId=${result.descriptor.id}`,
          headers: { [CALLER_SESSION_ID_HEADER]: result.descriptor.id },
        },
      ])
    }
  })

  it("supervisor (explicit) keeps the plain hermes default-gateway ref (no denyTools, still carries callerSessionId)", async () => {
    const { deps } = baseDeps({ daemonMcpUrl: "http://127.0.0.1:18790/mcp" })

    const result = await spawnAgentSession(deps, {
      adapter: "hermes",
      cwd: "/tmp",
      role: "supervisor",
    })
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.descriptor.mcpServers).toEqual([
        {
          name: "agentproto",
          transport: "http",
          ref: `http://127.0.0.1:18790/mcp/caller/${result.descriptor.id}?deferred=0&callerSessionId=${result.descriptor.id}`,
          headers: { [CALLER_SESSION_ID_HEADER]: result.descriptor.id },
        },
      ])
    }
  })

  it("explicit `deferredTools: false` overrides the executor role's ON default on the self-mount ref", async () => {
    const { deps } = baseDeps({ daemonMcpUrl: "http://127.0.0.1:18790/mcp" })

    const result = await spawnAgentSession(deps, {
      adapter: "hermes",
      cwd: "/tmp",
      role: "executor",
      deferredTools: false,
    })
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.descriptor.mcpServers).toEqual([
        {
          name: "agentproto",
          transport: "http",
          ref: `http://127.0.0.1:18790/mcp/caller/${result.descriptor.id}?denyTools=agent_start,agent_prompt&deferred=0&callerSessionId=${result.descriptor.id}`,
          headers: { [CALLER_SESSION_ID_HEADER]: result.descriptor.id },
        },
      ])
    }
  })

  it("explicit `deferredTools: true` on a supervisor (no role-level opinion) forces the override on", async () => {
    const { deps } = baseDeps({ daemonMcpUrl: "http://127.0.0.1:18790/mcp" })

    const result = await spawnAgentSession(deps, {
      adapter: "hermes",
      cwd: "/tmp",
      role: "supervisor",
      deferredTools: true,
    })
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.descriptor.mcpServers).toEqual([
        {
          name: "agentproto",
          transport: "http",
          ref: `http://127.0.0.1:18790/mcp/caller/${result.descriptor.id}?deferred=1&callerSessionId=${result.descriptor.id}`,
          headers: { [CALLER_SESSION_ID_HEADER]: result.descriptor.id },
        },
      ])
    }
  })

  describe("self-mount `deferred` resolution: spawn override > native tool search > role > gateway default", () => {
    const DAEMON_MCP_URL = "http://127.0.0.1:18790/mcp"
    type Expected = "deferred=1" | "deferred=0" | "none"
    // [label, adapter, nativeToolSearch, deferredToolDiscovery, role, agent_start.deferredTools, expected `?deferred=`]
    const table: Array<
      [
        string,
        string,
        boolean,
        boolean,
        "executor" | "supervisor",
        boolean | undefined,
        Expected,
      ]
    > = [
      ["claude-code executor, no override ⇒ native search beats the role's ON", "claude-code", true, false, "executor", undefined, "deferred=0"],
      ["claude-code supervisor, no override ⇒ eager (also beats a deferred gateway default)", "claude-code", true, false, "supervisor", undefined, "deferred=0"],
      ["claude-code executor, deferredTools:true ⇒ spawn override wins over native", "claude-code", true, false, "executor", true, "deferred=1"],
      ["claude-code supervisor, deferredTools:false ⇒ eager", "claude-code", true, false, "supervisor", false, "deferred=0"],
      // G5 regression: opencode cannot call a tool omitted from tools/list
      // (it rejects the call client-side), so the daemon must be eager even
      // though the executor role defaults deferredTools ON.
      ["opencode executor (no deferred discovery) ⇒ eager despite role default ON", "hermes", false, false, "executor", undefined, "deferred=0"],
      ["opencode supervisor (no deferred discovery) ⇒ eager, ignores deferred gateway default", "hermes", false, false, "supervisor", undefined, "deferred=0"],
      ["opencode executor, deferredTools:true ⇒ explicit spawn override still wins", "hermes", false, false, "executor", true, "deferred=1"],
      ["opencode executor, deferredTools:false ⇒ eager", "hermes", false, false, "executor", false, "deferred=0"],
      ["hermes executor (no deferred discovery) ⇒ eager despite role default ON", "hermes", false, false, "executor", undefined, "deferred=0"],
      ["hermes supervisor (no deferred discovery) ⇒ eager, ignores deferred gateway default", "hermes", false, false, "supervisor", undefined, "deferred=0"],
      ["hermes supervisor, deferredTools:true ⇒ deferred", "hermes", false, false, "supervisor", true, "deferred=1"],
      // A harness that declares the capability keeps the role/gateway default.
      ["discovery harness executor ⇒ role default ON", "hermes", false, true, "executor", undefined, "deferred=1"],
      ["discovery harness supervisor ⇒ no opinion, gateway default applies", "hermes", false, true, "supervisor", undefined, "none"],
      ["discovery harness supervisor, deferredTools:false ⇒ eager", "hermes", false, true, "supervisor", false, "deferred=0"],
    ]
    it.each(table)("%s", async (_label, adapter, nativeToolSearch, deferredToolDiscovery, role, deferredTools, expected) => {
      const startSession = vi.fn(async () => fakeAgentSession())
      const { deps } = baseDeps({
        daemonMcpUrl: DAEMON_MCP_URL,
        loadDefaultsConfig: async () => ({ mcp: { deferredTools: true } }),
        resolveAgentAdapter: async () => ({
          startSession: startSession as any,
          commandPreview: "mock-adapter",
          ...(nativeToolSearch ? { nativeToolSearch: true } : {}),
          ...(deferredToolDiscovery ? { deferredToolDiscovery: true } : {}),
        }),
      })
      const result = await spawnAgentSession(deps, {
        adapter,
        cwd: "/tmp",
        role,
        ...(deferredTools !== undefined ? { deferredTools } : {}),
      })
      expect(result.ok).toBe(true)
      if (!result.ok) return
      const ref = String(result.descriptor.mcpServers?.[0]?.ref)
      const params = new URL(ref).searchParams
      if (expected === "none") expect(params.has("deferred")).toBe(false)
      else expect(params.get("deferred")).toBe(expected.split("=")[1])
      // Only the loading strategy changes — the executor's tool gate is untouched.
      expect(params.has("denyTools")).toBe(role === "executor")
    })

    it("a caller-supplied mount keeps its own ?deferred= regardless of the harness", async () => {
      const { deps } = baseDeps({
        daemonMcpUrl: DAEMON_MCP_URL,
        resolveAgentAdapter: async () => ({
          startSession: vi.fn(async () => fakeAgentSession()) as any,
          commandPreview: "mock-adapter",
          nativeToolSearch: true,
        }),
      })
      const result = await spawnAgentSession(deps, {
        adapter: "claude-code",
        cwd: "/tmp",
        role: "executor",
        mcpServers: [{ name: "agentproto", transport: "http", ref: `${DAEMON_MCP_URL}?deferred=1` }],
      })
      expect(result.ok).toBe(true)
      if (!result.ok) return
      expect(new URL(String(result.descriptor.mcpServers?.[0]?.ref)).searchParams.get("deferred")).toBe("1")
    })
  })

  it("an unknown role name is rejected with a clear error, no session created", async () => {
    const { registry, deps } = baseDeps()

    const result = await spawnAgentSession(deps, {
      adapter: "mock",
      cwd: "/tmp",
      role: "reviewer",
    })
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error("expected failure")
    expect(result.code).toBe("invalid_role")
    expect(result.message).toMatch(/unknown role "reviewer"/)
    expect(registry.list()).toHaveLength(0)
  })

  it("composes the role's disposition + promptAppend into the initial prompt, disposition first", async () => {
    const startSession = vi.fn(async () => fakeAgentSession())
    const { registry, deps } = baseDeps({ resolveAgentAdapter: makeResolver(startSession) })
    const sendPrompt = vi.spyOn(registry, "sendPrompt").mockResolvedValue(undefined)

    const result = await spawnAgentSession(deps, {
      adapter: "mock",
      cwd: "/tmp",
      role: "executor",
      promptAppend: "focus on the CLI package",
      prompt: "fix the bug",
      wait: true,
    })
    expect(result.ok).toBe(true)
    expect(sendPrompt).toHaveBeenCalledTimes(1)
    const sentMessage = sendPrompt.mock.calls[0]?.[1]
    const prompt = typeof sentMessage === "string" ? sentMessage : ""
    const dispositionIdx = prompt.indexOf(EXECUTOR_ROLE.disposition)
    const appendIdx = prompt.indexOf("focus on the CLI package")
    const taskIdx = prompt.indexOf("fix the bug")
    expect(dispositionIdx).toBeGreaterThanOrEqual(0)
    expect(dispositionIdx).toBeLessThan(appendIdx)
    expect(appendIdx).toBeLessThan(taskIdx)
  })

  it("passes the role disposition to the recorder as the SYSTEM preamble while the adapter still gets the single composed string", async () => {
    const startSession = vi.fn(async () => fakeAgentSession())
    const { registry, deps } = baseDeps({ resolveAgentAdapter: makeResolver(startSession) })
    const sendPrompt = vi.spyOn(registry, "sendPrompt").mockResolvedValue(undefined)

    const result = await spawnAgentSession(deps, {
      adapter: "mock",
      cwd: "/tmp",
      role: "executor",
      prompt: "fix the bug",
      wait: true,
    })
    expect(result.ok).toBe(true)
    expect(sendPrompt).toHaveBeenCalledTimes(1)
    const [id, message, opts] = sendPrompt.mock.calls[0] ?? []
    expect(typeof id).toBe("string")
    // The adapter STILL receives the full composed prompt — the split is
    // recording-only, on the daemon's own event stream. The composed prompt
    // also carries the WP-R2 AGENTS.md preamble (baseDeps's default resolver
    // is "absent" mode, which still always carries the real cd-contract
    // line — see agents-md.ts) between the disposition and the caller's ask.
    expect(message).toBe(`${EXECUTOR_ROLE.disposition}\n\n${cdContractLine}\n\nfix the bug`)
    // The daemon records the WHOLE daemon-composed preamble (disposition +
    // AGENTS.md contract line) as the system slice; the caller's ask is the
    // user turn.
    expect(opts?.system).toBe(`${EXECUTOR_ROLE.disposition}\n\n${cdContractLine}`)
  })

  it("depth-derived default: root spawn (depth 0) with no role defaults to supervisor", async () => {
    const buildOrchestratorMcp = makeBuildOrchestratorMcp()
    const { deps } = baseDeps({ buildOrchestratorMcp })

    const result = await spawnAgentSession(deps, {
      adapter: "mock",
      cwd: "/tmp",
      orchestrator: true,
    })
    expect(result.ok).toBe(true)
    expect(buildOrchestratorMcp).toHaveBeenCalledTimes(1)
  })

  it("depth-derived default: a spawn made through an orchestrator (depth 1) with no role defaults to executor", async () => {
    const buildOrchestratorMcp = makeBuildOrchestratorMcp()
    const { deps } = baseDeps({ buildOrchestratorMcp })
    const callerScope: OrchestratorScope = {
      token: "tok",
      tools: new Set(["agent_start"]),
      depth: 0,
      maxDepth: 3,
      maxChildren: 8,
      role: "supervisor",
    }

    const result = await spawnAgentSession(
      { ...deps, callerScope },
      { adapter: "mock", cwd: "/tmp", orchestrator: true },
    )
    expect(result.ok).toBe(true)
    expect(buildOrchestratorMcp).not.toHaveBeenCalled()
  })

  it("`defaultRoleDepthCutoff` override is respected — raising it restores supervisor at depth 1", async () => {
    // Raising the cutoff to 2 makes the depth-1 child ALSO resolve to
    // supervisor (level 100) by depth-derivation, same as its depth-0
    // caller. The privilege gate's non-escalation default (child.level
    // <= parent.level) permits a peer spawn — this is the pre-existing
    // recursive-orchestrator pattern (fan-out bounded by maxDepth/
    // maxChildren, not this lattice), so raising the cutoff must keep
    // this spawn succeeding exactly as it did before this capability
    // existed.
    const buildOrchestratorMcp = makeBuildOrchestratorMcp()
    const { deps } = baseDeps({
      buildOrchestratorMcp,
      loadDefaultsConfig: async () => ({ defaultRoleDepthCutoff: 2 }),
    })
    const callerScope: OrchestratorScope = {
      token: "tok",
      tools: new Set(["agent_start"]),
      depth: 0,
      maxDepth: 3,
      maxChildren: 8,
      role: "supervisor",
    }

    const result = await spawnAgentSession(
      { ...deps, callerScope },
      { adapter: "mock", cwd: "/tmp", orchestrator: true },
    )
    expect(result.ok).toBe(true)
    expect(buildOrchestratorMcp).toHaveBeenCalledTimes(1)
  })

  it("records the bound default agent on a root spawn that names none", async () => {
    const buildOrchestratorMcp = makeBuildOrchestratorMcp()
    const { deps } = baseDeps({ buildOrchestratorMcp })

    const result = await spawnAgentSession(deps, {
      adapter: "mock",
      cwd: "/tmp",
      orchestrator: true,
    })
    expect(result.ok).toBe(true)
    if (result.ok) expect(result.descriptor.meta?.agentSlug).toBe("supervisor")
  })

  it("records the bound default agent on a nested spawn that names none", async () => {
    const { deps } = baseDeps()
    const callerScope: OrchestratorScope = {
      token: "tok",
      tools: new Set(["agent_start"]),
      depth: 0,
      maxDepth: 3,
      maxChildren: 8,
      role: "supervisor",
    }

    const result = await spawnAgentSession(
      { ...deps, callerScope },
      { adapter: "mock", cwd: "/tmp" },
    )
    expect(result.ok).toBe(true)
    if (result.ok) expect(result.descriptor.meta?.agentSlug).toBe("executor")
  })

  it("records an explicitly named `agent: \"executor\"`", async () => {
    const { deps } = baseDeps()

    const result = await spawnAgentSession(deps, { adapter: "mock", cwd: "/tmp", agent: "executor" })
    expect(result.ok).toBe(true)
    if (result.ok) expect(result.descriptor.meta?.agentSlug).toBe("executor")
  })

  it("records an explicitly named `role: \"supervisor\"`", async () => {
    const { deps } = baseDeps()

    const result = await spawnAgentSession(deps, { adapter: "mock", cwd: "/tmp", role: "supervisor" })
    expect(result.ok).toBe(true)
    if (result.ok) expect(result.descriptor.meta?.agentSlug).toBe("supervisor")
  })

  it("`defaults.spawn.defaultAgent.root` picks the default root agent", async () => {
    const buildOrchestratorMcp = makeBuildOrchestratorMcp()
    const { deps } = baseDeps({
      buildOrchestratorMcp,
      loadDefaultsConfig: async () => ({ spawn: { defaultAgent: { root: "executor" } } }),
    })

    const result = await spawnAgentSession(deps, {
      adapter: "mock",
      cwd: "/tmp",
      orchestrator: true,
    })
    expect(result.ok).toBe(true)
    expect(buildOrchestratorMcp).not.toHaveBeenCalled()
    if (result.ok) expect(result.descriptor.meta?.agentSlug).toBe("executor")
  })

  it("`defaults.spawn.defaultAgent.nested` picks the default nested agent", async () => {
    const buildOrchestratorMcp = makeBuildOrchestratorMcp()
    const { deps } = baseDeps({
      buildOrchestratorMcp,
      loadDefaultsConfig: async () => ({ spawn: { defaultAgent: { nested: "supervisor" } } }),
    })
    const callerScope: OrchestratorScope = {
      token: "tok",
      tools: new Set(["agent_start"]),
      depth: 0,
      maxDepth: 3,
      maxChildren: 8,
      role: "supervisor",
    }

    const result = await spawnAgentSession(
      { ...deps, callerScope },
      { adapter: "mock", cwd: "/tmp", orchestrator: true },
    )
    expect(result.ok).toBe(true)
    expect(buildOrchestratorMcp).toHaveBeenCalledTimes(1)
    if (result.ok) expect(result.descriptor.meta?.agentSlug).toBe("supervisor")
  })

  it("a deprecated harness still spawns and warns with its replacement", async () => {
    const resolveAgentAdapter: AgentAdapterResolver = async () => ({
      startSession: vi.fn(async () => fakeAgentSession()) as never,
      commandPreview: "mock-adapter",
      deprecated: { replacedBy: "antigravity", message: "Gemini models stay available." },
    })
    const { deps } = baseDeps({ resolveAgentAdapter })
    const result = await spawnAgentSession(deps, { adapter: "mock", cwd: "/tmp" })
    expect(result.ok).toBe(true)
    if (result.ok) {
      const text = result.warnings?.join("\n") ?? ""
      expect(text).toContain('harness "mock" is deprecated; use "antigravity"')
      expect(text).toContain("Gemini models stay available.")
    }
  })

  it("a deprecated harness warns even when deferredTools is explicit, and the explicit value wins", async () => {
    const resolveAgentAdapter: AgentAdapterResolver = async () => ({
      startSession: vi.fn(async () => fakeAgentSession()) as never,
      commandPreview: "mock-adapter",
      nativeToolSearch: true,
      deprecated: { replacedBy: "antigravity" },
    })
    const { deps } = baseDeps({ resolveAgentAdapter })
    const result = await spawnAgentSession(deps, { adapter: "mock", cwd: "/tmp", deferredTools: true })
    expect(result.ok).toBe(true)
    if (result.ok) expect(result.warnings?.join("\n")).toContain('use "antigravity"')
  })

  it("an unknown configured default agent warns once and falls back to the built-in default", async () => {
    const buildOrchestratorMcp = makeBuildOrchestratorMcp()
    const { deps } = baseDeps({
      buildOrchestratorMcp,
      loadDefaultsConfig: async () => ({ spawn: { defaultAgent: { root: "nope" } } }),
    })

    const result = await spawnAgentSession(deps, {
      adapter: "mock",
      cwd: "/tmp",
      orchestrator: true,
    })
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.descriptor.meta?.agentSlug).toBe("supervisor")
      expect(result.warnings?.join("\n")).toContain('defaults.spawn.defaultAgent names "nope"')
    }
  })

  it("an explicit role means an unknown configured default agent is never reported", async () => {
    const { deps } = baseDeps({
      loadDefaultsConfig: async () => ({ spawn: { defaultAgent: { root: "nope" } } }),
    })

    const result = await spawnAgentSession(deps, {
      adapter: "mock",
      cwd: "/tmp",
      role: "executor",
    })
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.warnings?.join("\n") ?? "").not.toContain("defaults.spawn.defaultAgent")
    }
  })

  it("a manifest agent records meta.agentSlug equal to its meta.agentId", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agp-default-agent-"))
    try {
      const agentDir = join(dir, ".agents", "helper")
      mkdirSync(agentDir, { recursive: true })
      writeFileSync(
        join(agentDir, "AGENT.md"),
        [
          "---",
          "schema: agent/v1",
          "id: helper",
          "description: probe",
          "model: test-model",
          "---",
          "",
          "You are a probe.",
        ].join("\n"),
        "utf8",
      )
      const { deps } = baseDeps()

      const result = await spawnAgentSession(deps, { adapter: "mock", cwd: dir, agentId: "helper" })
      expect(result.ok).toBe(true)
      if (result.ok) {
        expect(result.descriptor.meta?.agentId).toBe("helper")
        expect(result.descriptor.meta?.agentSlug).toBe(result.descriptor.meta?.agentId)
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe("spawnAgentSession — role text matches the delegation tools the session can actually reach", () => {
  // Regression for a depth-0 contestant spawned with no role and no daemon
  // mount: it was told "Delegate through agent_start … Roles you may spawn:
  // executor, supervisor." with no agent_start anywhere, went hunting for it
  // in the CLI, then gave up. The composed text must follow the mounts.
  const DAEMON = "http://127.0.0.1:18790/mcp"

  async function composedPrompt(
    input: Partial<Parameters<typeof spawnAgentSession>[1]>,
    overrides: Partial<SpawnAgentSessionDeps> = {},
  ): Promise<string> {
    const { registry, deps } = baseDeps({
      daemonMcpUrl: DAEMON,
      loadDefaultsConfig: async () => ({}),
      ...overrides,
    })
    const sendPrompt = vi.spyOn(registry, "sendPrompt").mockResolvedValue(undefined)
    const result = await spawnAgentSession(deps, {
      adapter: "mock",
      cwd: "/tmp",
      prompt: "do the task",
      wait: true,
      ...input,
    })
    expect(result.ok).toBe(true)
    const message = sendPrompt.mock.calls[0]?.[1]
    return typeof message === "string" ? message : ""
  }

  function expectExecutorText(prompt: string): void {
    expect(prompt.startsWith(EXECUTOR_ROLE.disposition)).toBe(true)
    expect(prompt).not.toContain(SUPERVISOR_ROLE.disposition)
    expect(prompt).not.toContain("Roles you may spawn")
    expect(prompt).not.toContain("agent_start")
  }

  it("no daemon URL, no role, depth 0 ⇒ executor text (the default follows reach, not only depth)", async () => {
    expectExecutorText(await composedPrompt({}, { daemonMcpUrl: undefined }))
  })

  it("no daemon URL, explicit supervisor ⇒ still executor text — never a phantom agent_start", async () => {
    expectExecutorText(await composedPrompt({ role: "supervisor" }, { daemonMcpUrl: undefined }))
  })

  it("daemon mount with agent_start denied ⇒ executor text", async () => {
    const prompt = await composedPrompt({
      role: "supervisor",
      mcpServers: [
        { name: "agentproto", transport: "http", ref: `${DAEMON}?denyTools=agent_start,agent_prompt` },
      ],
    })
    expectExecutorText(prompt)
  })

  it("orchestrator scope narrowed without agent_start ⇒ executor text", async () => {
    const buildOrchestratorMcp = vi.fn(() => ({
      entry: { name: "agentproto", transport: "http" as const, ref: "http://127.0.0.1:1/mcp/orchestrator?scope=t" },
      bindLifecycle: () => () => {},
      scope: { tools: new Set(["session_list"]) },
    }))
    const prompt = await composedPrompt(
      { orchestrator: { tools: ["session_list"] }, mcpServers: [] },
      { buildOrchestratorMcp },
    )
    expectExecutorText(prompt)
  })

  it("normal supervisor (eager daemon mount) ⇒ supervisor text naming the MCP tool + CLI, no tool_search", async () => {
    const prompt = await composedPrompt({
      mcpServers: [{ name: "agentproto", transport: "http", ref: DAEMON }],
    })
    expect(prompt.startsWith(SUPERVISOR_ROLE.disposition)).toBe(true)
    expect(prompt).toContain("Roles you may spawn: executor, supervisor.")
    expect(prompt).toContain("MCP tools on the `agentproto` MCP server")
    expect(prompt).toContain("agentproto sessions start <adapter>")
    expect(prompt).not.toContain("tool_search")
  })

  it("orchestrator scope carrying agent_start ⇒ supervisor text", async () => {
    const buildOrchestratorMcp = vi.fn(() => ({
      entry: { name: "agentproto", transport: "http" as const, ref: "http://127.0.0.1:1/mcp/orchestrator?scope=t" },
      bindLifecycle: () => () => {},
    }))
    const prompt = await composedPrompt({ orchestrator: true, mcpServers: [] }, { buildOrchestratorMcp })
    expect(prompt.startsWith(SUPERVISOR_ROLE.disposition)).toBe(true)
    expect(prompt).toContain("Roles you may spawn")
  })

  it("deferred supervisor mount (?deferred=1) ⇒ text points at tool_search", async () => {
    const prompt = await composedPrompt({
      mcpServers: [{ name: "agentproto", transport: "http", ref: `${DAEMON}?deferred=1` }],
    })
    expect(prompt.startsWith(SUPERVISOR_ROLE.disposition)).toBe(true)
    expect(prompt).toContain("`tool_search`")
    expect(prompt).toContain("select:agent_start,agent_prompt")
  })

  it("deferred via the gateway's boot default (defaults.mcp.deferredTools) ⇒ text points at tool_search", async () => {
    const prompt = await composedPrompt(
      { mcpServers: [{ name: "agentproto", transport: "http", ref: DAEMON }] },
      { loadDefaultsConfig: async () => ({ mcp: { deferredTools: true } }) },
    )
    expect(prompt).toContain("`tool_search`")
  })
})

describe("delegationReachFor", () => {
  const DAEMON = "http://127.0.0.1:18790/mcp"

  it("no mounts ⇒ unreachable", () => {
    expect(delegationReachFor(undefined, { daemonMcpUrl: DAEMON })).toEqual({ reachable: false })
    expect(delegationReachFor([], { daemonMcpUrl: DAEMON })).toEqual({ reachable: false })
  })

  it("a non-daemon server doesn't count", () => {
    const servers: AcpMcpServer[] = [{ name: "github", transport: "http", ref: "https://example.com/mcp" }]
    expect(delegationReachFor(servers, { daemonMcpUrl: DAEMON }).reachable).toBe(false)
  })

  it("the report-only orchestrator scope doesn't count", () => {
    const servers: AcpMcpServer[] = [
      { name: "agentproto", transport: "http", ref: "http://127.0.0.1:1/mcp/orchestrator?scope=r" },
    ]
    expect(delegationReachFor(servers, { daemonMcpUrl: DAEMON }).reachable).toBe(false)
  })

  it("denyTools=agent_start strips it; deferred follows ?deferred= then the gateway default", () => {
    const at = (ref: string, gatewayDeferred = false) =>
      delegationReachFor([{ name: "x", transport: "http", ref }], { daemonMcpUrl: DAEMON, gatewayDeferred })
    expect(at(`${DAEMON}?denyTools=agent_start,agent_prompt&callerSessionId=s`).reachable).toBe(false)
    expect(at(`${DAEMON}?callerSessionId=s`)).toEqual({ reachable: true, deferred: false })
    expect(at(`${DAEMON}?deferred=1`)).toEqual({ reachable: true, deferred: true })
    expect(at(`${DAEMON}?deferred=0`, true)).toEqual({ reachable: true, deferred: false })
    expect(at(DAEMON, true)).toEqual({ reachable: true, deferred: true })
  })
})

describe("spawnAgentSession — title derives from the caller's prompt, not the composed role preamble", () => {
  // Each of these must fail before the fix: pre-fix, the descriptor title
  // is derived from `effectivePrompt` (role disposition + promptAppend +
  // prompt, composed), so `deriveSessionTitle` stops at the disposition's
  // first sentence — e.g. every executor spawn titled "You are the leaf",
  // regardless of what the caller actually asked for.

  it("role: executor — titles from the caller's prompt, not the executor disposition", async () => {
    const { deps } = baseDeps()
    const result = await spawnAgentSession(deps, {
      adapter: "mock",
      cwd: "/tmp",
      role: "executor",
      prompt: "Fix the markdown renderer.",
    })
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error("expected success")
    expect(result.descriptor.title).toBe("Fix the markdown renderer")
  })

  it("role: supervisor — titles from the caller's prompt, not the supervisor disposition", async () => {
    const { deps } = baseDeps()
    const result = await spawnAgentSession(deps, {
      adapter: "mock",
      cwd: "/tmp",
      role: "supervisor",
      prompt: "Triage these two gaps.",
    })
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error("expected success")
    expect(result.descriptor.title).toBe("Triage these two gaps")
  })

  it("role: executor + promptAppend — the appended text doesn't become the title either", async () => {
    const { deps } = baseDeps()
    const result = await spawnAgentSession(deps, {
      adapter: "mock",
      cwd: "/tmp",
      role: "executor",
      promptAppend: "be terse",
      prompt: "Add a test.",
    })
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error("expected success")
    expect(result.descriptor.title).toBe("Add a test")
  })

  it("no role — still titles from the prompt (regression guard: both ternary branches must title identically)", async () => {
    const { deps } = baseDeps()
    const result = await spawnAgentSession(deps, {
      adapter: "mock",
      cwd: "/tmp",
      prompt: "Update the docs.",
    })
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error("expected success")
    expect(result.descriptor.title).toBe("Update the docs")
  })

  it("no prompt at spawn — titles later from the session's first real prompt (#390 self-heal, regression guard)", async () => {
    const { registry, deps } = baseDeps()
    const result = await spawnAgentSession(deps, {
      adapter: "mock",
      cwd: "/tmp",
      role: "executor",
    })
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error("expected success")
    expect(result.descriptor.title).toBeUndefined()

    await registry.sendPrompt(result.descriptor.id, "Do the thing.")
    expect(registry.get(result.descriptor.id)?.title).toBe("Do the thing")
  })
})

describe("spawnAgentSession — content-block initial prompt (attachment-bearing) skips preamble composition", () => {
  // A plain-string prompt gets the role/AGENTS.md/RULES.md/lineage preamble
  // string-concatenated ahead of it (see the "title derives from..." block
  // above). A content-block prompt (a pasted image on a brand-new session)
  // has nowhere for that TEXT to go without corrupting the multimodal turn,
  // so `SpawnAgentSessionInput.prompt`'s doc says this path skips composition
  // entirely and sends the caller's blocks verbatim — assert that here.
  function recordingAgentSession(): { session: AgentSessionLike; received: Promise<unknown> } {
    let resolveReceived!: (v: unknown) => void
    const received = new Promise<unknown>(r => {
      resolveReceived = r
    })
    const session: AgentSessionLike = {
      sessionId: "acp_test",
      async *send(message: unknown): AsyncIterable<AgentStreamEvent> {
        resolveReceived(message)
        return
      },
      async cancel() {},
      async close() {},
    }
    return { session, received }
  }

  it("sends the caller's content blocks verbatim — no role disposition/AGENTS.md text prepended", async () => {
    const { session, received } = recordingAgentSession()
    const startSession = vi.fn(async () => session)
    const { deps } = baseDeps({ resolveAgentAdapter: makeResolver(startSession) })
    const blocks = [
      { type: "text", text: "what's in this screenshot?" },
      { type: "image", data: "AAAA", mimeType: "image/png" },
    ]
    const result = await spawnAgentSession(deps, {
      adapter: "mock",
      cwd: "/tmp",
      prompt: blocks,
    })
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error("expected success")

    expect(await received).toEqual(blocks)
  })

  it("still titles from the block prompt's own text block", async () => {
    const { session } = recordingAgentSession()
    const startSession = vi.fn(async () => session)
    const { deps } = baseDeps({ resolveAgentAdapter: makeResolver(startSession) })
    const result = await spawnAgentSession(deps, {
      adapter: "mock",
      cwd: "/tmp",
      prompt: [{ type: "text", text: "Fix the markdown renderer." }],
    })
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error("expected success")
    expect(result.descriptor.title).toBe("Fix the markdown renderer")
  })
})

describe("spawnAgentSession — title slot precedence: explicit title > label > derived", () => {
  it("an explicit --title wins over both the label and the prompt", async () => {
    const { deps } = baseDeps()
    const result = await spawnAgentSession(deps, {
      adapter: "mock",
      cwd: "/tmp",
      title: "Explicit wins",
      label: "the-label",
      prompt: "Fix the markdown renderer.",
    })
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error("expected success")
    expect(result.descriptor.title).toBe("Explicit wins")
  })

  it("uses the label VERBATIM (no sentence-split/derivation) when no explicit title", async () => {
    const { deps } = baseDeps()
    // A label that WOULD be mangled if run through `deriveSessionTitle`: it has
    // a sentence terminator, so derivation would guillotine it to "Ship it".
    const result = await spawnAgentSession(deps, {
      adapter: "mock",
      cwd: "/tmp",
      label: "Ship it. Then celebrate.",
      prompt: "Fix the markdown renderer.",
    })
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error("expected success")
    expect(result.descriptor.title).toBe("Ship it. Then celebrate.")
  })

  it("a boilerplate-prompt spawn with a label titles from the label, not the disposition", async () => {
    const { deps } = baseDeps()
    // role: executor composes a "You are the leaf…" disposition ahead of the
    // prompt — pre-fix the title derived from that boilerplate. The label
    // carries the real intent and must win.
    const result = await spawnAgentSession(deps, {
      adapter: "mock",
      cwd: "/tmp",
      role: "executor",
      label: "session-title-precedence",
      prompt: "You are an executor. Do the work.",
    })
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error("expected success")
    expect(result.descriptor.title).toBe("session-title-precedence")
  })

  it("a whitespace-only label falls through to the prompt derivation", async () => {
    const { deps } = baseDeps()
    const result = await spawnAgentSession(deps, {
      adapter: "mock",
      cwd: "/tmp",
      label: "   ",
      prompt: "Update the docs.",
    })
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error("expected success")
    expect(result.descriptor.title).toBe("Update the docs")
  })

  it("with neither title nor label, still derives from the prompt and caps at 72", async () => {
    const { deps } = baseDeps()
    const long = "a".repeat(200) // one unbroken token: forces the MAX_LENGTH cap
    const result = await spawnAgentSession(deps, {
      adapter: "mock",
      cwd: "/tmp",
      prompt: long,
    })
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error("expected success")
    const title = result.descriptor.title
    expect(title).toBeDefined()
    expect(title?.endsWith("…")).toBe(true)
    expect(Array.from(title ?? "").length).toBe(73) // 72 + ellipsis
  })
})

describe("spawnAgentSession — privilege-lattice spawn gate (role-registry-extensible)", () => {
  const PLANNER_ROLE = {
    name: "planner",
    disposition: "You plan work and delegate execution.",
    toolPolicy: { delegation: "allow" as const },
    level: 50,
  }
  const REVIEWER_ROLE = {
    name: "reviewer",
    disposition: "You review code changes.",
    toolPolicy: { delegation: "deny" as const },
    level: 10,
  }

  function scopeWithRole(role: string): OrchestratorScope {
    return {
      token: "tok",
      tools: new Set(["agent_start"]),
      ownerSessionId: "parent",
      depth: 0,
      maxDepth: 3,
      maxChildren: 8,
      role,
    }
  }

  it("supervisor may spawn executor (open mode, strict descent)", async () => {
    const { registry, deps } = baseDeps()
    const result = await spawnAgentSession(
      { ...deps, callerScope: scopeWithRole("supervisor") },
      { adapter: "mock", cwd: "/tmp", role: "executor" },
    )
    expect(result.ok).toBe(true)
    expect(registry.list()).toHaveLength(1)
  })

  it("executor (as caller) may not spawn anything — second line of defense beyond the tool gate", async () => {
    const { registry, deps } = baseDeps()
    const result = await spawnAgentSession(
      { ...deps, callerScope: scopeWithRole("executor") },
      { adapter: "mock", cwd: "/tmp", role: "supervisor" },
    )
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error("expected failure")
    expect(result.code).toBe("role_spawn_denied")
    expect(registry.list()).toHaveLength(0)
  })

  it("a custom planner (level 50) may spawn executor but not supervisor (open mode)", async () => {
    const { deps } = baseDeps({
      loadRoleRegistry: async () => ({ planner: PLANNER_ROLE }),
    })

    const okResult = await spawnAgentSession(
      { ...deps, callerScope: scopeWithRole("planner") },
      { adapter: "mock", cwd: "/tmp", role: "executor" },
    )
    expect(okResult.ok).toBe(true)

    const rejected = await spawnAgentSession(
      { ...deps, callerScope: scopeWithRole("planner") },
      { adapter: "mock", cwd: "/tmp", role: "supervisor" },
    )
    expect(rejected.ok).toBe(false)
    if (rejected.ok) throw new Error("expected failure")
    expect(rejected.code).toBe("role_spawn_denied")
  })

  it("a closed `spawnableRoles` allowlist overrides level comparison entirely", async () => {
    const closedPlanner = { ...PLANNER_ROLE, spawnableRoles: ["executor"] }
    const { deps } = baseDeps({
      loadRoleRegistry: async () => ({ planner: closedPlanner, reviewer: REVIEWER_ROLE }),
    })

    const allowed = await spawnAgentSession(
      { ...deps, callerScope: scopeWithRole("planner") },
      { adapter: "mock", cwd: "/tmp", role: "executor" },
    )
    expect(allowed.ok).toBe(true)

    // reviewer (level 10) is strictly below planner (level 50) — would
    // pass open-mode strict descent — but the closed allowlist only
    // names "executor", so it's rejected anyway.
    const rejected = await spawnAgentSession(
      { ...deps, callerScope: scopeWithRole("planner") },
      { adapter: "mock", cwd: "/tmp", role: "reviewer" },
    )
    expect(rejected.ok).toBe(false)
    if (rejected.ok) throw new Error("expected failure")
    expect(rejected.code).toBe("role_spawn_denied")
    expect(rejected.message).toMatch(/Allowed: executor/)
  })

  it("a root spawn (no callerScope) is never gated — nothing to gate against", async () => {
    const { registry, deps } = baseDeps()
    const result = await spawnAgentSession(deps, {
      adapter: "mock",
      cwd: "/tmp",
      role: "supervisor",
    })
    expect(result.ok).toBe(true)
    expect(registry.list()).toHaveLength(1)
  })
})

describe("spawnAgentSession - delegation gate (agent delegatesTo)", () => {
  const PLANNER_ROLE = {
    name: "planner",
    disposition: "You plan work and delegate execution.",
    toolPolicy: { delegation: "allow" as const },
    level: 50,
  }

  function scopeWithRole(role: string): OrchestratorScope {
    return {
      token: "tok",
      tools: new Set(["agent_start"]),
      ownerSessionId: "parent",
      depth: 0,
      maxDepth: 3,
      maxChildren: 8,
      role,
    }
  }

  function enforceConfig() {
    return {
      loadDefaultsConfig: async () => ({ spawn: { delegationGate: "enforce" as const } }),
    }
  }

  beforeEach(() => {
    resetDelegationObservations()
  })

  afterEach(() => {
    resetDelegationObservations()
  })

  it("observe (default): an executor-bound caller spawning supervisor succeeds and is counted as would_deny", async () => {
    const { deps } = baseDeps()
    const parent = await spawnAgentSession(deps, { adapter: "mock", cwd: "/tmp", role: "executor" })
    expect(parent.ok).toBe(true)
    if (!parent.ok) throw new Error("expected parent spawn")

    const result = await spawnAgentSession(deps, {
      adapter: "mock",
      cwd: "/tmp",
      role: "supervisor",
      autoParentSessionId: parent.descriptor.id,
    })
    expect(result.ok).toBe(true)

    const report = delegationReport("observe")
    expect(report.counts.would_deny).toBe(1)
    expect(report.wouldDeny).toEqual([
      expect.objectContaining({ callerAgent: "executor", childAgent: "supervisor", count: 1 }),
    ])
  })

  it("enforce: the same spawn is refused with delegation_denied and creates no session", async () => {
    const { registry, deps } = baseDeps(enforceConfig())
    const parent = await spawnAgentSession(deps, { adapter: "mock", cwd: "/tmp", role: "executor" })
    expect(parent.ok).toBe(true)
    if (!parent.ok) throw new Error("expected parent spawn")
    const before = registry.list().length

    const result = await spawnAgentSession(deps, {
      adapter: "mock",
      cwd: "/tmp",
      role: "supervisor",
      autoParentSessionId: parent.descriptor.id,
    })
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error("expected failure")
    expect(result.code).toBe("delegation_denied")
    expect(result.details).toMatchObject({
      gate: "agent",
      callerAgent: "executor",
      childAgent: "supervisor",
      delegatesTo: [],
      legacyCode: "role_spawn_denied",
    })
    expect(registry.list()).toHaveLength(before)
    expect(delegationReport("enforce").counts.would_deny).toBe(1)
  })

  it("enforce: a supervisor-bound caller spawning executor succeeds as allowed", async () => {
    const { deps } = baseDeps(enforceConfig())
    const parent = await spawnAgentSession(deps, { adapter: "mock", cwd: "/tmp", role: "supervisor" })
    expect(parent.ok).toBe(true)
    if (!parent.ok) throw new Error("expected parent spawn")

    const result = await spawnAgentSession(deps, {
      adapter: "mock",
      cwd: "/tmp",
      role: "executor",
      autoParentSessionId: parent.descriptor.id,
    })
    expect(result.ok).toBe(true)
    expect(delegationReport("enforce").counts.allowed).toBe(1)
  })

  it("enforce, scoped: supervisor spawning supervisor succeeds because its list declares it", async () => {
    const { deps } = baseDeps(enforceConfig())
    const result = await spawnAgentSession(
      { ...deps, callerScope: scopeWithRole("supervisor") },
      { adapter: "mock", cwd: "/tmp", role: "supervisor" },
    )
    expect(result.ok).toBe(true)
    expect(delegationReport("enforce").counts.allowed).toBe(1)
  })

  it("enforce: an allowed verdict cannot widen a closed spawnableRoles allowlist", async () => {
    const { registry, deps } = baseDeps({
      ...enforceConfig(),
      loadRoleRegistry: async () => ({
        planner: { ...PLANNER_ROLE, spawnableRoles: ["executor"], delegatesTo: ["reviewer"] },
        reviewer: {
          name: "reviewer",
          disposition: "You review code changes.",
          toolPolicy: { delegation: "deny" as const },
          level: 10,
        },
      }),
    })

    // reviewer is below planner on the level lattice AND is declared in
    // planner's delegatesTo, so only the closed spawnableRoles allowlist can
    // stop this spawn — and it must.
    const result = await spawnAgentSession(
      { ...deps, callerScope: scopeWithRole("planner") },
      { adapter: "mock", cwd: "/tmp", role: "reviewer" },
    )
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error("expected failure")
    expect(result.code).toBe("role_spawn_denied")
    expect(result.message).toMatch(/Allowed: executor/)
    expect(registry.list()).toHaveLength(0)
    expect(delegationReport("enforce").counts.allowed).toBe(1)
  })

  it("enforce, scoped: an executor caller is refused delegation_denied before the lattice", async () => {
    const { registry, deps } = baseDeps(enforceConfig())
    const result = await spawnAgentSession(
      { ...deps, callerScope: scopeWithRole("executor") },
      { adapter: "mock", cwd: "/tmp", role: "executor" },
    )
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error("expected failure")
    expect(result.code).toBe("delegation_denied")
    expect(result.details).toMatchObject({ gate: "agent", callerAgent: "executor", childAgent: "executor" })
    expect(registry.list()).toHaveLength(0)
  })

  it("enforce, scoped: a manifest-bound owner is named by meta.agentSlug, so the verdict is undeclared and the lattice decides", async () => {
    const { registry, deps } = baseDeps({
      ...enforceConfig(),
      loadRoleRegistry: async () => ({ planner: PLANNER_ROLE }),
    })
    const owner = registry.spawn({
      kind: "command",
      workspaceSlug: "default",
      argv: ["true"],
      cwd: "/tmp",
    })
    registry.mergeMeta(owner.id, { role: "supervisor", agentSlug: "manifest-planner-agent" })

    const result = await spawnAgentSession(
      { ...deps, callerScope: { ...scopeWithRole("supervisor"), ownerSessionId: owner.id } },
      { adapter: "mock", cwd: "/tmp", role: "planner" },
    )
    expect(result.ok).toBe(true)
    const report = delegationReport("enforce")
    expect(report.counts.undeclared).toBe(1)
    expect(report.counts.would_deny).toBe(0)
  })

  it("enforce, scoped: an older owner with no meta.agentSlug falls back to the scope's role and is refused", async () => {
    const { registry, deps } = baseDeps({
      ...enforceConfig(),
      loadRoleRegistry: async () => ({ planner: PLANNER_ROLE }),
    })
    const owner = registry.spawn({
      kind: "command",
      workspaceSlug: "default",
      argv: ["true"],
      cwd: "/tmp",
    })
    const result = await spawnAgentSession(
      { ...deps, callerScope: { ...scopeWithRole("supervisor"), ownerSessionId: owner.id } },
      { adapter: "mock", cwd: "/tmp", role: "planner" },
    )
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error("expected failure")
    expect(result.code).toBe("delegation_denied")
    expect(result.details).toMatchObject({ gate: "agent", callerAgent: "supervisor", childAgent: "planner" })
    expect(registry.list()).toHaveLength(1)
    expect(delegationReport("enforce").counts.would_deny).toBe(1)
  })

  it("enforce, scoped: an owner whose agentSlug equals the scope's role behaves as before", async () => {
    const { registry, deps } = baseDeps(enforceConfig())
    const owner = registry.spawn({
      kind: "command",
      workspaceSlug: "default",
      argv: ["true"],
      cwd: "/tmp",
    })
    registry.mergeMeta(owner.id, { role: "supervisor", agentSlug: "supervisor" })

    const result = await spawnAgentSession(
      { ...deps, callerScope: { ...scopeWithRole("supervisor"), ownerSessionId: owner.id } },
      { adapter: "mock", cwd: "/tmp", role: "executor" },
    )
    expect(result.ok).toBe(true)
    expect(delegationReport("enforce").counts.allowed).toBe(1)
  })

  it("enforce: a pack role without delegatesTo is undeclared and the lattice still decides", async () => {
    const { deps } = baseDeps({
      ...enforceConfig(),
      loadRoleRegistry: async () => ({ planner: PLANNER_ROLE }),
    })

    const allowed = await spawnAgentSession(
      { ...deps, callerScope: scopeWithRole("planner") },
      { adapter: "mock", cwd: "/tmp", role: "executor" },
    )
    expect(allowed.ok).toBe(true)

    const rejected = await spawnAgentSession(
      { ...deps, callerScope: scopeWithRole("planner") },
      { adapter: "mock", cwd: "/tmp", role: "supervisor" },
    )
    expect(rejected.ok).toBe(false)
    if (rejected.ok) throw new Error("expected failure")
    expect(rejected.code).toBe("role_spawn_denied")

    const report = delegationReport("enforce")
    expect(report.counts.undeclared).toBe(2)
    expect(report.wouldDeny).toEqual([])
  })

  it("off: no registry lookup, no count, and the would-be denial still succeeds", async () => {
    const { deps } = baseDeps({
      loadDefaultsConfig: async () => ({ spawn: { delegationGate: "off" as const } }),
    })
    const parent = await spawnAgentSession(deps, { adapter: "mock", cwd: "/tmp", role: "executor" })
    expect(parent.ok).toBe(true)
    if (!parent.ok) throw new Error("expected parent spawn")

    const result = await spawnAgentSession(deps, {
      adapter: "mock",
      cwd: "/tmp",
      role: "supervisor",
      autoParentSessionId: parent.descriptor.id,
    })
    expect(result.ok).toBe(true)
    const report = delegationReport("off")
    expect(report.counts).toEqual({
      allowed: 0,
      would_deny: 0,
      undeclared: 0,
      unbound: 0,
      no_caller: 0,
    })
  })

  it("unbound: a trusted auto-parent that is not in the registry names no agent and is counted unbound", async () => {
    const { deps } = baseDeps(enforceConfig())
    const result = await spawnAgentSession(deps, {
      adapter: "mock",
      cwd: "/tmp",
      role: "supervisor",
      autoParentSessionId: "sess_ghost",
    })
    expect(result.ok).toBe(true)
    const report = delegationReport("enforce")
    expect(report.counts.unbound).toBe(1)
    expect(report.undeclaredAgents).toEqual([{ agent: "(none)", count: 1 }])
  })

  it("spoof: a caller-supplied parentSessionId never selects the caller agent", async () => {
    const { deps } = baseDeps()
    const parent = await spawnAgentSession(deps, { adapter: "mock", cwd: "/tmp", role: "executor" })
    expect(parent.ok).toBe(true)
    if (!parent.ok) throw new Error("expected parent spawn")

    const result = await spawnAgentSession(deps, {
      adapter: "mock",
      cwd: "/tmp",
      role: "supervisor",
      parentSessionId: parent.descriptor.id,
    })
    expect(result.ok).toBe(true)
    const report = delegationReport("observe")
    expect(report.counts.would_deny).toBe(0)
    expect(report.counts.no_caller).toBe(2)
  })

  it("unknown-default warning names only the side in use and once per name", async () => {
    const { deps } = baseDeps({
      loadDefaultsConfig: async () => ({
        spawn: { defaultAgent: { root: "nopeRoot", nested: "nopeNested" } },
      }),
    })
    const root = await spawnAgentSession(deps, { adapter: "mock", cwd: "/tmp" })
    expect(root.ok).toBe(true)
    if (!root.ok) throw new Error("expected spawn")
    const rootWarnings = root.warnings?.join("\n") ?? ""
    expect(rootWarnings).toContain('defaults.spawn.defaultAgent names "nopeRoot"')
    expect(rootWarnings).not.toContain('"nopeNested"')

    const nested = await spawnAgentSession(
      { ...deps, callerScope: scopeWithRole("supervisor") },
      { adapter: "mock", cwd: "/tmp" },
    )
    expect(nested.ok).toBe(true)
    if (!nested.ok) throw new Error("expected spawn")
    const nestedWarnings = nested.warnings?.join("\n") ?? ""
    expect(nestedWarnings).toContain('defaults.spawn.defaultAgent names "nopeNested"')
    expect(nestedWarnings).not.toContain('"nopeRoot"')
  })

  it("unknown-default warning follows a non-default depth cutoff", async () => {
    const { deps } = baseDeps({
      loadDefaultsConfig: async () => ({
        defaultRoleDepthCutoff: 2,
        spawn: { defaultAgent: { root: "nopeRoot", nested: "nopeNested" } },
      }),
    })
    // childDepth 1 with cutoff 2 is still the ROOT side (`depth < cutoff`),
    // so only the root default was consulted and only it may be warned about.
    const result = await spawnAgentSession(
      { ...deps, callerScope: scopeWithRole("supervisor") },
      { adapter: "mock", cwd: "/tmp" },
    )
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error("expected spawn")
    const warnings = result.warnings?.join("\n") ?? ""
    expect(warnings).toContain('defaults.spawn.defaultAgent names "nopeRoot"')
    expect(warnings).not.toContain('"nopeNested"')
  })

  it("unknown-default warning fires once when both sides name the same unknown agent", async () => {
    const { deps } = baseDeps({
      loadDefaultsConfig: async () => ({
        spawn: { defaultAgent: { root: "nope", nested: "nope" } },
      }),
    })
    const result = await spawnAgentSession(deps, { adapter: "mock", cwd: "/tmp" })
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error("expected spawn")
    const warnings = result.warnings ?? []
    const matching = warnings.filter(w => w.includes('defaults.spawn.defaultAgent names "nope"'))
    expect(matching).toHaveLength(1)
  })
})

describe("spawnAgentSession - manifest delegates_to (AIP-42/AIP-46)", () => {
  const PLANNER_ROLE = {
    name: "planner",
    disposition: "You plan work and delegate execution.",
    toolPolicy: { delegation: "allow" as const },
    level: 50,
  }

  let dir: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "agp-manifest-delegates-"))
    resetDelegationObservations()
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
    resetDelegationObservations()
  })

  function writeManifest(id: string, extra: string[] = []) {
    const agentDir = join(dir, ".agents", id)
    mkdirSync(agentDir, { recursive: true })
    writeFileSync(
      join(agentDir, "AGENT.md"),
      [
        "---",
        "schema: agent/v1",
        `id: ${id}`,
        "description: probe",
        "model: test-model",
        ...extra,
        "---",
        "",
        `You are ${id}.`,
      ].join("\n"),
      "utf8",
    )
  }

  function enforceConfig() {
    return {
      loadDefaultsConfig: async () => ({ spawn: { delegationGate: "enforce" as const } }),
      loadRoleRegistry: async () => ({ planner: PLANNER_ROLE }),
    }
  }

  function scopeFor(ownerSessionId: string): OrchestratorScope {
    return {
      token: "tok",
      tools: new Set(["agent_start"]),
      ownerSessionId,
      depth: 0,
      maxDepth: 3,
      maxChildren: 8,
      role: "supervisor",
    }
  }

  it("(a) records a manifest caller's resolved delegates_to on the descriptor and warns nothing", async () => {
    writeManifest("manifest-caller", ["delegates_to:", "  - executor"])
    const { deps } = baseDeps()

    const result = await spawnAgentSession(deps, { adapter: "mock", cwd: dir, agentId: "manifest-caller" })
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error("expected spawn")
    expect(result.descriptor.meta?.agentDelegatesTo).toBe("executor")
    expect(result.warnings?.join("\n") ?? "").not.toContain("delegates_to")
  })

  it("(b) enforce: the manifest caller's list allows the executor it names and refuses another role", async () => {
    writeManifest("manifest-caller", ["delegates_to:", "  - executor"])
    const { deps } = baseDeps(enforceConfig())

    const owner = await spawnAgentSession(deps, { adapter: "mock", cwd: dir, agentId: "manifest-caller" })
    expect(owner.ok).toBe(true)
    if (!owner.ok) throw new Error("expected owner spawn")

    const allowed = await spawnAgentSession(
      { ...deps, callerScope: scopeFor(owner.descriptor.id) },
      { adapter: "mock", cwd: dir, role: "executor" },
    )
    expect(allowed.ok).toBe(true)

    const refused = await spawnAgentSession(
      { ...deps, callerScope: scopeFor(owner.descriptor.id) },
      { adapter: "mock", cwd: dir, role: "planner" },
    )
    expect(refused.ok).toBe(false)
    if (refused.ok) throw new Error("expected failure")
    expect(refused.code).toBe("delegation_denied")
    expect(refused.details).toMatchObject({
      gate: "agent",
      callerAgent: "manifest-caller",
      childAgent: "planner",
      delegatesTo: ["executor"],
    })
  })

  it("(c) a manifest-bound child is matched by its manifest id, not the role it resolves to", async () => {
    writeManifest("helper")
    writeManifest("caller-by-id", ["delegates_to:", "  - helper"])
    writeManifest("caller-by-role", ["delegates_to:", "  - executor"])
    const { deps } = baseDeps(enforceConfig())

    const byId = await spawnAgentSession(deps, { adapter: "mock", cwd: dir, agentId: "caller-by-id" })
    expect(byId.ok).toBe(true)
    if (!byId.ok) throw new Error("expected owner spawn")
    const allowed = await spawnAgentSession(
      { ...deps, callerScope: scopeFor(byId.descriptor.id) },
      { adapter: "mock", cwd: dir, agentId: "helper" },
    )
    expect(allowed.ok).toBe(true)

    const byRole = await spawnAgentSession(deps, { adapter: "mock", cwd: dir, agentId: "caller-by-role" })
    expect(byRole.ok).toBe(true)
    if (!byRole.ok) throw new Error("expected owner spawn")
    const refused = await spawnAgentSession(
      { ...deps, callerScope: scopeFor(byRole.descriptor.id) },
      { adapter: "mock", cwd: dir, agentId: "helper" },
    )
    expect(refused.ok).toBe(false)
    if (refused.ok) throw new Error("expected failure")
    expect(refused.code).toBe("delegation_denied")
    expect(refused.details).toMatchObject({ callerAgent: "caller-by-role", childAgent: "helper" })
  })

  it("(d) a manifest with no delegates_to records nothing and stays undeclared", async () => {
    writeManifest("no-list")
    const { deps } = baseDeps(enforceConfig())

    const owner = await spawnAgentSession(deps, { adapter: "mock", cwd: dir, agentId: "no-list" })
    expect(owner.ok).toBe(true)
    if (!owner.ok) throw new Error("expected owner spawn")
    expect(owner.descriptor.meta?.agentDelegatesTo).toBeUndefined()

    const child = await spawnAgentSession(
      { ...deps, callerScope: scopeFor(owner.descriptor.id) },
      { adapter: "mock", cwd: dir, role: "executor" },
    )
    expect(child.ok).toBe(true)
    const report = delegationReport("enforce")
    expect(report.counts.undeclared).toBe(1)
    expect(report.counts.would_deny).toBe(0)
  })

  it("(e) an unresolvable entry warns once, records nothing and stays undeclared", async () => {
    writeManifest("path-list", ["delegates_to:", "  - file: x.md"])
    const { deps } = baseDeps(enforceConfig())

    const owner = await spawnAgentSession(deps, { adapter: "mock", cwd: dir, agentId: "path-list" })
    expect(owner.ok).toBe(true)
    if (!owner.ok) throw new Error("expected owner spawn")
    expect(owner.descriptor.meta?.agentDelegatesTo).toBeUndefined()
    const warnings = (owner.warnings ?? []).filter(w => w.includes("manifest delegates_to entry"))
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain(JSON.stringify({ file: "x.md" }))

    const child = await spawnAgentSession(
      { ...deps, callerScope: scopeFor(owner.descriptor.id) },
      { adapter: "mock", cwd: dir, role: "executor" },
    )
    expect(child.ok).toBe(true)
    const report = delegationReport("enforce")
    expect(report.counts.undeclared).toBe(1)
    expect(report.counts.would_deny).toBe(0)
  })

  it("(f) the list is frozen at spawn: rewriting the manifest does not widen it", async () => {
    writeManifest("frozen", ["delegates_to:", "  - executor"])
    const { deps } = baseDeps(enforceConfig())

    const owner = await spawnAgentSession(deps, { adapter: "mock", cwd: dir, agentId: "frozen" })
    expect(owner.ok).toBe(true)
    if (!owner.ok) throw new Error("expected owner spawn")

    writeManifest("frozen", ["delegates_to:", "  - planner"])

    const refused = await spawnAgentSession(
      { ...deps, callerScope: scopeFor(owner.descriptor.id) },
      { adapter: "mock", cwd: dir, role: "planner" },
    )
    expect(refused.ok).toBe(false)
    if (refused.ok) throw new Error("expected failure")
    expect(refused.code).toBe("delegation_denied")
    expect(refused.details).toMatchObject({ delegatesTo: ["executor"] })
  })

  it("(g) observe (default): the same pair is counted would_deny and nothing is refused", async () => {
    writeManifest("observe-caller", ["delegates_to:", "  - executor"])
    const { deps } = baseDeps({ loadRoleRegistry: async () => ({ planner: PLANNER_ROLE }) })

    const owner = await spawnAgentSession(deps, { adapter: "mock", cwd: dir, agentId: "observe-caller" })
    expect(owner.ok).toBe(true)
    if (!owner.ok) throw new Error("expected owner spawn")

    const child = await spawnAgentSession(
      { ...deps, callerScope: scopeFor(owner.descriptor.id) },
      { adapter: "mock", cwd: dir, role: "planner" },
    )
    expect(child.ok).toBe(true)
    const report = delegationReport("observe")
    expect(report.counts.would_deny).toBe(1)
    expect(report.counts.undeclared).toBe(0)
  })
})

describe("resolveMcpCredentialHeaders overlay", () => {
  let originalDeps = getMcpCredentialDeps()

  beforeEach(() => {
    originalDeps = getMcpCredentialDeps()
    setMcpCredentialDeps({})
  })

  afterEach(() => {
    setMcpCredentialDeps(originalDeps)
  })

  function captureStartSession() {
    const captured: { mcpServers?: AcpMcpServer[] }[] = []
    const startSession = vi.fn(async (opts: { mcpServers?: AcpMcpServer[] }) => {
      captured.push({ mcpServers: opts.mcpServers })
      return fakeAgentSession()
    })
    return { captured, startSession }
  }

  it("merges brokered headers over static headers for an entry with credentialRef", async () => {
    const { captured, startSession } = captureStartSession()
    const { deps } = baseDeps({ resolveAgentAdapter: makeResolver(startSession) })
    setMcpCredentialDeps({
      resolveMcpCredentialHeaders: async ({ credentialRef }) => ({
        Authorization: `Bearer ${credentialRef}`,
        "X-Brokered": "yes",
      }),
    })

    const result = await spawnAgentSession(deps, {
      adapter: "mock",
      cwd: "/tmp",
      mcpServers: [
        {
          name: "push",
          transport: "http",
          ref: "http://push/mcp",
          headers: { Authorization: "Bearer old", "X-Static": "ok" },
          credentialRef: "agentpush",
        },
      ],
    })

    expect(result.ok).toBe(true)
    expect(captured[0]?.mcpServers).toEqual([
      {
        name: "push",
        transport: "http",
        ref: "http://push/mcp",
        headers: {
          Authorization: "Bearer agentpush",
          "X-Static": "ok",
          "X-Brokered": "yes",
        },
        credentialRef: "agentpush",
      },
    ])
  })

  it("leaves an entry without credentialRef untouched", async () => {
    const { captured, startSession } = captureStartSession()
    const { deps } = baseDeps({ resolveAgentAdapter: makeResolver(startSession) })
    setMcpCredentialDeps({
      resolveMcpCredentialHeaders: async () => ({ Authorization: "Bearer unexpected" }),
    })

    const result = await spawnAgentSession(deps, {
      adapter: "mock",
      cwd: "/tmp",
      mcpServers: [{ name: "local", transport: "stdio", ref: "/usr/bin/mcp" }],
    })

    expect(result.ok).toBe(true)
    expect(captured[0]?.mcpServers).toEqual([
      { name: "local", transport: "stdio", ref: "/usr/bin/mcp" },
    ])
  })

  it("is non-fatal when the hook throws — the entry is unchanged and a warning is logged", async () => {
    const { captured, startSession } = captureStartSession()
    const { deps } = baseDeps({ resolveAgentAdapter: makeResolver(startSession) })
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    setMcpCredentialDeps({
      resolveMcpCredentialHeaders: async ({ credentialRef }) => {
        throw new Error(`no keychain for ${credentialRef}`)
      },
    })

    const result = await spawnAgentSession(deps, {
      adapter: "mock",
      cwd: "/tmp",
      mcpServers: [
        {
          name: "push",
          transport: "http",
          ref: "http://push/mcp",
          headers: { Authorization: "Bearer fallback" },
          credentialRef: "agentpush",
        },
      ],
    })

    expect(result.ok).toBe(true)
    expect(captured[0]?.mcpServers).toEqual([
      {
        name: "push",
        transport: "http",
        ref: "http://push/mcp",
        headers: { Authorization: "Bearer fallback" },
        credentialRef: "agentpush",
      },
    ])
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("credentialRef resolution failed for \"push\""),
    )
    warn.mockRestore()
  })

  it("passes mcpServers through unchanged when no hook is set", async () => {
    const { captured, startSession } = captureStartSession()
    const { deps } = baseDeps({ resolveAgentAdapter: makeResolver(startSession) })

    const result = await spawnAgentSession(deps, {
      adapter: "mock",
      cwd: "/tmp",
      mcpServers: [
        {
          name: "push",
          transport: "http",
          ref: "http://push/mcp",
          headers: { Authorization: "Bearer static" },
          credentialRef: "agentpush",
        },
      ],
    })

    expect(result.ok).toBe(true)
    expect(captured[0]?.mcpServers).toEqual([
      {
        name: "push",
        transport: "http",
        ref: "http://push/mcp",
        headers: { Authorization: "Bearer static" },
        credentialRef: "agentpush",
      },
    ])
  })
})

describe("cleanAgentLines", () => {
  it("strips ANSI + decorative framing and non-error tool chatter", () => {
    const out = cleanAgentLines([
      "\x1b[36m[tool] file_write(a.ts)\x1b[0m",
      "\x1b[2m[tool-result] ok\x1b[0m",
      "── framing ──",
      "[thought] hmm",
      "\x1b[32mreal assistant text\x1b[0m",
    ])
    expect(out).toEqual(["real assistant text"])
  })

  it("NEVER drops a tool error — a failing turn must stay visible", () => {
    const out = cleanAgentLines([
      "\x1b[36m[tool] run_tests()\x1b[0m",
      "\x1b[31m[tool-error] exit 1: build failed\x1b[0m",
    ])
    expect(out).toEqual(["[tool-error] exit 1: build failed"])
  })
})

/** The default declared-option set for these fixtures. Annotated (not
 *  inferred) so the `type` field narrows to the manifest union rather than
 *  widening to `string`, which `tsc` rejects against
 *  `readonly DeclaredAdapterOption[]` even though vitest transpiles it fine. */
const DECLARES_BASE_URL: ReadonlyArray<{ id: string; type: "string" }> = [
  { id: "base_url", type: "string" },
]

// ── shared billing-auth test helper (module scope) ────────────────────
// Hoisted out of the `billing-auth resolution wiring` describe so the D1,
// D4 and D2/D3 blocks below can all reuse it. It previously lived INSIDE
// that describe, which made every reference from a sibling describe a
// runtime ReferenceError (`makeAuthResolver is not defined`) — invisible
// to a `-t` filtered run that never reached those blocks.
type CapturedAuth = {
  mode: "subscription" | "api-key"
  credential?: string
  setEnv: string
  unsetEnv: string[]
  explicit: boolean
  enforce: "always" | "when-configured"
}

type CapturedStartSession = {
  auth?: CapturedAuth
  options?: Record<string, boolean | number | string>
  model?: string
  modelIsDefault?: boolean
}

function makeAuthResolver(
  descriptor: AdapterAuthDescriptor | undefined,
  opts: {
    defaultModel?: string
    // Default: declares `base_url` — every pre-existing test in this
    // block exercises gateway-preset billing wiring on a hypothetical
    // adapter that DOES accept it. D1's declared-option gate (see
    // session-spawn.ts) is exercised by tests that explicitly override
    // this to `[]`/omit base_url.
    declaredOptions?: Array<{ id: string; type: "string" | "boolean" | "integer" | "enum" }>
    routeSelection?: "free" | "derived-from-model"
  } = {},
): { resolver: AgentAdapterResolver; captured: CapturedStartSession[] } {
  const captured: CapturedStartSession[] = []
  const resolver: AgentAdapterResolver = async () => ({
    startSession: vi.fn(async (o: CapturedStartSession) => {
      captured.push({ auth: o.auth, options: o.options, model: o.model, modelIsDefault: o.modelIsDefault })
      return fakeAgentSession()
    }),
    commandPreview: "mock-adapter",
    declaredOptions: opts.declaredOptions ?? [{ id: "base_url", type: "string" }],
    ...(descriptor ? { authDescriptor: descriptor } : {}),
    ...(opts.defaultModel ? { defaultModel: opts.defaultModel } : {}),
    ...(opts.routeSelection ? { routeSelection: opts.routeSelection } : {}),
  })
  return { resolver, captured }
}

describe("spawnAgentSession: the declared default model is marked as a default, not a request", () => {
  const DEFAULT = "anthropic/claude-sonnet-5-5"
  const spawn = async (input: Record<string, unknown>) => {
    storeKeys.value = {}
    const { resolver, captured } = makeAuthResolver(
      { modelDerivedApiKey: true },
      { defaultModel: DEFAULT, routeSelection: "derived-from-model" },
    )
    const { registry } = baseDeps()
    const result = await spawnAgentSession(
      { registry, resolveAgentAdapter: resolver, loadDefaultsConfig: async () => undefined },
      { adapter: "opencode", cwd: "/tmp", ...input },
    )
    expect(result.ok).toBe(true)
    return captured[0]
  }

  it("marks it when the spawn names nothing", async () => {
    expect(await spawn({})).toMatchObject({ model: DEFAULT, modelIsDefault: true })
  })

  it("does not mark a requested model, even the same id", async () => {
    const started = await spawn({ model: DEFAULT })
    expect(started?.model).toBe(DEFAULT)
    expect(started?.modelIsDefault).toBeUndefined()
  })

  it("does not mark it when the spawn names a credential or a route", async () => {
    expect((await spawn({ auth: { apiKey: "dummy-value" } }))?.modelIsDefault).toBeUndefined()
    expect((await spawn({ route: { gateway: "anthropic" } }))?.modelIsDefault).toBeUndefined()
  })

  it("records the model that runs, not the default's model or route, when the harness kept its own", async () => {
    const { registry } = baseDeps()
    const startSession = vi.fn(async () => ({
      ...fakeAgentSession(),
      modelApplyRejection: { requested: DEFAULT, reason: `model not found: ${DEFAULT}` },
      availableConfigOptions: [{ id: "model", currentValue: "opencode/big-pickle" }],
    }))
    const resolver = (async () => ({
      startSession,
      commandPreview: "mock-adapter",
      authDescriptor: { modelDerivedApiKey: true },
      defaultModel: DEFAULT,
      routeSelection: "derived-from-model",
    })) as unknown as AgentAdapterResolver
    const result = await spawnAgentSession(
      { registry, resolveAgentAdapter: resolver, loadDefaultsConfig: async () => undefined },
      { adapter: "opencode", cwd: "/tmp" },
    )
    expect(result.ok).toBe(true)
    const desc = registry.list()[0]
    expect(desc?.model).toBe("opencode/big-pickle")
    expect(desc?.route).toBeUndefined()
    expect(desc?.modelApplyRejection?.requested).toBe(DEFAULT)
  })
})

describe("spawnAgentSession — billing-auth resolution wiring", () => {
  beforeEach(() => {
    storeKeys.value = {}
  })


  const CODEX_DESC = { provider: "openai" as const }
  const CLAUDE_CODE_DESC = {
    provider: "anthropic" as const,
    authEnforce: "always" as const,
    authSubscription: {
      setEnv: "CLAUDE_CODE_OAUTH_TOKEN",
      conflictEnv: ["ANTHROPIC_AUTH_TOKEN"],
      unsetEnvAdd: ["CLAUDE_CODE_USE_BEDROCK", "ANTHROPIC_BASE_URL"],
    },
  }

  it("subscription requested on codex (no authSubscription) ⇒ unsupported_auth_mode, no session", async () => {
    const { resolver } = makeAuthResolver(CODEX_DESC)
    const { registry } = baseDeps()
    const result = await spawnAgentSession(
      { registry, resolveAgentAdapter: resolver, loadDefaultsConfig: async () => undefined },
      { adapter: "codex", cwd: "/tmp", auth: { mode: "subscription" } },
    )
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error("expected failure")
    expect(result.code).toBe("unsupported_auth_mode")
    expect(registry.list()).toHaveLength(0)
  })

  it("unconfigured codex (when-configured) passes an INERT spec — explicit:false, enforce:when-configured (ambient)", async () => {
    const { resolver, captured } = makeAuthResolver(CODEX_DESC)
    const { registry } = baseDeps()
    const result = await spawnAgentSession(
      { registry, resolveAgentAdapter: resolver, loadDefaultsConfig: async () => undefined },
      { adapter: "codex", cwd: "/tmp" },
    )
    expect(result.ok).toBe(true)
    expect(captured[0]?.auth?.explicit).toBe(false)
    expect(captured[0]?.auth?.enforce).toBe("when-configured")
    expect(captured[0]?.auth?.credential).toBeUndefined()
    // No credential ⇒ nothing recorded on the descriptor.
    expect(registry.list()[0]?.auth).toBeUndefined()
  })

  it("configured api-key (explicit key) ⇒ spec carries the credential + records the echo on the descriptor", async () => {
    const { resolver, captured } = makeAuthResolver(CODEX_DESC)
    const { registry } = baseDeps()
    const result = await spawnAgentSession(
      { registry, resolveAgentAdapter: resolver, loadDefaultsConfig: async () => undefined },
      { adapter: "codex", cwd: "/tmp", auth: { mode: "api-key", apiKey: "sk-proj-explicit1234" } },
    )
    expect(result.ok).toBe(true)
    expect(captured[0]?.auth).toMatchObject({
      mode: "api-key",
      setEnv: "OPENAI_API_KEY",
      credential: "sk-proj-explicit1234",
      explicit: true,
    })
    expect(registry.list()[0]?.auth).toMatchObject({
      mode: "api-key",
      provider: "openai",
      credentialSource: "explicit-config",
      setEnv: "OPENAI_API_KEY",
      fingerprint: "api-key · sk-proj-…1234",
    })
  })

  it("api-key credential sourced from providers.json when no explicit key configured", async () => {
    storeKeys.value = { openai: "sk-proj-fromstore9999" }
    const { resolver, captured } = makeAuthResolver(CODEX_DESC)
    const { registry } = baseDeps()
    const result = await spawnAgentSession(
      { registry, resolveAgentAdapter: resolver, loadDefaultsConfig: async () => undefined },
      { adapter: "codex", cwd: "/tmp", auth: { mode: "api-key" } },
    )
    expect(result.ok).toBe(true)
    expect(captured[0]?.auth?.credential).toBe("sk-proj-fromstore9999")
    expect(registry.list()[0]?.auth).toMatchObject({ credentialSource: "providers-store" })
  })

  it("model→provider: a by-model adapter with model=claude-sonnet-5 + api-key resolves ANTHROPIC_API_KEY from the store", async () => {
    storeKeys.value = { anthropic: "sk-ant-api03-store1234" }
    const { resolver, captured } = makeAuthResolver({}) // no fixed provider
    const { registry } = baseDeps()
    const result = await spawnAgentSession(
      { registry, resolveAgentAdapter: resolver, loadDefaultsConfig: async () => undefined },
      { adapter: "opencode", cwd: "/tmp", model: "claude-sonnet-5", auth: { mode: "api-key" } },
    )
    expect(result.ok).toBe(true)
    expect(captured[0]?.auth?.setEnv).toBe("ANTHROPIC_API_KEY")
    expect(captured[0]?.auth?.credential).toBe("sk-ant-api03-store1234")
    expect(registry.list()[0]?.auth?.provider).toBe("anthropic")
  })

  it("unconfigured claude-code (enforce:always) passes an ENGAGED-but-credentialless spec (⇒ driver fail-fast)", async () => {
    const { resolver, captured } = makeAuthResolver(CLAUDE_CODE_DESC)
    const { registry } = baseDeps()
    const result = await spawnAgentSession(
      { registry, resolveAgentAdapter: resolver, loadDefaultsConfig: async () => undefined },
      { adapter: "claude-code", cwd: "/tmp" },
    )
    expect(result.ok).toBe(true) // the stub doesn't run the real driver
    expect(captured[0]?.auth).toMatchObject({
      mode: "subscription",
      setEnv: "CLAUDE_CODE_OAUTH_TOKEN",
      enforce: "always",
      explicit: false,
    })
    expect(captured[0]?.auth?.credential).toBeUndefined()
  })

  it("MONEY REGRESSION: unconfigured claude-code (explicit=false) must NOT pull a providers.json anthropic key — it fail-fasts in subscription mode, never silently bills org api credits", async () => {
    // The operator previously ran `agentproto auth provider set anthropic …`
    // but configured NO adapter auth for this spawn. #312 fail-fasted here;
    // the store key must NOT be consulted (that would flip ordered-mode to
    // api-key and silently bill org credits — the leak this feature prevents).
    storeKeys.value = { anthropic: "sk-ant-api03-ORG-CREDIT-KEY" }
    const { resolver, captured } = makeAuthResolver(CLAUDE_CODE_DESC)
    const { registry } = baseDeps()
    const result = await spawnAgentSession(
      { registry, resolveAgentAdapter: resolver, loadDefaultsConfig: async () => undefined },
      { adapter: "claude-code", cwd: "/tmp" },
    )
    expect(result.ok).toBe(true) // the stub doesn't run the real driver
    // Fail-fast shape: subscription default, NO credential ⇒ the driver
    // (enforce="always") throws missing_auth_credential. Crucially NOT api-key.
    expect(captured[0]?.auth?.mode).toBe("subscription")
    expect(captured[0]?.auth?.setEnv).toBe("CLAUDE_CODE_OAUTH_TOKEN")
    expect(captured[0]?.auth?.credential).toBeUndefined()
    // The org api key must never become the credential nor the set env.
    expect(captured[0]?.auth?.setEnv).not.toBe("ANTHROPIC_API_KEY")
    expect(captured[0]?.auth?.credential).not.toBe("sk-ant-api03-ORG-CREDIT-KEY")
  })

  it("an adapter with NO authDescriptor gets NO auth spec (backward compat)", async () => {
    const { resolver, captured } = makeAuthResolver(undefined)
    const { registry } = baseDeps()
    const result = await spawnAgentSession(
      { registry, resolveAgentAdapter: resolver, loadDefaultsConfig: async () => undefined },
      { adapter: "legacy", cwd: "/tmp", auth: { mode: "api-key", apiKey: "sk-x" } },
    )
    expect(result.ok).toBe(true)
    expect(captured[0]?.auth).toBeUndefined()
  })

  it("route.gateway = moonshot resolves the gateway preset: MOONSHOT_API_KEY + base_url injected into options", async () => {
    storeKeys.value = { moonshot: "mk-fromstore-9999" }
    const { resolver, captured } = makeAuthResolver({ modelDerivedApiKey: true })
    const { registry } = baseDeps()
    const result = await spawnAgentSession(
      { registry, resolveAgentAdapter: resolver, loadDefaultsConfig: async () => undefined },
      {
        adapter: "opencode",
        cwd: "/tmp",
        model: "claude-sonnet-5",
        route: { gateway: "moonshot" },
        auth: { mode: "api-key" },
      },
    )
    expect(result.ok).toBe(true)
    expect(captured[0]?.auth).toMatchObject({
      mode: "api-key",
      setEnv: "MOONSHOT_API_KEY",
      credential: "mk-fromstore-9999",
    })
    expect(captured[0]?.auth?.unsetEnv).toContain("ANTHROPIC_API_KEY")
    expect(captured[0]?.options?.base_url).toBe("https://api.moonshot.ai/anthropic")
    expect(registry.list()[0]?.auth?.provider).toBe("moonshot")
    expect(registry.list()[0]?.auth?.credentialSource).toBe("providers-store")
  })

  it("route.gateway = moonshot with explicit apiKey uses the explicit credential", async () => {
    const { resolver, captured } = makeAuthResolver({ modelDerivedApiKey: true })
    const { registry } = baseDeps()
    const result = await spawnAgentSession(
      { registry, resolveAgentAdapter: resolver, loadDefaultsConfig: async () => undefined },
      {
        adapter: "opencode",
        cwd: "/tmp",
        model: "claude-sonnet-5",
        route: { gateway: "moonshot" },
        auth: { mode: "api-key", apiKey: "mk-explicit-1234" },
      },
    )
    expect(result.ok).toBe(true)
    expect(captured[0]?.auth).toMatchObject({
      mode: "api-key",
      setEnv: "MOONSHOT_API_KEY",
      credential: "mk-explicit-1234",
    })
    expect(captured[0]?.options?.base_url).toBe("https://api.moonshot.ai/anthropic")
    expect(registry.list()[0]?.auth?.credentialSource).toBe("explicit-config")
  })

  it("route.gateway rejects subscription mode (gateways are api-key only)", async () => {
    const { resolver } = makeAuthResolver(CLAUDE_CODE_DESC)
    const { registry } = baseDeps()
    const result = await spawnAgentSession(
      { registry, resolveAgentAdapter: resolver, loadDefaultsConfig: async () => undefined },
      {
        adapter: "claude-code",
        cwd: "/tmp",
        route: { gateway: "moonshot" },
        auth: { mode: "subscription" },
      },
    )
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error("expected failure")
    expect(result.code).toBe("unsupported_auth_mode")
    expect(registry.list()).toHaveLength(0)
  })

  it("an explicit options.base_url still skips auth resolution (backward compat)", async () => {
    const { resolver, captured } = makeAuthResolver(CLAUDE_CODE_DESC)
    const { registry } = baseDeps()
    const result = await spawnAgentSession(
      { registry, resolveAgentAdapter: resolver, loadDefaultsConfig: async () => undefined },
      {
        adapter: "claude-code",
        cwd: "/tmp",
        route: { gateway: "moonshot" },
        options: { base_url: "https://custom.example.com/anthropic" },
      },
    )
    expect(result.ok).toBe(true)
    expect(captured[0]?.auth).toBeUndefined()
    expect(captured[0]?.options?.base_url).toBe("https://custom.example.com/anthropic")
  })
})

// ── D1 — base_url must never be injected into an adapter that doesn't
// declare it. Root cause: session-spawn.ts used to spread a gateway
// preset's resolved base_url into `options` unconditionally, so an adapter
// with no `base_url` option (hermes) crashed manifest validation
// (`unknown_option`) on a spawn it would otherwise have served fine (hermes
// reads OPENROUTER_API_KEY itself and derives its route from the model
// prefix — the gateway baseUrl is unusable AND unnecessary for it). Fixed
// behavior has two branches, both required: (a) a `derived-from-model`
// adapter silently skips the injection (it carries its own gateway); (b) an
// adapter that can neither accept base_url nor derive its route fails loud
// instead of spawning mis-routed. ─────────────────────────────────────────
describe("spawnAgentSession — D1: base_url only injected when the adapter declares it", () => {
  beforeEach(() => {
    storeKeys.value = { openrouter: "sk-or-v1-test0000" }
  })

  it("(a) hermes-like (derived-from-model, no base_url option): spawns fine, base_url is NOT injected", async () => {
    const { resolver, captured } = makeAuthResolver(
      { modelDerivedApiKey: true },
      { declaredOptions: [{ id: "skills", type: "string" }], routeSelection: "derived-from-model" },
    )
    const { registry } = baseDeps()
    const result = await spawnAgentSession(
      { registry, resolveAgentAdapter: resolver, loadDefaultsConfig: async () => undefined },
      {
        adapter: "hermes",
        cwd: "/tmp",
        model: "z-ai/glm-5.2",
        route: { gateway: "openrouter" },
        auth: { mode: "api-key" },
      },
    )
    expect(result.ok).toBe(true)
    expect(captured[0]?.options?.base_url).toBeUndefined()
  })

  it("(b) a hypothetical adapter that can neither accept base_url nor derive its route: fails loud, never spawns", async () => {
    const { resolver, startSession } = (() => {
      const { resolver, captured } = makeAuthResolver(
        { modelDerivedApiKey: true },
        { declaredOptions: [{ id: "skills", type: "string" }] }, // no base_url, routeSelection left "free"
      )
      return { resolver, startSession: captured }
    })()
    const { registry } = baseDeps()
    const result = await spawnAgentSession(
      { registry, resolveAgentAdapter: resolver, loadDefaultsConfig: async () => undefined },
      {
        adapter: "no-gateway-adapter",
        cwd: "/tmp",
        model: "z-ai/glm-5.2",
        route: { gateway: "openrouter" },
        auth: { mode: "api-key" },
      },
    )
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error("expected failure")
    expect(result.code).toBe("gateway_base_url_unsupported")
    expect(result.message).toContain("no-gateway-adapter")
    expect(result.message).toContain("openrouter")
    expect(registry.list()).toHaveLength(0)
    expect(startSession).toHaveLength(0) // never called (captured stays empty)
  })

  it("codex + route.gateway = openai (native provider match) spawns without base_url injection", async () => {
    const { resolver, captured } = makeAuthResolver(
      { provider: "openai" },
      { declaredOptions: [{ id: "model", type: "enum" }] },
    )
    const { registry } = baseDeps()
    const result = await spawnAgentSession(
      { registry, resolveAgentAdapter: resolver, loadDefaultsConfig: async () => undefined },
      {
        adapter: "codex",
        cwd: "/tmp",
        model: "gpt-5-codex",
        route: { gateway: "openai" },
        auth: { mode: "api-key", apiKey: "sk-proj-codex1234" },
      },
    )
    expect(result.ok).toBe(true)
    expect(captured[0]?.options?.base_url).toBeUndefined()
    expect(captured[0]?.auth).toMatchObject({
      mode: "api-key",
      setEnv: "OPENAI_API_KEY",
      credential: "sk-proj-codex1234",
    })
    expect(registry.list()[0]?.auth).toMatchObject({ provider: "openai" })
  })

  it("codex + route.gateway = openai-direct (non-native preset) still rejects", async () => {
    const { resolver, captured } = makeAuthResolver(
      { provider: "openai" },
      { declaredOptions: [{ id: "model", type: "enum" }] },
    )
    const { registry } = baseDeps()
    const result = await spawnAgentSession(
      { registry, resolveAgentAdapter: resolver, loadDefaultsConfig: async () => undefined },
      {
        adapter: "codex",
        cwd: "/tmp",
        model: "gpt-5-codex",
        route: { gateway: "openai-direct" },
        auth: { mode: "api-key", apiKey: "sk-proj-codex1234" },
      },
    )
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error("expected failure")
    expect(result.code).toBe("gateway_base_url_unsupported")
    expect(result.message).toContain("codex")
    expect(result.message).toContain("openai-direct")
    expect(captured).toHaveLength(0)
  })

  it("codex + a custom route baseUrl still rejects", async () => {
    const { resolver, captured } = makeAuthResolver(
      { provider: "openai" },
      { declaredOptions: [{ id: "model", type: "enum" }] },
    )
    const { registry } = baseDeps()
    const result = await spawnAgentSession(
      { registry, resolveAgentAdapter: resolver, loadDefaultsConfig: async () => undefined },
      {
        adapter: "codex",
        cwd: "/tmp",
        model: "gpt-5-codex",
        route: { gateway: "custom-openai", baseUrl: "https://api.openai.com/v1" },
      },
    )
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error("expected failure")
    expect(result.code).toBe("gateway_base_url_unsupported")
    expect(result.message).toContain("codex")
    expect(captured).toHaveLength(0)
  })

  it("an adapter that DOES declare base_url still gets it injected (unchanged)", async () => {
    const { resolver, captured } = makeAuthResolver({ modelDerivedApiKey: true }) // default: declares base_url
    const { registry } = baseDeps()
    const result = await spawnAgentSession(
      { registry, resolveAgentAdapter: resolver, loadDefaultsConfig: async () => undefined },
      {
        adapter: "opencode",
        cwd: "/tmp",
        model: "z-ai/glm-5.2",
        route: { gateway: "openrouter" },
        auth: { mode: "api-key" },
      },
    )
    expect(result.ok).toBe(true)
    expect(captured[0]?.options?.base_url).toBe("https://openrouter.ai/api")
  })
})

// ── D4 — a gateway credential must land in the env var the ADAPTER actually
// reads a bearer from, not the preset's conventional `keyEnv` (that's the
// OPERATOR'S providers-store lookup key, a different fact). claude-sdk /
// claude-code declare `gatewayAuth.setEnv: "ANTHROPIC_AUTH_TOKEN"`
// (D4-declaration-mechanism); an adapter with no such declaration (hermes)
// keeps the preset's own keyEnv — proving the fix is adapter-driven, not a
// blanket rename. ───────────────────────────────────────────────────────
describe("spawnAgentSession — D4: gateway credential lands in the adapter-declared env var", () => {
  beforeEach(() => {
    storeKeys.value = { openrouter: "sk-or-v1-test0000" }
  })

  const CLAUDE_SDK_DESC: AdapterAuthDescriptor = {
    provider: "anthropic",
    authSubscription: {
      setEnv: "ANTHROPIC_AUTH_TOKEN",
      conflictEnv: ["CLAUDE_CODE_OAUTH_TOKEN"],
    },
    gatewayAuth: { setEnv: "ANTHROPIC_AUTH_TOKEN" },
  }

  it("claude-sdk + openrouter gateway resolves setEnv: ANTHROPIC_AUTH_TOKEN (not OPENROUTER_API_KEY), base_url set, ANTHROPIC_API_KEY still scrubbed", async () => {
    const { resolver, captured } = makeAuthResolver(CLAUDE_SDK_DESC)
    const { registry } = baseDeps()
    const result = await spawnAgentSession(
      { registry, resolveAgentAdapter: resolver, loadDefaultsConfig: async () => undefined },
      {
        adapter: "claude-sdk",
        cwd: "/tmp",
        model: "x-ai/grok-4.5",
        route: { gateway: "openrouter" },
        auth: { mode: "api-key" },
      },
    )
    expect(result.ok).toBe(true)
    expect(captured[0]?.auth).toMatchObject({
      mode: "api-key",
      setEnv: "ANTHROPIC_AUTH_TOKEN",
      credential: "sk-or-v1-test0000",
    })
    expect(captured[0]?.auth?.setEnv).not.toBe("OPENROUTER_API_KEY")
    expect(captured[0]?.auth?.unsetEnv).toContain("ANTHROPIC_API_KEY")
    expect(captured[0]?.options?.base_url).toBe("https://openrouter.ai/api")
  })

  it("hermes + openrouter gateway KEEPS OPENROUTER_API_KEY (no gatewayAuth declared) — proves the fix is adapter-driven, not a blanket rename", async () => {
    const { resolver, captured } = makeAuthResolver(
      { provider: "openrouter" }, // hermes-like: fixed provider, NO gatewayAuth
      { declaredOptions: [{ id: "skills", type: "string" }], routeSelection: "derived-from-model" },
    )
    const { registry } = baseDeps()
    const result = await spawnAgentSession(
      { registry, resolveAgentAdapter: resolver, loadDefaultsConfig: async () => undefined },
      {
        adapter: "hermes",
        cwd: "/tmp",
        model: "x-ai/grok-4.5",
        route: { gateway: "openrouter" },
        auth: { mode: "api-key" },
      },
    )
    expect(result.ok).toBe(true)
    expect(captured[0]?.auth).toMatchObject({
      mode: "api-key",
      setEnv: "OPENROUTER_API_KEY",
      credential: "sk-or-v1-test0000",
    })
  })
})

// ── worktree isolation (agent_start.worktree + worktrees.isolation) ─────────
// Drives the side-effecting half through a STUB provisioner, so these stay
// git-free: they assert WHICH decision `spawnAgentSession` reached and WHERE
// the session ended up landing, not that git actually forked a tree. The pure
// decision matrix + config resolution is covered in worktree-isolation.test.ts.

/** A spy provisioner recording every request and returning `outcome` (or, for
 *  the failure case, throwing). */
function spyProvisioner(
  outcome: WorktreeProvisionOutcome | (() => Promise<never>),
): { provisionWorktree: WorktreeProvisioner; calls: Parameters<WorktreeProvisioner>[0][] } {
  const calls: Parameters<WorktreeProvisioner>[0][] = []
  const provisionWorktree: WorktreeProvisioner = vi.fn(async (req) => {
    calls.push(req)
    if (typeof outcome === "function") return outcome()
    return outcome
  })
  return { provisionWorktree, calls }
}

const pinMode =
  (mode: WorktreeIsolationMode): (() => Promise<WorktreeIsolationMode>) =>
  async () =>
    mode

describe("spawnAgentSession — worktree isolation", () => {
  const ORIGINAL = "/repo/checkout"
  const WORKTREE = "/root/repo/agent-abcd1234"
  const isolated: WorktreeProvisionOutcome = {
    isolated: true,
    cwd: WORKTREE,
    branch: "wt/agent-abcd1234",
  }

  it("on-request + worktree:true → provisions and lands the session in the worktree, never auto-reclaimable (explicit request)", async () => {
    const { registry, deps } = baseDeps()
    const { provisionWorktree, calls } = spyProvisioner(isolated)
    // async:false — this test is about the policy/auto-reclaim resolution,
    // not sync-vs-async timing (that's WP-H's own describe block below); pin
    // the old synchronous contract so the cwd lands before we assert on it.
    const result = await spawnAgentSession(
      { ...deps, provisionWorktree, resolveWorktreeIsolation: pinMode("on-request") },
      { adapter: "mock", cwd: ORIGINAL, worktree: { async: false }, label: "fix login" },
    )
    expect(result.ok).toBe(true)
    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({ cwd: ORIGINAL, labelHint: "fix login" })
    expect(registry.list()[0]?.cwd).toBe(WORKTREE)
    // The caller asked for this worktree explicitly — exit-time auto-reclaim
    // (session-spawn.ts's `worktreeAutoProvisioned`) must never touch it.
    expect(registry.list()[0]?.worktreeAutoProvisioned).toBeUndefined()
  })

  it.each([false, true])("starts a session while preparation is queued (async=%s)", async (asyncMode) => {
    const { registry, deps } = baseDeps()
    const state = { sources: "ready", deps: "queued", typescript: "queued" } as const
    const start = vi.fn<NonNullable<Extract<WorktreeProvisionOutcome, { isolated: true }>["preparation"]>["start"]>(
      (_signal, report) => report(state),
    )
    const { provisionWorktree } = spyProvisioner({
      isolated: true,
      cwd: WORKTREE,
      branch: "wt/agent-abcd1234",
      preparation: { state, start },
    })
    const result = await spawnAgentSession(
      { ...deps, provisionWorktree, resolveWorktreeIsolation: pinMode("on-request") },
      { adapter: "mock", cwd: ORIGINAL, worktree: { async: asyncMode } },
    )
    expect(result.ok).toBe(true)
    await vi.waitFor(() => {
      expect(registry.list()[0]).toMatchObject({
        cwd: WORKTREE,
        status: "running",
        worktreePreparation: state,
      })
    })
    expect(start).toHaveBeenCalledTimes(1)
  })

  it("hands the setup hooks the guard hook env (session id; shim PATH when the guard is on), sync and async", async () => {
    for (const async of [false, true]) {
      const { registry, deps } = baseDeps()
      const { provisionWorktree, calls } = spyProvisioner(isolated)
      const result = await spawnAgentSession(
        { ...deps, provisionWorktree, resolveWorktreeIsolation: pinMode("on-request") },
        { adapter: "mock", cwd: ORIGINAL, worktree: { async } },
      )
      expect(result.ok).toBe(true)
      await vi.waitFor(() => expect(calls).toHaveLength(1))
      const id = registry.list()[0]?.id
      // vitest.setup.ts turns the guard off, so only the session id rides along;
      // commandGuardHookEnv's own tests cover the shim PATH.
      expect(calls[0]?.env).toEqual({ AGENTPROTO_SESSION_ID: id })
    }
  })

  it("on-request + no field → never touches the provisioner, spawns in place", async () => {
    const { registry, deps } = baseDeps()
    const { provisionWorktree, calls } = spyProvisioner(isolated)
    const result = await spawnAgentSession(
      { ...deps, provisionWorktree, resolveWorktreeIsolation: pinMode("on-request") },
      { adapter: "mock", cwd: ORIGINAL },
    )
    expect(result.ok).toBe(true)
    expect(calls).toHaveLength(0)
    expect(registry.list()[0]?.cwd).toBe(ORIGINAL)
  })

  it("always → provisions even with no field, and marks the descriptor auto-provisioned (implicit)", async () => {
    const { registry, deps } = baseDeps()
    const { provisionWorktree, calls } = spyProvisioner(isolated)
    // No explicit `worktree` field at all — the ONLY way to exercise the
    // truly-implicit ("always" policy minted it, caller asked for nothing")
    // path, so it can't also pin `async: false` (that would itself make the
    // request explicit). Defaults to async instead — the cwd lands once the
    // background provisioning settles, so wait for it rather than asserting
    // immediately.
    const result = await spawnAgentSession(
      { ...deps, provisionWorktree, resolveWorktreeIsolation: pinMode("always") },
      { adapter: "mock", cwd: ORIGINAL },
    )
    expect(result.ok).toBe(true)
    expect(calls).toHaveLength(1)
    // Stamped on the descriptor synchronously, at registration — no need to
    // wait for it.
    expect(registry.list()[0]?.worktreeAutoProvisioned).toBe(true)
    await vi.waitFor(() => {
      expect(registry.list()[0]?.status).toBe("running")
    })
    expect(registry.list()[0]?.cwd).toBe(WORKTREE)
    // No explicit `worktree` field — the "always" policy minted this one on
    // its own, so it's a candidate for exit-time auto-reclaim.
    expect(registry.list()[0]?.worktreeAutoProvisioned).toBe(true)
  })

  it("always + a preparation → the implicit worktree stays reclaimable on exit", async () => {
    const { registry, deps } = baseDeps()
    const state = { sources: "ready", deps: "queued", typescript: "queued" } as const
    const start = vi.fn<NonNullable<Extract<WorktreeProvisionOutcome, { isolated: true }>["preparation"]>["start"]>()
    const { provisionWorktree } = spyProvisioner({ ...isolated, preparation: { state, start } })
    const result = await spawnAgentSession(
      { ...deps, provisionWorktree, resolveWorktreeIsolation: pinMode("always") },
      { adapter: "mock", cwd: ORIGINAL },
    )
    expect(result.ok).toBe(true)
    await vi.waitFor(() => {
      expect(registry.list()[0]?.status).toBe("running")
    })
    expect(start).toHaveBeenCalledTimes(1)
    expect(registry.list()[0]?.worktreeAutoProvisioned).toBe(true)
  })

  it("always + an explicit worktree field → still provisions, but NEVER marks it auto-provisioned", async () => {
    const { registry, deps } = baseDeps()
    const { provisionWorktree, calls } = spyProvisioner(isolated)
    const result = await spawnAgentSession(
      { ...deps, provisionWorktree, resolveWorktreeIsolation: pinMode("always") },
      { adapter: "mock", cwd: ORIGINAL, worktree: { slug: "pinned" } },
    )
    expect(result.ok).toBe(true)
    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({ cwd: ORIGINAL, slug: "pinned" })
    // The caller pinned this one explicitly, even though `always` would have
    // provisioned it anyway — exit-time auto-reclaim must leave it alone.
    expect(registry.list()[0]?.worktreeAutoProvisioned).toBeUndefined()
  })

  it("always + a cwd that is not in a git repo → spawns plain at the original cwd", async () => {
    const { registry, deps } = baseDeps()
    const { provisionWorktree, calls } = spyProvisioner({
      isolated: false,
      reason: "not-a-git-repo",
    })
    const result = await spawnAgentSession(
      { ...deps, provisionWorktree, resolveWorktreeIsolation: pinMode("always") },
      { adapter: "mock", cwd: ORIGINAL },
    )
    expect(result.ok).toBe(true)
    expect(calls).toHaveLength(1) // the provisioner ran and reported "nothing to isolate"
    expect(registry.list()[0]?.cwd).toBe(ORIGINAL)
  })

  it("never + explicit worktree → rejects loud, spawns nothing", async () => {
    const { registry, deps } = baseDeps()
    const { provisionWorktree, calls } = spyProvisioner(isolated)
    const result = await spawnAgentSession(
      { ...deps, provisionWorktree, resolveWorktreeIsolation: pinMode("never") },
      { adapter: "mock", cwd: ORIGINAL, worktree: true },
    )
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error("expected failure")
    expect(result.code).toBe("worktree_disabled")
    expect(calls).toHaveLength(0)
    expect(registry.list()).toHaveLength(0)
  })

  it("nested spawn (depth > 0) inherits the parent's ground — no second worktree even under always", async () => {
    const { registry, deps } = baseDeps()
    const { provisionWorktree, calls } = spyProvisioner(isolated)
    const activeCwd = "/repo/active-workspace"
    const parentCwd = ORIGINAL
    const previousConfig = wsConfigState.value
    wsConfigState.value = {
      version: 1,
      active: "active",
      workspaces: [
        {
          slug: "parent",
          path: parentCwd,
          addedAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
        {
          slug: "active",
          path: activeCwd,
          addedAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
      ],
    }
    const callerScope: OrchestratorScope = {
      token: "tok",
      tools: new Set(["agent_start"]),
      ownerSessionId: "parent",
      depth: 0,
      maxDepth: 3,
      maxChildren: 8,
      role: "supervisor",
    }
    try {
      const parent = await spawnAgentSession(deps, { adapter: "mock", cwd: parentCwd })
      expect(parent.ok).toBe(true)
      if (!parent.ok) throw new Error("expected success")
      callerScope.ownerSessionId = parent.descriptor.id

      const result = await spawnAgentSession(
        { ...deps, callerScope, provisionWorktree, resolveWorktreeIsolation: pinMode("always") },
        { adapter: "mock" },
      )
      expect(result.ok).toBe(true)
      if (!result.ok) throw new Error("expected success")
      expect(calls).toHaveLength(0)
      expect(result.descriptor.cwd).toBe(parentCwd)
      expect(result.descriptor.cwd).not.toBe(activeCwd)
      expect(registry.get(result.descriptor.id)?.cwd).toBe(parentCwd)
      expect(registry.list()[0]?.cwd).toBe(parentCwd)
    } finally {
      wsConfigState.value = previousConfig
    }
  })

  it("nested spawn with an EXPLICIT worktree request → rejects loud, spawns nothing", async () => {
    const { registry, deps } = baseDeps()
    const { provisionWorktree, calls } = spyProvisioner(isolated)
    const callerScope: OrchestratorScope = {
      token: "tok",
      tools: new Set(["agent_start"]),
      ownerSessionId: "parent",
      depth: 0,
      maxDepth: 3,
      maxChildren: 8,
      role: "supervisor",
    }
    const parent = await spawnAgentSession(deps, { adapter: "mock", cwd: ORIGINAL })
    expect(parent.ok).toBe(true)
    if (!parent.ok) throw new Error("expected success")
    callerScope.ownerSessionId = parent.descriptor.id

    // childDepth = 1 here; an explicit `worktree: true` asked for isolation the
    // nested spawn can't provision, so it must fail loud rather than silently
    // running in the shared (parent's) checkout.
    const result = await spawnAgentSession(
      { ...deps, callerScope, provisionWorktree, resolveWorktreeIsolation: pinMode("on-request") },
      { adapter: "mock", cwd: ORIGINAL, worktree: true },
    )
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error("expected failure")
    expect(result.code).toBe("worktree_disabled")
    expect(result.message).toContain("nested")
    expect(result.message).toContain("sandbox")
    expect(calls).toHaveLength(0)
    // Only the parent booted; the rejected child spawned nothing.
    expect(registry.list()).toHaveLength(1)
  })

  it("provision required but no provisioner wired → worktree_provisioner_not_enabled", async () => {
    const { registry, deps } = baseDeps()
    const result = await spawnAgentSession(
      { ...deps, resolveWorktreeIsolation: pinMode("always") },
      { adapter: "mock", cwd: ORIGINAL },
    )
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error("expected failure")
    expect(result.code).toBe("worktree_provisioner_not_enabled")
    expect(registry.list()).toHaveLength(0)
  })

  it("a throwing provisioner → worktree_provision_failed, no session", async () => {
    const { registry, deps } = baseDeps()
    const { provisionWorktree } = spyProvisioner(async () => {
      throw new Error("git worktree add exploded")
    })
    // async:false — pins the synchronous ok/fail contract this test is
    // actually about (the async equivalent, "a provisioning failure ends the
    // session in status 'error'", already has its own coverage in the WP-F
    // describe block below).
    const result = await spawnAgentSession(
      { ...deps, provisionWorktree, resolveWorktreeIsolation: pinMode("on-request") },
      { adapter: "mock", cwd: ORIGINAL, worktree: { async: false } },
    )
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error("expected failure")
    expect(result.code).toBe("worktree_provision_failed")
    expect(result.message).toContain("git worktree add exploded")
    expect(registry.list()).toHaveLength(0)
  })

  it("forwards an explicit slug + base to the provisioner", async () => {
    const { deps } = baseDeps()
    const { provisionWorktree, calls } = spyProvisioner(isolated)
    const result = await spawnAgentSession(
      { ...deps, provisionWorktree, resolveWorktreeIsolation: pinMode("on-request") },
      {
        adapter: "mock",
        cwd: ORIGINAL,
        worktree: { slug: "my-slug", base: "origin/dev" },
      },
    )
    expect(result.ok).toBe(true)
    expect(calls[0]).toMatchObject({ slug: "my-slug", base: "origin/dev" })
  })

  it("an idempotent retry provisions exactly once (dedup happens on the original cwd)", async () => {
    const { deps } = baseDeps()
    const { provisionWorktree, calls } = spyProvisioner(isolated)
    const shared = {
      ...deps,
      provisionWorktree,
      resolveWorktreeIsolation: pinMode("on-request"),
    }
    const input = {
      adapter: "mock",
      cwd: ORIGINAL,
      worktree: true as const,
      idempotencyKey: "same-spawn",
    }
    const first = await spawnAgentSession(shared, input)
    const second = await spawnAgentSession(shared, input)
    expect(first.ok).toBe(true)
    expect(second.ok).toBe(true)
    if (second.ok) expect(second.deduped).toBe(true)
    expect(calls).toHaveLength(1)
  })

  it("is skipped entirely for a sandbox spawn (the box already isolates)", async () => {
    const { registry, deps } = baseDeps()
    const { provisionWorktree, calls } = spyProvisioner(isolated)
    // No `resolveSandboxProvider` wired ⇒ the sandbox branch fails — but the
    // point is the worktree provisioner was NEVER consulted despite `always`.
    const result = await spawnAgentSession(
      { ...deps, provisionWorktree, resolveWorktreeIsolation: pinMode("always") },
      { adapter: "mock", cwd: ORIGINAL, sandbox: "local" },
    )
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error("expected failure")
    expect(result.code).toBe("sandbox_provider_not_found")
    expect(calls).toHaveLength(0)
    // The failed boot leaves its settled error row visible, never a live
    // session: the worktree provisioner was still never consulted.
    const rows = registry.list()
    expect(rows).toHaveLength(1)
    expect(rows[0]?.status).toBe("error")
  })

  // ── WP-H: label+cwd collision refuses (synchronous path) ────────────────
  it("two SYNCHRONOUS worktree spawns, same label+cwd, different prompts (the incident retry) — the second is refused, handed back the FIRST session's descriptor, never forks a second process", async () => {
    const startSession = vi.fn(async () => fakeAgentSession())
    const { registry, deps } = baseDeps({ resolveAgentAdapter: makeResolver(startSession) })
    const { provisionWorktree } = spyProvisioner(isolated)
    const shared = { ...deps, provisionWorktree, resolveWorktreeIsolation: pinMode("on-request") }
    const input = {
      adapter: "mock",
      cwd: ORIGINAL,
      worktree: { slug: "retry", async: false } as const,
      label: "fix login",
    }

    const first = await spawnAgentSession(shared, { ...input, prompt: "do the thing" })
    expect(first.ok).toBe(true)
    if (!first.ok) throw new Error("expected success")

    const second = await spawnAgentSession(shared, {
      ...input,
      prompt: "you are already in an isolated git worktree, continue from there",
    })
    expect(second.ok).toBe(true)
    if (!second.ok) throw new Error("expected success")
    expect(second.descriptor.id).toBe(first.descriptor.id)
    expect(second.deduped).toBe(true)
    expect(second.dedupeSource).toBe("worktree-cwd")
    expect(startSession).toHaveBeenCalledTimes(1)
    expect(registry.list()).toHaveLength(1)
  })

  it("does NOT refuse when the two worktree spawns landing in the same cwd carry DIFFERENT labels — that's the exercised parallel-fan-out shape, not the incident", async () => {
    const startSession = vi.fn(async () => fakeAgentSession())
    const { registry, deps } = baseDeps({ resolveAgentAdapter: makeResolver(startSession) })
    const { provisionWorktree } = spyProvisioner(isolated)
    const shared = { ...deps, provisionWorktree, resolveWorktreeIsolation: pinMode("on-request") }

    const first = await spawnAgentSession(shared, {
      adapter: "mock",
      cwd: ORIGINAL,
      worktree: { async: false },
      label: "worker-a",
    })
    const second = await spawnAgentSession(shared, {
      adapter: "mock",
      cwd: ORIGINAL,
      worktree: { async: false },
      label: "worker-b",
    })
    expect(first.ok).toBe(true)
    expect(second.ok).toBe(true)
    if (!first.ok || !second.ok) throw new Error("expected success")
    expect(second.deduped).toBeUndefined()
    expect(second.descriptor.id).not.toBe(first.descriptor.id)
    expect(registry.list()).toHaveLength(2)
  })

  it("does NOT refuse when NEITHER worktree spawn carries a label, even landing in the same cwd — cwd alone stays too noisy to key off, same boundary as the general backstop", async () => {
    const startSession = vi.fn(async () => fakeAgentSession())
    const { registry, deps } = baseDeps({ resolveAgentAdapter: makeResolver(startSession) })
    const { provisionWorktree } = spyProvisioner(isolated)
    const shared = { ...deps, provisionWorktree, resolveWorktreeIsolation: pinMode("on-request") }

    const first = await spawnAgentSession(shared, { adapter: "mock", cwd: ORIGINAL, worktree: { async: false } })
    const second = await spawnAgentSession(shared, { adapter: "mock", cwd: ORIGINAL, worktree: { async: false } })
    expect(first.ok).toBe(true)
    expect(second.ok).toBe(true)
    if (!first.ok || !second.ok) throw new Error("expected success")
    expect(second.deduped).toBeUndefined()
    expect(second.descriptor.id).not.toBe(first.descriptor.id)
    expect(registry.list()).toHaveLength(2)
  })
})

// ── async worktree provisioning (WP-F) ──────────────────────────────────
// `worktree.async` returns a real, registered session before `git worktree
// add` + the setup hooks finish, provisioning in the background — the fix
// for the actual root cause #803/#805 mitigated from the retry side (no
// session id existed yet for a retry to dedupe against). These drive a
// CONTROLLABLE (deferred) provisioner so the test can observe the window
// between "session registered" and "provisioning settles".
function deferred<T>(): {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (err: unknown) => void
} {
  let resolve!: (value: T) => void
  let reject!: (err: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function deferredProvisioner(): {
  provisionWorktree: WorktreeProvisioner
  calls: Parameters<WorktreeProvisioner>[0][]
  resolve: (outcome: WorktreeProvisionOutcome) => void
  reject: (err: unknown) => void
} {
  const calls: Parameters<WorktreeProvisioner>[0][] = []
  const d = deferred<WorktreeProvisionOutcome>()
  const provisionWorktree: WorktreeProvisioner = vi.fn(async req => {
    calls.push(req)
    return d.promise
  })
  return { provisionWorktree, calls, resolve: d.resolve, reject: d.reject }
}

// F34b (live 2026-09-26): a plain workflow agent step sat with no session
// while same-adapter worktree spawns were mid-provision. The wait turned out
// to be npm's own `npx` tree scan (see driver-agent-cli's npx-fast-path) —
// but the daemon side must keep the invariant this pins: a spawn that needs
// no worktree never waits on another session's provisioning, whichever door
// (agent_start / a workflow agent step) it comes through.
describe("spawnAgentSession — a plain spawn never waits on another session's worktree provisioning (F34b)", () => {
  const REPO = "/repo/checkout"

  it("agent_start without a worktree and a workflow agent step both come up while a same-adapter provision hangs", async () => {
    const startSession = vi.fn(async () => fakeAgentSession())
    const { registry, deps } = baseDeps({ resolveAgentAdapter: makeResolver(startSession) })
    // Never settles on its own — the stand-in for a ~10 min pnpm install+build.
    const { provisionWorktree, calls, resolve } = deferredProvisioner()
    const withProvisioner = { ...deps, provisionWorktree, resolveWorktreeIsolation: pinMode("on-request") }

    const provisioning = await spawnAgentSession(withProvisioner, {
      adapter: "mock",
      cwd: REPO,
      worktree: { async: true },
      label: "slow-worktree",
    })
    if (!provisioning.ok) throw new Error("expected success")
    expect(calls).toHaveLength(1)
    expect(registry.get(provisioning.descriptor.id)?.status).toBe("starting")

    const plain = await spawnAgentSession(withProvisioner, {
      adapter: "mock",
      cwd: `${REPO}/projects/app`,
      label: "plain",
    })
    if (!plain.ok) throw new Error("expected success")
    expect(registry.get(plain.descriptor.id)?.status).toBe("running")

    const host = new SessionsRegistryAgentHost(registry, createSessionEventBus(), makeResolver(startSession))
    const stepSessionId = await host.spawn("mock", { cwd: `${REPO}/projects/app`, stepId: "summarize" })
    expect(registry.get(stepSessionId)?.status).toBe("running")

    // Both came up with the provision STILL in flight, and neither touched it.
    expect(registry.get(provisioning.descriptor.id)?.status).toBe("starting")
    expect(calls).toHaveLength(1)
    expect(startSession).toHaveBeenCalledTimes(2)

    resolve({ isolated: true, cwd: "/root/repo/slow-worktree", branch: "wt/slow-worktree" })
    await vi.waitFor(() => {
      expect(registry.get(provisioning.descriptor.id)?.status).toBe("running")
    })
  })
})

describe("spawnAgentSession — async worktree provisioning (WP-F)", () => {
  const ORIGINAL = "/repo/checkout"
  const WORKTREE = "/root/repo/agent-abcd1234"
  const isolated: WorktreeProvisionOutcome = {
    isolated: true,
    cwd: WORKTREE,
    branch: "wt/agent-abcd1234",
  }

  it("returns a registered, starting session BEFORE the provisioner settles, then flips to running once it does", async () => {
    const startSession = vi.fn(async () => fakeAgentSession())
    const resolveAgentAdapter: AgentAdapterResolver = async () => ({
      startSession,
      commandPreview: "mock-adapter",
      routeSelection: "derived-from-model",
      authDescriptor: { provider: "openrouter" },
    })
    const { registry, deps } = baseDeps({ resolveAgentAdapter })
    const { provisionWorktree, calls, resolve } = deferredProvisioner()

    const result = await spawnAgentSession(
      { ...deps, provisionWorktree, resolveWorktreeIsolation: pinMode("on-request") },
      { adapter: "mock", cwd: ORIGINAL, worktree: { async: true }, label: "fix login" },
    )

    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error("expected success")
    // The provisioner was invoked (the background task started)…
    expect(calls).toHaveLength(1)
    // …but `agent_start` did not wait for it.
    expect(startSession).not.toHaveBeenCalled()
    expect(result.descriptor.status).toBe("starting")
    expect(registry.get(result.descriptor.id)).toMatchObject({
      status: "starting",
      routeSelection: "derived-from-model",
      adapterProvider: "openrouter",
    })

    resolve(isolated)
    await vi.waitFor(() => {
      expect(registry.get(result.descriptor.id)?.status).toBe("running")
    })
    expect(startSession).toHaveBeenCalledTimes(1)
    expect(registry.get(result.descriptor.id)?.cwd).toBe(WORKTREE)
  })

  it("a default the harness did not serve: the record made before the start is corrected, and warned about", async () => {
    // A gateway model on an Anthropic-wire adapter: the default alone sets a route.
    const DEFAULT = "moonshot/kimi-k2.6"
    storeKeys.value = {}
    const resolveAgentAdapter = (async () => ({
      startSession: async () => ({
        ...fakeAgentSession(),
        modelApplyRejection: { requested: DEFAULT, reason: `model not found: ${DEFAULT}` },
        availableConfigOptions: [{ id: "model", currentValue: "opencode/big-pickle" }],
      }),
      commandPreview: "mock-adapter",
      authDescriptor: { provider: "anthropic", modelDerivedApiKey: true },
      defaultModel: DEFAULT,
      routeSelection: "derived-from-model",
    })) as unknown as AgentAdapterResolver
    const { registry, deps } = baseDeps({ resolveAgentAdapter })
    const warn = vi.spyOn(registry, "emitHarnessWarning")
    const { provisionWorktree, resolve } = deferredProvisioner()
    const result = await spawnAgentSession(
      { ...deps, provisionWorktree, resolveWorktreeIsolation: pinMode("on-request") },
      { adapter: "opencode", cwd: ORIGINAL, worktree: { async: true } },
    )
    if (!result.ok) throw new Error("expected success")
    const id = result.descriptor.id
    const early = { ...registry.get(id) }
    expect(early.model).toBe(DEFAULT)
    expect(early.route).toEqual({ gateway: "moonshot" })
    expect(early.contextSize).toBe(catalogContextWindow(DEFAULT))

    resolve(isolated)
    await vi.waitFor(() => expect(registry.get(id)?.status).toBe("running"))
    const desc = registry.get(id)
    expect(desc).toMatchObject({ model: "opencode/big-pickle", activeModel: "opencode/big-pickle" })
    expect(desc?.modelApplyRejection?.requested).toBe(DEFAULT)
    expect(desc?.route).toBeUndefined()
    // The window follows the model that runs, not the default that gave way.
    expect(desc?.contextSize).toBe(catalogContextWindow("opencode/big-pickle"))
    expect(desc?.contextSize).not.toBe(early.contextSize)
    expect(warn).toHaveBeenCalledWith(id, [expect.stringContaining('running "opencode/big-pickle"')], undefined)
  })

  // E75: executor PRs opened from daemon worktrees carried no provenance
  // footer. The async branch started the driver with no `env` at all, so
  // the child had neither its identity vars nor the `gh` provenance shim on
  // PATH (`provenance.wrapGh`), and its own `gh pr create` went unstamped.
  it("hands the driver the same identity + gh provenance shim env as a synchronous spawn", async () => {
    const startSession = vi.fn(async (_opts: { env?: Record<string, string> }) =>
      fakeAgentSession(),
    )
    const { deps } = baseDeps({ resolveAgentAdapter: makeResolver(startSession) })
    const { provisionWorktree, resolve } = deferredProvisioner()

    const result = await spawnAgentSession(
      {
        ...deps,
        provisionWorktree,
        resolveWorktreeIsolation: pinMode("on-request"),
        resolveProvenanceWrapGh: async () => true,
      },
      {
        adapter: "mock",
        cwd: ORIGINAL,
        worktree: { async: true },
        workspaceSlug: "real-workspace",
      },
    )
    if (!result.ok) throw new Error("expected success")
    resolve(isolated)
    await vi.waitFor(() => expect(startSession).toHaveBeenCalledTimes(1))

    const env = startSession.mock.calls[0]?.[0]?.env
    expect(env).toMatchObject({
      [SESSION_ID_ENV]: result.descriptor.id,
      [WORKSPACE_SLUG_ENV]: "real-workspace",
      AGENTPROTO_GH_PROVENANCE: "1",
      AGENTPROTO_ADAPTER: "mock",
    })
    expect(env?.PATH?.split(":")[0]).toMatch(/\.agentproto\/shims$/)
  })

  it("a provisioning failure ends the session in status \"error\" with a readable lastError — never stuck in \"starting\"", async () => {
    const startSession = vi.fn(async () => fakeAgentSession())
    const { registry, deps } = baseDeps({ resolveAgentAdapter: makeResolver(startSession) })
    const { provisionWorktree, reject } = deferredProvisioner()

    const result = await spawnAgentSession(
      { ...deps, provisionWorktree, resolveWorktreeIsolation: pinMode("on-request") },
      { adapter: "mock", cwd: ORIGINAL, worktree: { async: true } },
    )
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error("expected success")
    expect(registry.get(result.descriptor.id)?.status).toBe("starting")

    reject(new Error("git worktree add: branch already exists"))
    await vi.waitFor(() => {
      expect(registry.get(result.descriptor.id)?.status).toBe("error")
    })
    expect(registry.get(result.descriptor.id)?.lastError).toContain(
      "branch already exists",
    )
    expect(startSession).not.toHaveBeenCalled()
  })

  it("a driver spawn failure AFTER provisioning succeeds also ends in status \"error\"", async () => {
    const startSession = vi.fn().mockRejectedValueOnce(new Error("adapter boot failed"))
    const { registry, deps } = baseDeps({ resolveAgentAdapter: makeResolver(startSession) })
    const { provisionWorktree } = spyProvisioner(isolated)

    const result = await spawnAgentSession(
      { ...deps, provisionWorktree, resolveWorktreeIsolation: pinMode("on-request") },
      { adapter: "mock", cwd: ORIGINAL, worktree: { async: true } },
    )
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error("expected success")

    await vi.waitFor(() => {
      expect(registry.get(result.descriptor.id)?.status).toBe("error")
    })
    expect(registry.get(result.descriptor.id)?.lastError).toContain("adapter boot failed")
  })

  it("`worktree.async` + `wait` is rejected outright — no session created", async () => {
    const startSession = vi.fn(async () => fakeAgentSession())
    const { registry, deps } = baseDeps({ resolveAgentAdapter: makeResolver(startSession) })
    const { provisionWorktree, calls } = spyProvisioner(isolated)

    const result = await spawnAgentSession(
      { ...deps, provisionWorktree, resolveWorktreeIsolation: pinMode("on-request") },
      { adapter: "mock", cwd: ORIGINAL, worktree: { async: true }, wait: true, prompt: "hi" },
    )
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error("expected failure")
    expect(result.code).toBe("worktree_async_wait_conflict")
    expect(calls).toHaveLength(0)
    expect(registry.list()).toHaveLength(0)
  })

  it("the initial prompt is held until the tree + driver session exist, never dispatched into an unbuilt tree", async () => {
    let promptedAt: "before" | "after" | undefined
    const startSession = vi.fn(async () => fakeAgentSession())
    const { registry, deps } = baseDeps({ resolveAgentAdapter: makeResolver(startSession) })
    const { provisionWorktree, resolve } = deferredProvisioner()

    const result = await spawnAgentSession(
      { ...deps, provisionWorktree, resolveWorktreeIsolation: pinMode("on-request") },
      { adapter: "mock", cwd: ORIGINAL, worktree: { async: true }, prompt: "do the thing" },
    )
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error("expected success")
    // No turn dispatched yet — the descriptor carries no adapterSessionId
    // (only set once `startSession` has actually run) and is still busy-free.
    expect(registry.get(result.descriptor.id)?.adapterSessionId).toBeUndefined()
    promptedAt = "before"

    resolve(isolated)
    await vi.waitFor(() => {
      expect(registry.get(result.descriptor.id)?.status).toBe("running")
    })
    expect(startSession).toHaveBeenCalledTimes(1)
    promptedAt = "after"
    expect(promptedAt).toBe("after")
  })

  // ── the regression this PR exists to prevent ──────────────────────────
  // A retry arriving WHILE the background worktree provisioning is still in
  // flight must dedupe against the already-registered session, not fork a
  // second `git worktree add` (the exact incident #803/#805 mitigated from
  // the retry side — this treats the wait that provokes it instead).
  it("a retry arriving mid-provision dedupes against the SAME session instead of forking a second provision", async () => {
    const startSession = vi.fn(async () => fakeAgentSession())
    const { registry, deps } = baseDeps({ resolveAgentAdapter: makeResolver(startSession) })
    const { provisionWorktree, calls, resolve } = deferredProvisioner()
    const input = {
      adapter: "mock",
      cwd: ORIGINAL,
      worktree: { async: true },
      idempotencyKey: "req-async-retry",
    }
    const shared = { ...deps, provisionWorktree, resolveWorktreeIsolation: pinMode("on-request") }

    const first = await spawnAgentSession(shared, input)
    expect(first.ok).toBe(true)
    if (!first.ok) throw new Error("expected success")
    // Provisioning has started but not settled yet.
    expect(calls).toHaveLength(1)
    expect(registry.get(first.descriptor.id)?.status).toBe("starting")

    // The retry: same idempotencyKey, arriving while provisioning is still
    // in flight. Must dedupe immediately — NOT call the provisioner again,
    // NOT block on the in-flight provisioning.
    const second = await spawnAgentSession(shared, input)
    expect(second.ok).toBe(true)
    if (!second.ok) throw new Error("expected success")
    expect(second.deduped).toBe(true)
    expect(second.descriptor.id).toBe(first.descriptor.id)
    expect(calls).toHaveLength(1) // still exactly one provision attempt
    expect(registry.list()).toHaveLength(1) // still exactly one session

    // Let provisioning + the driver spawn actually finish.
    resolve(isolated)
    await vi.waitFor(() => {
      expect(registry.get(first.descriptor.id)?.status).toBe("running")
    })
    expect(startSession).toHaveBeenCalledTimes(1) // exactly one process, ever
    expect(registry.list()).toHaveLength(1)
  })

  it("an explicit `async: false` still takes the old synchronous path, even under the new async-by-default policy", async () => {
    // WP-H flipped the default to async; `async: false` is the escape hatch
    // back to the pre-existing synchronous contract: `spawnAgentSession`
    // still blocks on provisioning and the descriptor is "running" (never
    // "starting") by the time it returns.
    const startSession = vi.fn(async () => fakeAgentSession())
    const { registry, deps } = baseDeps({ resolveAgentAdapter: makeResolver(startSession) })
    const { provisionWorktree, calls } = spyProvisioner(isolated)

    const result = await spawnAgentSession(
      { ...deps, provisionWorktree, resolveWorktreeIsolation: pinMode("on-request") },
      { adapter: "mock", cwd: ORIGINAL, worktree: { async: false } },
    )
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error("expected success")
    expect(result.descriptor.status).toBe("running")
    expect(calls).toHaveLength(1)
    expect(startSession).toHaveBeenCalledTimes(1)
    expect(registry.get(result.descriptor.id)?.cwd).toBe(WORKTREE)
  })

  // ── WP-H: async is now the DEFAULT ─────────────────────────────────────
  it("default (no `async` field at all, no `wait`) now takes the async path — returns \"starting\" before the provisioner settles", async () => {
    const startSession = vi.fn(async () => fakeAgentSession())
    const { registry, deps } = baseDeps({ resolveAgentAdapter: makeResolver(startSession) })
    const { provisionWorktree, calls, resolve } = deferredProvisioner()

    const result = await spawnAgentSession(
      { ...deps, provisionWorktree, resolveWorktreeIsolation: pinMode("on-request") },
      { adapter: "mock", cwd: ORIGINAL, worktree: { slug: "my-feature" }, label: "fix login" },
    )

    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error("expected success")
    expect(calls).toHaveLength(1)
    expect(startSession).not.toHaveBeenCalled()
    expect(result.descriptor.status).toBe("starting")

    resolve(isolated)
    await vi.waitFor(() => {
      expect(registry.get(result.descriptor.id)?.status).toBe("running")
    })
    expect(registry.get(result.descriptor.id)?.cwd).toBe(WORKTREE)
  })

  it("`wait` with no explicit `async` falls back to the synchronous path by default — no worktree_async_wait_conflict", async () => {
    const startSession = vi.fn(async () => fakeAgentSession())
    const { registry, deps } = baseDeps({ resolveAgentAdapter: makeResolver(startSession) })
    const { provisionWorktree, calls } = spyProvisioner(isolated)

    const result = await spawnAgentSession(
      { ...deps, provisionWorktree, resolveWorktreeIsolation: pinMode("on-request") },
      { adapter: "mock", cwd: ORIGINAL, worktree: true, wait: true, prompt: "hi" },
    )

    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error("expected success")
    expect(calls).toHaveLength(1)
    expect(result.descriptor.status).toBe("running")
    expect(registry.get(result.descriptor.id)?.cwd).toBe(WORKTREE)
  })

  it("`wait` + an EXPLICIT `async: true` is still rejected outright (unchanged) — the default fallback never masks a deliberate conflicting request", async () => {
    const startSession = vi.fn(async () => fakeAgentSession())
    const { registry, deps } = baseDeps({ resolveAgentAdapter: makeResolver(startSession) })
    const { provisionWorktree, calls } = spyProvisioner(isolated)

    const result = await spawnAgentSession(
      { ...deps, provisionWorktree, resolveWorktreeIsolation: pinMode("on-request") },
      { adapter: "mock", cwd: ORIGINAL, worktree: { async: true }, wait: true, prompt: "hi" },
    )

    expect(result.ok).toBe(false)
    if (result.ok) throw new Error("expected failure")
    expect(result.code).toBe("worktree_async_wait_conflict")
    expect(calls).toHaveLength(0)
    expect(registry.list()).toHaveLength(0)
  })

  // ── WP-H: label+cwd collision refuses instead of warning, for a spawn
  // that actually landed in an isolated worktree ─────────────────────────
  it("two ASYNC worktree spawns, same label+cwd, different prompts (the exact incident retry) — only one goes live; the retry settles as an error pointing at it, never a second live agent", async () => {
    const startSession = vi.fn(async () => fakeAgentSession())
    const { registry, deps } = baseDeps({ resolveAgentAdapter: makeResolver(startSession) })
    const { provisionWorktree } = spyProvisioner(isolated)
    const shared = { ...deps, provisionWorktree, resolveWorktreeIsolation: pinMode("on-request") }
    const input = {
      adapter: "mock",
      cwd: ORIGINAL,
      worktree: { slug: "retry", async: true } as const,
      label: "fix login",
    }

    const first = await spawnAgentSession(shared, { ...input, prompt: "do the thing" })
    expect(first.ok).toBe(true)
    if (!first.ok) throw new Error("expected success")
    await vi.waitFor(() => {
      expect(registry.get(first.descriptor.id)?.status).toBe("running")
    })

    // The retry: same label+cwd, DIFFERENT prompt (the caller now knows the
    // worktree exists) — the implicit dedupe key differs, so it reaches this
    // spawn's own worktree provisioning, lands in the SAME worktree, and
    // must be refused there instead of becoming a second live agent.
    const second = await spawnAgentSession(shared, {
      ...input,
      prompt: "you are already in an isolated git worktree, continue from there",
    })
    expect(second.ok).toBe(true)
    if (!second.ok) throw new Error("expected success")
    expect(second.descriptor.id).not.toBe(first.descriptor.id)

    await vi.waitFor(() => {
      expect(registry.get(second.descriptor.id)?.status).toBe("error")
    })
    expect(registry.get(second.descriptor.id)?.lastError).toContain(first.descriptor.id)
    expect(startSession).toHaveBeenCalledTimes(1)
    expect(registry.list().filter(s => s.status === "running")).toHaveLength(1)
  })
})

// ── nested implicit-in-place into a shared, DIRTY cwd (loud, not silent) ───
// #622 closed the EXPLICIT-request-at-depth hole (reject). This closes the
// remaining one: an implicit (no `worktree`) nested spawn silently ran in
// place in its inherited cwd, even when that cwd is a live, dirty, shared
// checkout. It still spawns (in-place is legitimate), but now surfaces a
// `warnings` entry — unless the caller acknowledges via `allowSharedCwd`.
// These drive the REAL git dirty-check (`isSharedDirtyCwd`), so each stands
// up a throwaway git repo on disk.
describe("spawnAgentSession — nested spawn into a shared dirty cwd warns", () => {
  const dirs: string[] = []
  function gitRepo(dirty: boolean): string {
    const dir = mkdtempSync(join(tmpdir(), "agentproto-sharedcwd-"))
    dirs.push(dir)
    execFileSync("git", ["init", "-q"], { cwd: dir })
    if (dirty) writeFileSync(join(dir, "dirty.txt"), "uncommitted work\n")
    return dir
  }
  const nestedScope = (): OrchestratorScope => ({
    token: "tok",
    tools: new Set(["agent_start"]),
    ownerSessionId: "parent",
    depth: 0, // childDepth = 1 ⇒ nested
    maxDepth: 3,
    maxChildren: 8,
    role: "supervisor",
  })

  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
  })

  it("nested + dirty shared cwd + no worktree/sandbox → still spawns, WITH a warning", async () => {
    const { registry, deps } = baseDeps()
    const cwd = gitRepo(true)
    const result = await spawnAgentSession(
      { ...deps, callerScope: nestedScope() },
      { adapter: "mock", cwd },
    )
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error("expected spawn")
    expect(registry.list()[0]?.cwd).toBe(cwd) // spawned in place
    expect(result.warnings).toBeDefined()
    expect(result.warnings?.join("\n")).toContain("UNCOMMITTED")
    expect(result.warnings?.join("\n")).toContain("allowSharedCwd")
  })

  it("nested + dirty shared cwd + allowSharedCwd → spawns with NO warning (ack silences it)", async () => {
    const { deps } = baseDeps()
    const cwd = gitRepo(true)
    const result = await spawnAgentSession(
      { ...deps, callerScope: nestedScope() },
      { adapter: "mock", cwd, allowSharedCwd: true },
    )
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error("expected spawn")
    expect(result.warnings).toBeUndefined()
  })

  it("nested + CLEAN git cwd → no warning", async () => {
    const { deps } = baseDeps()
    const cwd = gitRepo(false)
    const result = await spawnAgentSession(
      { ...deps, callerScope: nestedScope() },
      { adapter: "mock", cwd },
    )
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error("expected spawn")
    expect(result.warnings).toBeUndefined()
  })

  it("ROOT (depth 0) spawn into a primary checkout → the guard warns by default, allowSharedCwd silences it", async () => {
    const { deps } = baseDeps()
    const cwd = gitRepo(false)
    const warned = await spawnAgentSession(deps, { adapter: "mock", cwd })
    expect(warned.ok).toBe(true)
    if (!warned.ok) throw new Error("expected spawn")
    expect(warned.warnings?.join("\n")).toContain("PRIMARY checkout")
    const acked = await spawnAgentSession(deps, { adapter: "mock", cwd, allowSharedCwd: true })
    expect(acked.ok && acked.warnings).toBeFalsy()
  })

  it("ROOT (depth 0) spawn into a primary checkout → rejected under sharedCheckout=reject", async () => {
    const { deps } = baseDeps()
    const result = await spawnAgentSession(
      { ...deps, resolveSharedCheckoutPolicy: async () => "reject" },
      { adapter: "mock", cwd: gitRepo(false) },
    )
    expect(result.ok).toBe(false)
  })

  it("ROOT (depth 0) spawn into a dirty cwd → no dirty-tree warning (behaviour unchanged, guard off)", async () => {
    const { deps: baseD } = baseDeps()
    const deps = { ...baseD, resolveSharedCheckoutPolicy: async () => "allow" as const }
    const cwd = gitRepo(true)
    const result = await spawnAgentSession(deps, { adapter: "mock", cwd })
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error("expected spawn")
    expect(result.warnings).toBeUndefined()
  })
})

// ── worktree explicit-repo guard (regression: agent_start with no cwd/
// workspaceSlug must never silently worktree whatever the daemon's active
// workspace happens to be) ───────────────────────────────────────────────
//
// Reproduces the production incident: `agent_start` (and `POST
// /sessions/agent`) called with `worktree: {...}` but NEITHER `cwd` NOR
// `workspaceSlug` — the daemon resolved `cwd` from its active workspace,
// which at that moment was an unrelated client repo, and cut a real
// worktree + branch there. The fix requires the caller to name the repo
// (`cwd` or `workspaceSlug`) whenever a worktree is actually going to be
// provisioned; the active-workspace fallback still resolves `cwd` for a
// PLAIN (non-worktree) spawn exactly as before.
describe("spawnAgentSession — worktree explicit-repo guard", () => {
  const ORIGINAL = "/repo/checkout"
  const isolated: WorktreeProvisionOutcome = {
    isolated: true,
    cwd: "/root/repo/agent-abcd1234",
    branch: "wt/agent-abcd1234",
  }

  beforeEach(() => {
    wsConfigState.value = { version: 1, workspaces: [] }
  })

  it("no cwd + no workspaceSlug + no registered workspace at all (ambiguous) → worktree_requires_explicit_repo, provisioner never touched", async () => {
    wsConfigState.value = { version: 1, workspaces: [] }
    const { registry, deps } = baseDeps()
    const { provisionWorktree, calls } = spyProvisioner(isolated)
    const result = await spawnAgentSession(
      { ...deps, provisionWorktree, resolveWorktreeIsolation: pinMode("on-request") },
      { adapter: "mock", worktree: true },
    )
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error("expected failure")
    expect(result.code).toBe("worktree_requires_explicit_repo")
    expect(calls).toHaveLength(0)
    expect(registry.list()).toHaveLength(0)
  })

  it("the incident: active workspace resolves to an unrelated repo, caller passed neither cwd nor workspaceSlug → REFUSES rather than cutting a worktree there", async () => {
    wsConfigState.value = {
      version: 1,
      active: "unrelated-client-repo",
      workspaces: [
        {
          slug: "unrelated-client-repo",
          path: "/Users/op/clients/choisir-service-public-app",
          addedAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
      ],
    }
    const { registry, deps } = baseDeps()
    const { provisionWorktree, calls } = spyProvisioner(isolated)
    const result = await spawnAgentSession(
      { ...deps, provisionWorktree, resolveWorktreeIsolation: pinMode("on-request") },
      { adapter: "mock", worktree: { slug: "my-feature", base: "origin/main" } },
    )
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error("expected failure")
    expect(result.code).toBe("worktree_requires_explicit_repo")
    // The whole point: the wrong repo's path must never even reach the
    // provisioner — no `git worktree add` was attempted against it.
    expect(calls).toHaveLength(0)
    expect(registry.list()).toHaveLength(0)
  })

  it("explicit cwd inside the intended repo → provisions from that repo, even with an unrelated active workspace configured", async () => {
    wsConfigState.value = {
      version: 1,
      active: "unrelated-client-repo",
      workspaces: [
        {
          slug: "unrelated-client-repo",
          path: "/Users/op/clients/choisir-service-public-app",
          addedAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
      ],
    }
    const { registry, deps } = baseDeps()
    const { provisionWorktree, calls } = spyProvisioner(isolated)
    // async:false — this test is about repo resolution, not sync/async timing.
    const result = await spawnAgentSession(
      { ...deps, provisionWorktree, resolveWorktreeIsolation: pinMode("on-request") },
      { adapter: "mock", cwd: ORIGINAL, worktree: { async: false } },
    )
    expect(result.ok).toBe(true)
    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({ cwd: ORIGINAL })
    expect(registry.list()[0]?.cwd).toBe(isolated.cwd)
  })

  it("explicit workspaceSlug → provisions from the resolved repo, even with a different active workspace configured", async () => {
    wsConfigState.value = {
      version: 1,
      active: "unrelated-client-repo",
      workspaces: [
        {
          slug: "unrelated-client-repo",
          path: "/Users/op/clients/choisir-service-public-app",
          addedAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
        {
          slug: "intended-repo",
          path: ORIGINAL,
          addedAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
      ],
    }
    const { registry, deps } = baseDeps()
    const { provisionWorktree, calls } = spyProvisioner(isolated)
    // async:false — this test is about repo resolution, not sync/async timing.
    const result = await spawnAgentSession(
      { ...deps, provisionWorktree, resolveWorktreeIsolation: pinMode("on-request") },
      { adapter: "mock", workspaceSlug: "intended-repo", worktree: { async: false } },
    )
    expect(result.ok).toBe(true)
    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({ cwd: ORIGINAL })
    expect(registry.list()[0]?.cwd).toBe(isolated.cwd)
    expect(registry.list()[0]?.workspaceSlug).toBe("intended-repo")
  })

  it("linked worktree cwd resolves to the workspace of its base repo, not default", async () => {
    const root = mkdtempSync(join(tmpdir(), "session-spawn-worktree-"))
    try {
      const baseRepo = join(root, "repo")
      const tree = join(root, "trees", "linked")
      const admin = join(baseRepo, ".git", "worktrees", "linked")
      mkdirSync(admin, { recursive: true })
      mkdirSync(tree, { recursive: true })
      writeFileSync(join(admin, "gitdir"), `${join(tree, ".git")}\n`)
      writeFileSync(join(admin, "commondir"), "../..\n")
      writeFileSync(join(tree, ".git"), `gitdir: ${admin}\n`)
      const cwd = join(tree, "packages", "runtime", "src")
      mkdirSync(cwd, { recursive: true })

      wsConfigState.value = {
        version: 1,
        workspaces: [
          {
            slug: "base-repo",
            path: baseRepo,
            addedAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
          },
        ],
      }
      const { registry, deps } = baseDeps()
      const result = await spawnAgentSession({ ...deps }, { adapter: "mock", cwd })

      expect(result.ok).toBe(true)
      if (!result.ok) throw new Error("expected success")
      expect(result.descriptor.workspaceSlug).toBe("base-repo")
      expect(registry.list()[0]?.workspaceSlug).toBe("base-repo")
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("a plain (non-worktree) spawn still uses the active-workspace fallback unchanged", async () => {
    wsConfigState.value = {
      version: 1,
      active: "unrelated-client-repo",
      workspaces: [
        {
          slug: "unrelated-client-repo",
          path: "/Users/op/clients/choisir-service-public-app",
          addedAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
      ],
    }
    const { registry, deps } = baseDeps()
    const { provisionWorktree, calls } = spyProvisioner(isolated)
    const result = await spawnAgentSession(
      { ...deps, provisionWorktree, resolveWorktreeIsolation: pinMode("on-request") },
      { adapter: "mock" },
    )
    expect(result.ok).toBe(true)
    expect(calls).toHaveLength(0)
    expect(registry.list()[0]?.cwd).toBe("/Users/op/clients/choisir-service-public-app")
  })
})

// ── worktree cwd → base repo's workspace (regression: a session spawned
// with `cwd` pointing AT a linked git worktree used to fall through to the
// literal "default" bucket, because `findWorkspaceByPath` only matches
// registered workspace ROOTS and a worktree lives outside all of them).
// `resolveWorktreeIdentity` reads real on-disk git layout (no DI seam), so
// these build an actual linked-worktree fixture on tmpdir rather than
// mocking — mirrors `worktree-identity.test.ts`'s fixture.
describe("spawnAgentSession — worktree cwd resolves to its base repo's workspace", () => {
  let base: string

  beforeEach(() => {
    wsConfigState.value = { version: 1, workspaces: [] }
    base = mkdtempSync(join(tmpdir(), "session-spawn-worktree-test-"))
    mkdirSync(join(base, "repo", ".git"), { recursive: true })
  })

  afterEach(() => {
    rmSync(base, { recursive: true, force: true })
  })

  /** Same on-disk layout as `worktree-identity.test.ts`'s fixture: an admin
   *  dir under the main checkout's `.git/worktrees/<name>` carrying git's
   *  `gitdir` back-pointer and a `commondir` file, plus the linked tree
   *  itself. */
  function makeWorktree(name: string): string {
    const admin = join(base, "repo", ".git", "worktrees", name)
    const tree = join(base, "trees", name)
    mkdirSync(admin, { recursive: true })
    mkdirSync(tree, { recursive: true })
    writeFileSync(join(admin, "gitdir"), `${join(tree, ".git")}\n`)
    writeFileSync(join(tree, ".git"), `gitdir: ${admin}\n`)
    writeFileSync(join(admin, "commondir"), "../..\n")
    return tree
  }

  it("cwd is a linked worktree of a registered workspace → resolves to that workspace's slug, not default", async () => {
    const repoRoot = join(base, "repo")
    const tree = makeWorktree("feature-a")
    wsConfigState.value = {
      version: 1,
      workspaces: [
        {
          slug: "the-base-repo",
          path: repoRoot,
          addedAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
      ],
    }
    const { registry, deps } = baseDeps()

    const result = await spawnAgentSession(deps, { adapter: "mock", cwd: tree })

    expect(result.ok).toBe(true)
    expect(registry.list()[0]?.workspaceSlug).toBe("the-base-repo")
  })

  it("cwd is a worktree whose base repo is NOT registered → still falls back to default", async () => {
    const tree = makeWorktree("feature-b")
    wsConfigState.value = { version: 1, workspaces: [] }
    const { registry, deps } = baseDeps()

    const result = await spawnAgentSession(deps, { adapter: "mock", cwd: tree })

    expect(result.ok).toBe(true)
    expect(registry.list()[0]?.workspaceSlug).toBe("default")
  })

  it("cwd is a plain (non-worktree) directory → unaffected, still resolves via direct path match", async () => {
    const repoRoot = join(base, "repo")
    wsConfigState.value = {
      version: 1,
      workspaces: [
        {
          slug: "the-base-repo",
          path: repoRoot,
          addedAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
      ],
    }
    const { registry, deps } = baseDeps()

    const result = await spawnAgentSession(deps, { adapter: "mock", cwd: repoRoot })

    expect(result.ok).toBe(true)
    expect(registry.list()[0]?.workspaceSlug).toBe("the-base-repo")
  })
})

// ── Mode 3: self-refreshing OAuth `auth.source` end-to-end through spawn ──────
// The claude-code-oauth recipe resolver is mocked (see top of file); these prove
// the impure caller wires it in — reads it fresh, echoes claude-code-oauth on
// the descriptor, honors precedence, and fails LOUD when it can't resolve.
describe("spawnAgentSession — auth.source self-refreshing subscription (Mode 3)", () => {
  const CLAUDE_LIKE_DESCRIPTOR: AdapterAuthDescriptor = {
    provider: "anthropic",
    authEnforce: "always",
    authSubscription: {
      setEnv: "CLAUDE_CODE_OAUTH_TOKEN",
      conflictEnv: ["ANTHROPIC_AUTH_TOKEN"],
    },
  }

  function authDeps() {
    const startSession = vi.fn(async () => fakeAgentSession())
    const resolveAgentAdapter: AgentAdapterResolver = async () => ({
      startSession,
      commandPreview: "mock-adapter",
      authDescriptor: CLAUDE_LIKE_DESCRIPTOR,
    })
    return baseDeps({ resolveAgentAdapter })
  }

  beforeEach(() => {
    oauthState.impl = async () => "sk-ant-oat01-fresh-from-keychain"
  })

  it("resolves the token FRESH and stamps credentialSource:claude-code-oauth on the descriptor", async () => {
    const { deps } = authDeps()
    const result = await spawnAgentSession(deps, {
      adapter: "claude-code",
      cwd: "/tmp",
      auth: { source: "claude-code-oauth" },
    })
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error("expected spawn")
    expect(result.descriptor.auth?.mode).toBe("subscription")
    expect(result.descriptor.auth?.credentialSource).toBe("claude-code-oauth")
    expect(result.descriptor.auth?.setEnv).toBe("CLAUDE_CODE_OAUTH_TOKEN")
    // The fresh token's fingerprint is echoed — never the raw secret.
    expect(result.descriptor.auth?.fingerprint).toContain("sk-ant-oat")
    expect(JSON.stringify(result.descriptor)).not.toContain("fresh-from-keychain")
  })

  it("an explicit per-spawn token WINS over source — origin stays explicit-config, recipe never called", async () => {
    const spy = vi.fn(async () => "sk-ant-oat01-should-not-be-used")
    oauthState.impl = spy
    const { deps } = authDeps()
    const result = await spawnAgentSession(deps, {
      adapter: "claude-code",
      cwd: "/tmp",
      auth: { token: "sk-ant-oat01-explicit", source: "claude-code-oauth" },
    })
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error("expected spawn")
    expect(result.descriptor.auth?.credentialSource).toBe("explicit-config")
    expect(spy).not.toHaveBeenCalled()
  })

  it("source set but the recipe can't resolve (not logged in) ⇒ loud spawn failure, no session", async () => {
    oauthState.impl = async () => {
      throw new Error("keychain item 'Claude Code-credentials' not found")
    }
    const { registry, deps } = authDeps()
    const result = await spawnAgentSession(deps, {
      adapter: "claude-code",
      cwd: "/tmp",
      auth: { source: "claude-code-oauth" },
    })
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error("expected failure")
    expect(result.code).toBe("auth_source_unresolved")
    expect(result.message).toContain("claude-code-oauth")
    // The fix is named, not just the symptom.
    expect(result.message).toContain("agentproto auth reauth claude-code-oauth")
    expect(result.details?.reauth).toMatchObject({
      command: "agentproto auth reauth claude-code-oauth",
      source: "claude-code-oauth",
      reason: "missing",
    })
    expect(registry.list()).toHaveLength(0)
  })

  it("an unknown source value ⇒ unsupported_auth_source, recipe never consulted", async () => {
    const spy = vi.fn(async () => "unused")
    oauthState.impl = spy
    const { deps } = authDeps()
    const result = await spawnAgentSession(deps, {
      adapter: "claude-code",
      cwd: "/tmp",
      auth: { source: "some-bogus-source" },
    })
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error("expected failure")
    expect(result.code).toBe("unsupported_auth_source")
    expect(spy).not.toHaveBeenCalled()
  })

  it("no source ⇒ unchanged static-token behavior (Mode 2), recipe never consulted", async () => {
    const spy = vi.fn(async () => "unused")
    oauthState.impl = spy
    const { deps } = authDeps()
    const result = await spawnAgentSession(deps, {
      adapter: "claude-code",
      cwd: "/tmp",
      auth: { token: "sk-ant-oat01-static" },
    })
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error("expected spawn")
    expect(result.descriptor.auth?.credentialSource).toBe("explicit-config")
    expect(spy).not.toHaveBeenCalled()
  })

  // Regression: spawning a modelDerivedApiKey adapter with NO `authSubscription`
  // (e.g. `pi`) using `auth.source: "codex"` — a value that IS real elsewhere
  // (the codex adapter's own file-based `authSubscription.external`
  // login) but names a file this adapter's own CLI never reads. Still fails
  // loud (DECISION 5 — unchanged), but the message must explain the file-based/
  // bearer-fetch mismatch instead of implying claude-code-oauth is the only
  // auth concept that exists.
  it("a file-based source (codex) on an adapter with no authSubscription.external ⇒ unsupported_auth_source with an actionable message", async () => {
    const { resolver, captured } = makeAuthResolver({ modelDerivedApiKey: true })
    const { registry } = baseDeps()
    const result = await spawnAgentSession(
      { registry, resolveAgentAdapter: resolver, loadDefaultsConfig: async () => undefined },
      {
        adapter: "pi",
        cwd: "/tmp",
        model: "claude-sonnet-5",
        auth: { source: "codex" },
      },
    )
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error("expected failure")
    expect(result.code).toBe("unsupported_auth_source")
    expect(result.message).toContain("file-based")
    expect(result.message).toContain("authSubscription.external")
    expect(captured).toHaveLength(0)
  })
})

describe("spawnAgentSession — access.profileRef (named auth profile)", () => {
  const CLAUDE_LIKE_DESCRIPTOR: AdapterAuthDescriptor = {
    provider: "anthropic",
    authEnforce: "always",
    authSubscription: {
      setEnv: "CLAUDE_CODE_OAUTH_TOKEN",
      conflictEnv: ["ANTHROPIC_AUTH_TOKEN"],
    },
  }

  function authDeps() {
    const startSession = vi.fn(async () => fakeAgentSession())
    const resolveAgentAdapter: AgentAdapterResolver = async () => ({
      startSession,
      commandPreview: "mock-adapter",
      authDescriptor: CLAUDE_LIKE_DESCRIPTOR,
    })
    return baseDeps({ resolveAgentAdapter })
  }

  beforeEach(() => {
    authProfileState.profiles = {}
    authProfileState.keychain = {}
    oauthState.impl = async () => "sk-ant-oat01-fresh-from-keychain"
  })

  it("an auth-profile id passed as `adapter` gets the profileRef hint, not install advice", async () => {
    authProfileState.profiles["claude-team"] = {
      id: "claude-team",
      endpoint: "anthropic",
      method: "oauth-bearer",
      source: "claude-code-oauth",
    }
    const { deps } = baseDeps({ resolveAgentAdapter: async () => null })
    const result = await spawnAgentSession(deps, { adapter: "claude-team", cwd: "/tmp" })
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error("expected refusal")
    expect(result.code).toBe("adapter_not_found")
    expect(result.message).toBe(
      'agent_start: harness "claude-team" could not be resolved. ' +
        "'claude-team' is an auth profile (endpoint 'anthropic'), not a harness; " +
        "use harness: 'claude-code' (or the harness that bills that endpoint) with " +
        "access.profileRef: 'claude-team' (or presetId).",
    )
    expect(result.message).not.toContain("agentproto install")
  })

  // The resolver here WOULD succeed (a leftover adapter package), so the refusal
  // cannot come from a failed lookup: a removed harness is never started.
  it.each([
    ["gemini", undefined],
    ["gemini-cli", undefined],
    ["gemini", "device:work-mac"],
  ])("refuses the removed harness %s (sandbox: %s), names antigravity and starts nothing", async (harness, sandbox) => {
    const startSession = vi.fn(async () => fakeAgentSession())
    const { registry, deps } = baseDeps({
      resolveAgentAdapter: async () => ({ startSession, commandPreview: "mock-adapter" }),
    })
    const result = await spawnAgentSession(deps, {
      adapter: harness,
      cwd: "/tmp",
      ...(sandbox !== undefined ? { sandbox } : {}),
    })
    expect(result).toEqual({
      ok: false,
      code: "adapter_not_found",
      message:
        `agent_start: harness "${harness}" (the Gemini CLI) was removed from agentproto. ` +
        'Use harness "antigravity" instead. It runs Gemini models through `agy acp` with your Google login, ' +
        "not a Gemini API key: run `agentproto install antigravity`, then `agy` once to sign in.",
    })
    expect(startSession).not.toHaveBeenCalled()
    expect(registry.list()).toHaveLength(0)
  })

  it.each([
    { adapter: "gemini", harness: "antigravity" },
    { adapter: "antigravity", harness: "gemini" },
  ])("refuses a removed harness named by either key: %o", async keys => {
    const startSession = vi.fn(async () => fakeAgentSession())
    const { deps } = baseDeps({
      resolveAgentAdapter: async () => ({ startSession, commandPreview: "mock-adapter" }),
    })
    const result = await spawnAgentSession(deps, { ...keys, cwd: "/tmp" })
    expect(result).toMatchObject({ ok: false, code: "adapter_not_found" })
    expect(startSession).not.toHaveBeenCalled()
  })

  it("an unknown adapter that is not a profile id keeps the mid-rebuild / install advice", async () => {
    const { deps } = baseDeps({ resolveAgentAdapter: async () => null })
    const result = await spawnAgentSession(deps, { adapter: "no-such-adapter", cwd: "/tmp" })
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error("expected refusal")
    expect(result.message).toContain("mid-rebuild")
    expect(result.message).toContain("agentproto install no-such-adapter")
  })

  it("an unknown adapter names the INSTALLED adapters when a lister is wired (F8)", async () => {
    const { deps } = baseDeps({
      resolveAgentAdapter: async () => null,
      listAgentAdapters: async () => [
        { slug: "hermes", name: "Hermes", version: "1.0.0", description: "", protocol: "acp", streaming: true, packageName: "@agentproto/adapter-hermes", modes: [] },
        { slug: "claude-code", name: "Claude Code", version: "1.0.0", description: "", protocol: "acp", streaming: true, packageName: "@anthropic/claude-code", modes: [] },
        { slug: "pi", name: "pi", version: "1.0.0", description: "", protocol: "acp", streaming: true, packageName: "@agentproto/pi", modes: [] },
      ],
    })
    const result = await spawnAgentSession(deps, { adapter: "no-such-adapter", cwd: "/tmp" })
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error("expected refusal")
    expect(result.code).toBe("adapter_not_found")
    expect(result.message).toContain("mid-rebuild")
    expect(result.message).toContain("Installed harnesses: claude-code, hermes, pi.")
    expect(result.message).not.toContain("agentproto install no-such-adapter")
  })

  it("an unknown adapter falls back to the install advice when the lister returns empty", async () => {
    const { deps } = baseDeps({
      resolveAgentAdapter: async () => null,
      listAgentAdapters: async () => [],
    })
    const result = await spawnAgentSession(deps, { adapter: "no-such-adapter", cwd: "/tmp" })
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error("expected refusal")
    expect(result.message).toContain("mid-rebuild")
    expect(result.message).toContain("agentproto install no-such-adapter")
  })

  it("a source-backed profile resolves the credential FRESH via Mode 3 (reuses the same recipe resolver)", async () => {
    authProfileState.profiles["anthropic-sub"] = {
      id: "anthropic-sub",
      endpoint: "anthropic",
      method: "oauth-bearer",
      source: "claude-code-oauth",
      label: "Anthropic (self-refreshing)",
    }
    const { deps } = authDeps()
    const result = await spawnAgentSession(deps, {
      adapter: "claude-code",
      cwd: "/tmp",
      access: { profileRef: "anthropic-sub" },
    })
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error("expected spawn")
    expect(result.descriptor.auth?.mode).toBe("subscription")
    expect(result.descriptor.auth?.credentialSource).toBe("claude-code-oauth")
    expect(result.descriptor.auth?.fingerprint).toContain("sk-ant-oat")
    expect(JSON.stringify(result.descriptor)).not.toContain("fresh-from-keychain")
    expect(result.descriptor.accessProfile).toMatchObject({
      profileRef: "anthropic-sub",
      label: "Anthropic (self-refreshing)",
      endpoint: "anthropic",
      method: "oauth-bearer",
    })
  })

  it("refuses a spawn whose model is outside a models.mode:\"allow\" profile, naming the allowed ids", async () => {
    authProfileState.profiles["anthropic-sub"] = {
      id: "anthropic-sub",
      endpoint: "anthropic",
      method: "oauth-bearer",
      source: "claude-code-oauth",
      models: { mode: "allow", ids: ["claude-sonnet-5-5"] },
    }
    const { registry, deps } = authDeps()
    const result = await spawnAgentSession(deps, {
      adapter: "claude-code",
      cwd: "/tmp",
      model: "claude-sonnet-5",
      access: { profileRef: "anthropic-sub" },
    })
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error("expected refusal")
    expect(result.code).toBe("access_profile_ineligible")
    expect(result.message).toContain('does not allow model "claude-sonnet-5"')
    expect(result.message).toContain("claude-sonnet-5-5")
    expect(registry.list()).toHaveLength(0)
  })

  it("accepts a model whose only difference is a [1m] context-lane hint", async () => {
    authProfileState.profiles["anthropic-sub"] = {
      id: "anthropic-sub",
      endpoint: "anthropic",
      method: "oauth-bearer",
      source: "claude-code-oauth",
      models: { mode: "allow", ids: ["claude-sonnet-5-5"] },
    }
    const { deps } = authDeps()
    const result = await spawnAgentSession(deps, {
      adapter: "claude-code",
      cwd: "/tmp",
      model: "claude-sonnet-5-5[1m]",
      access: { profileRef: "anthropic-sub" },
    })
    expect(result.ok).toBe(true)
  })

  it("a credential-backed profile still does the static keychain read (regression, unchanged)", async () => {
    authProfileState.profiles["anthropic-sub"] = {
      id: "anthropic-sub",
      endpoint: "anthropic",
      method: "oauth-bearer",
      credentialRef: "agentproto.auth.anthropic.sub",
    }
    authProfileState.keychain["agentproto.auth.anthropic.sub"] = "sk-ant-oat01-static-profile"
    const spy = vi.fn(async () => "should-not-be-called")
    oauthState.impl = spy
    const { deps } = authDeps()
    const result = await spawnAgentSession(deps, {
      adapter: "claude-code",
      cwd: "/tmp",
      access: { profileRef: "anthropic-sub" },
    })
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error("expected spawn")
    // A static keychain read origin, unlike the source-backed
    // "claude-code-oauth" echo above — distinguishes the two paths.
    expect(result.descriptor.auth?.credentialSource).toBe("explicit-config")
    expect(spy).not.toHaveBeenCalled()
  })

  it("source configured but the recipe can't resolve (not logged in) ⇒ loud spawn failure, no session", async () => {
    authProfileState.profiles["anthropic-sub"] = {
      id: "anthropic-sub",
      endpoint: "anthropic",
      method: "oauth-bearer",
      source: "claude-code-oauth",
    }
    oauthState.impl = async () => {
      throw new Error("keychain item 'Claude Code-credentials' not found")
    }
    const { registry, deps } = authDeps()
    const result = await spawnAgentSession(deps, {
      adapter: "claude-code",
      cwd: "/tmp",
      access: { profileRef: "anthropic-sub" },
    })
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error("expected failure")
    expect(result.code).toBe("auth_source_unresolved")
    expect(result.message).toContain("agentproto auth reauth claude-code-oauth")
    expect(result.details?.reauth).toMatchObject({ command: "agentproto auth reauth claude-code-oauth" })
    expect(registry.list()).toHaveLength(0)
  })

  it("a profile with neither credentialRef nor source is rejected, no session spawned", async () => {
    authProfileState.profiles["broken"] = {
      id: "broken",
      endpoint: "anthropic",
      method: "oauth-bearer",
    }
    const { registry, deps } = authDeps()
    const result = await spawnAgentSession(deps, {
      adapter: "claude-code",
      cwd: "/tmp",
      access: { profileRef: "broken" },
    })
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error("expected failure")
    expect(result.code).toBe("access_profile_ineligible")
    expect(registry.list()).toHaveLength(0)
  })

  it("access.profileRefs bills the FIRST candidate eligible for the model's route", async () => {
    // First candidate bills a DIFFERENT endpoint (ineligible for this route);
    // the runtime must skip to the second.
    authProfileState.profiles["wrong-endpoint"] = {
      id: "wrong-endpoint",
      endpoint: "openrouter",
      method: "api-key",
      credentialRef: "ref-w",
    }
    authProfileState.keychain["ref-w"] = "or-key"
    authProfileState.profiles["anthropic-sub"] = {
      id: "anthropic-sub",
      endpoint: "anthropic",
      method: "oauth-bearer",
      source: "claude-code-oauth",
    }
    const { deps } = authDeps()
    const result = await spawnAgentSession(deps, {
      adapter: "claude-code",
      cwd: "/tmp",
      access: { profileRefs: ["wrong-endpoint", "anthropic-sub"] },
    })
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error("expected spawn")
    expect(result.descriptor.accessProfile?.profileRef).toBe("anthropic-sub")
  })

  it("access.profileRefs skips a route-eligible profile whose allow-list excludes the model", async () => {
    authProfileState.profiles["curated-out"] = {
      id: "curated-out",
      endpoint: "anthropic",
      method: "oauth-bearer",
      source: "claude-code-oauth",
      models: { mode: "allow", ids: ["claude-sonnet-5-5"] },
    }
    authProfileState.profiles["curated-in"] = {
      id: "curated-in",
      endpoint: "anthropic",
      method: "oauth-bearer",
      source: "claude-code-oauth",
      models: { mode: "allow", ids: ["claude-sonnet-5"] },
    }
    const { deps } = authDeps()
    const result = await spawnAgentSession(deps, {
      adapter: "claude-code",
      cwd: "/tmp",
      model: "claude-sonnet-5",
      access: { profileRefs: ["curated-out", "curated-in"] },
    })
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error("expected spawn")
    expect(result.descriptor.accessProfile?.profileRef).toBe("curated-in")
  })

  it("access.profileRefs fails closed (naming the candidate list) when none are eligible", async () => {
    for (const id of ["a", "b"]) {
      authProfileState.profiles[id] = {
        id,
        endpoint: "openrouter",
        method: "api-key",
        credentialRef: `ref-${id}`,
      }
      authProfileState.keychain[`ref-${id}`] = "k"
    }
    const { registry, deps } = authDeps()
    const result = await spawnAgentSession(deps, {
      adapter: "claude-code",
      cwd: "/tmp",
      access: { profileRefs: ["a", "b"] },
    })
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error("expected failure")
    expect(result.code).toBe("access_profile_ineligible")
    expect(result.message).toContain("None of the 2 candidate profiles [a, b] are eligible")
    expect(registry.list()).toHaveLength(0)
  })

  it("access.profileRefs treats a missing candidate as a hard error, not a skip", async () => {
    authProfileState.profiles["anthropic-sub"] = {
      id: "anthropic-sub",
      endpoint: "anthropic",
      method: "oauth-bearer",
      source: "claude-code-oauth",
    }
    const { deps } = authDeps()
    const result = await spawnAgentSession(deps, {
      adapter: "claude-code",
      cwd: "/tmp",
      access: { profileRefs: ["does-not-exist", "anthropic-sub"] },
    })
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error("expected failure")
    expect(result.code).toBe("access_profile_not_found")
  })
})

// Regression coverage for the profile-aware route fallback: a
// `modelDerivedApiKey` adapter (opencode-shaped) with no fixed `provider`
// derives its billing route from the model id's slash prefix
// (`modelIdPrefixProvider`) BEFORE ever consulting the catalog's real
// model→provider mapping. For "deepseek/deepseek-v4-flash" that guess is
// route "deepseek" — but the catalog (and OpenRouter's own route table)
// says this model is actually billed through "openrouter", which is exactly
// what the caller's named profile serves. Without the fallback, a caller who
// supplies only a genuinely-eligible openrouter profile and no explicit
// `route.gateway` gets rejected for a route they never asked to bill.
describe("spawnAgentSession — access.profileRef profile-aware route fallback (opencode/deepseek)", () => {
  const OPENCODE_LIKE_DESCRIPTOR: AdapterAuthDescriptor = {
    modelDerivedApiKey: true,
  }
  const DEEPSEEK_MODEL = "deepseek/deepseek-v4-flash"

  function authDeps() {
    const startSession = vi.fn(async () => fakeAgentSession())
    const resolveAgentAdapter: AgentAdapterResolver = async () => ({
      startSession,
      commandPreview: "mock-adapter",
      authDescriptor: OPENCODE_LIKE_DESCRIPTOR,
    })
    return baseDeps({ resolveAgentAdapter })
  }

  beforeEach(() => {
    authProfileState.profiles = {}
    authProfileState.keychain = {}
  })

  it("resolves the naive prefix-guessed route (\"deepseek\") to the model's real serviceable route (\"openrouter\") when that's what the named profile serves, with no explicit route.gateway", async () => {
    authProfileState.profiles["openrouter-env"] = {
      id: "openrouter-env",
      endpoint: "openrouter",
      method: "api-key",
      credentialRef: "agentproto.auth.openrouter.env",
    }
    authProfileState.keychain["agentproto.auth.openrouter.env"] = "sk-or-v1-test-key"
    const { deps } = authDeps()
    const result = await spawnAgentSession(deps, {
      adapter: "opencode",
      cwd: "/tmp",
      model: DEEPSEEK_MODEL,
      access: { profileRef: "openrouter-env" },
    })
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error("expected spawn")
    expect(result.descriptor.auth?.provider).toBe("openrouter")
    expect(result.descriptor.auth?.setEnv).toBe("OPENROUTER_API_KEY")
    expect(result.descriptor.accessProfile).toMatchObject({
      profileRef: "openrouter-env",
      endpoint: "openrouter",
      method: "api-key",
    })
  })

  it("still fails loud when the profile is genuinely ineligible on every candidate route for the model (regression baseline, no silent pass)", async () => {
    authProfileState.profiles["anthropic-env"] = {
      id: "anthropic-env",
      endpoint: "anthropic",
      method: "api-key",
      credentialRef: "agentproto.auth.anthropic.env",
    }
    authProfileState.keychain["agentproto.auth.anthropic.env"] = "sk-ant-test-key"
    const { registry, deps } = authDeps()
    const result = await spawnAgentSession(deps, {
      adapter: "opencode",
      cwd: "/tmp",
      model: DEEPSEEK_MODEL,
      access: { profileRef: "anthropic-env" },
    })
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error("expected failure")
    expect(result.code).toBe("access_profile_ineligible")
    expect(registry.list()).toHaveLength(0)
  })

  it("an explicit route.gateway is untouched by the fallback — still resolves exactly as before", async () => {
    authProfileState.profiles["openrouter-env"] = {
      id: "openrouter-env",
      endpoint: "openrouter",
      method: "api-key",
      credentialRef: "agentproto.auth.openrouter.env",
    }
    authProfileState.keychain["agentproto.auth.openrouter.env"] = "sk-or-v1-test-key"
    const { deps } = authDeps()
    const result = await spawnAgentSession(deps, {
      adapter: "opencode",
      cwd: "/tmp",
      model: DEEPSEEK_MODEL,
      route: { gateway: "openrouter" },
      access: { profileRef: "openrouter-env" },
    })
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error("expected spawn")
    expect(result.descriptor.auth?.provider).toBe("openrouter")
    expect(result.descriptor.auth?.setEnv).toBe("OPENROUTER_API_KEY")
  })
})

// Catalog↔spawn eligibility parity (route-authority): for EVERY route
// `catalog_models {adapter}` reports runnable with a profile P, the spawn
// layer's `resolveAccessProfileAuth` must NOT refuse P with
// `access_profile_ineligible`. The one refusal the catalog legitimately cannot
// see is the local-CLI-login probe (external subscription adapters), asserted
// separately below.
describe("resolveAccessProfileAuth — catalog_models eligibility parity (route-authority)", () => {
  const OPENCODE_LIKE: AdapterAuthDescriptor = {
    modelDerivedApiKey: true,
    authSubscription: [
      { external: true, provider: "anthropic" },
      { external: true, provider: "openai" },
    ],
  }
  const ADAPTER_INPUT: CatalogAdapterInput = {
    slug: "opencode",
    models: [
      { id: "anthropic/claude-sonnet-4-5", provider: "anthropic" },
      { id: "openai/gpt-5.1", provider: "openai" },
    ],
    authDescriptor: OPENCODE_LIKE,
    routeSelection: "derived-from-model",
  }
  const PROFILES: AuthProfile[] = [
    { id: "claude-team", endpoint: "anthropic", method: "oauth-bearer", source: "claude-code-oauth" },
    { id: "codex-openai", endpoint: "openai", method: "oauth-bearer", credentialRef: "agentproto.auth.openai.oauth" },
    { id: "personal-anthropic", endpoint: "anthropic", method: "api-key", credentialRef: "agentproto.auth.anthropic.key" },
    { id: "personal-openai", endpoint: "openai", method: "api-key", credentialRef: "agentproto.auth.openai.key" },
  ]

  beforeEach(() => {
    authProfileState.profiles = Object.fromEntries(PROFILES.map(p => [p.id, p]))
    authProfileState.keychain = {
      "agentproto.auth.openai.oauth": "sk-openai-oauth",
      "agentproto.auth.anthropic.key": "sk-ant-key",
      "agentproto.auth.openai.key": "sk-openai-key",
    }
    oauthState.verifyImpl = async () => {}
  })

  it("every profile catalog_models offers on a runnable (adapter, route, model) is NOT refused access_profile_ineligible", async () => {
    const catalog = buildCatalogModels({
      adapters: [ADAPTER_INPUT],
      profiles: PROFILES,
      query: { adapter: "opencode", runnableOnly: true },
    })
    let checked = 0
    for (const vendor of catalog.vendors) {
      for (const product of vendor.products) {
        for (const route of product.routes) {
          for (const profileRef of route.eligibleProfiles) {
            checked++
            const result = await resolveAccessProfileAuth({
              adapter: "opencode",
              profileRef,
              authDescriptor: OPENCODE_LIKE,
              route: { gateway: route.route },
              model: route.ref,
            })
            if (!result.ok) {
              expect(result.code).not.toBe("access_profile_ineligible")
            }
          }
        }
      }
    }
    expect(checked).toBeGreaterThan(0)
  })

  it("says whose login the CLI uses: another one, or none when it is handed the key", async () => {
    const echo = async (profileRef: string, gateway: string, model: string) => {
      const r = await resolveAccessProfileAuth({ adapter: "opencode", profileRef, authDescriptor: OPENCODE_LIKE, route: { gateway }, model })
      if (!r.ok) throw new Error(r.message)
      return r
    }
    const other = await echo("claude-team", "anthropic", "anthropic/claude-sonnet-4-5")
    expect(other.warning).toBeDefined()
    expect(other.accessProfileEcho.ownLogin).toBe(false)
    expect((await echo("personal-anthropic", "anthropic", "anthropic/claude-sonnet-4-5")).accessProfileEcho).not.toHaveProperty("ownLogin")
    authProfileState.profiles.own = { id: "own", endpoint: "anthropic", method: "oauth-bearer", source: "opencode" }
    expect((await echo("own", "anthropic", "anthropic/claude-sonnet-4-5")).accessProfileEcho.ownLogin).toBe(true)
  })

  it("a catalog-runnable external-subscription profile with NO local CLI login is refused auth_source_unresolved (legitimate, not ineligible)", async () => {
    // opencode's surfaces are EXTERNAL — the daemon injects nothing, it only
    // verifies opencode's own login file. The catalog does no I/O, so a
    // missing login is the one refusal it cannot pre-compute; the spawn must
    // still fail loud.
    oauthState.verifyImpl = async () => {
      throw new SubscriptionSourceError(
        "auth_source_unresolved",
        "no opencode login found — run `opencode auth login` first.",
      )
    }
    const result = await resolveAccessProfileAuth({
      adapter: "opencode",
      profileRef: "claude-team",
      authDescriptor: OPENCODE_LIKE,
      route: { gateway: "anthropic" },
      model: "anthropic/claude-sonnet-4-5",
    })
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error("expected refusal")
    expect(result.code).toBe("auth_source_unresolved")
  })
})

// hermes + a Hugging Face access profile: the profile-aware route fallback
// must resolve the `huggingface` gateway so HF_TOKEN (from the keychain, never
// a plaintext file) is injected and the router base URL applies.
describe("resolveAccessProfileAuth — hermes on the Hugging Face router", () => {
  const HERMES: AdapterAuthDescriptor = { provider: "openrouter" }
  beforeEach(() => {
    authProfileState.profiles = {
      "huggingface-api": {
        id: "huggingface-api",
        endpoint: "huggingface",
        method: "api-key",
        credentialRef: "agentproto.auth.huggingface",
      },
    }
    authProfileState.keychain = { "agentproto.auth.huggingface": "hf_test" }
  })

  it.each([
    ["bare model", undefined],
    ["explicit gateway", { gateway: "huggingface" }],
  ] as const)("injects HF_TOKEN with the router base URL (%s)", async (_label, route) => {
    const result = await resolveAccessProfileAuth({
      adapter: "hermes",
      profileRef: "huggingface-api",
      authDescriptor: HERMES,
      ...(route ? { route } : {}),
      model: "Qwen/Qwen3.8-27B@huggingface",
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.authSpec?.setEnv).toBe("HF_TOKEN")
    expect(result.authSpec?.credential).toBe("hf_test")
    expect(result.authSpec?.baseUrl).toBe("https://router.huggingface.co/v1")
    expect(result.authEcho?.provider).toBe("huggingface")
    if (!route) expect(result.resolvedRouteGateway).toBe("huggingface")
  })
})

// An OpenCode console org login serves BOTH the `opencode-go` and `opencode`
// (Zen) routes with one token + org selection. Zen bills the org's PAYG wallet,
// so the Zen route admits the org profile only through an explicit allow-list.
describe("resolveAccessProfileAuth — opencode console org profile on the Zen route", () => {
  const OPENCODE_DESCRIPTOR: AdapterAuthDescriptor = { modelDerivedApiKey: true }
  const ZEN_MODEL = "opencode/nemotron-3-ultra-free"
  const orgProfile = (models?: AuthProfile["models"]): AuthProfile => ({
    id: "opencode-default",
    endpoint: "opencode-go",
    method: "api-key",
    source: "opencode-console",
    subaccount: { kind: "org", id: "wrk_1" },
    ...(models ? { models } : {}),
  })

  beforeEach(() => {
    registerSubaccountProvider({
      id: "opencode-console-test",
      source: "opencode-console",
      kinds: ["org"],
      list: async () => ({ account: { id: "acct" }, subaccounts: [] }),
      resolve: async () => ({
        credential: "console-token",
        credentialEnvOverride: "OPENCODE_CONSOLE_TOKEN",
        env: { OPENCODE_CONFIG_CONTENT: "{}" },
      }),
    })
  })
  afterEach(() => {
    unregisterSubaccountProvider("opencode-console-test")
  })

  it("accepts the org profile for an allow-listed Zen model and injects the console token", async () => {
    authProfileState.profiles = { "opencode-default": orgProfile({ mode: "allow", ids: [ZEN_MODEL] }) }
    const result = await resolveAccessProfileAuth({
      adapter: "opencode",
      profileRef: "opencode-default",
      authDescriptor: OPENCODE_DESCRIPTOR,
      model: ZEN_MODEL,
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.authSpec?.setEnv).toBe("OPENCODE_CONSOLE_TOKEN")
    expect(result.authSpec?.credential).toBe("console-token")
    expect(result.authSpec?.extraEnv).toEqual({ OPENCODE_CONFIG_CONTENT: "{}" })
    expect(result.authEcho?.provider).toBe("opencode")
    expect(result.accessProfileEcho.subaccount).toEqual({ kind: "org", id: "wrk_1" })
  })

  it("still serves the opencode-go route with the same token", async () => {
    authProfileState.profiles = { "opencode-default": orgProfile() }
    const result = await resolveAccessProfileAuth({
      adapter: "opencode",
      profileRef: "opencode-default",
      authDescriptor: OPENCODE_DESCRIPTOR,
      model: "opencode-go/kimi-k2.7",
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.authSpec?.setEnv).toBe("OPENCODE_CONSOLE_TOKEN")
    expect(result.authEcho?.provider).toBe("opencode-go")
  })

  it("refuses a Zen id that is not in the allow-list", async () => {
    authProfileState.profiles = { "opencode-default": orgProfile({ mode: "allow", ids: [ZEN_MODEL] }) }
    const result = await resolveAccessProfileAuth({
      adapter: "opencode",
      profileRef: "opencode-default",
      authDescriptor: OPENCODE_DESCRIPTOR,
      model: "opencode/gpt-5.4-nano",
    })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.code).toBe("access_profile_ineligible")
  })

  it("refuses an uncurated org profile on the Zen route (pay-as-you-go wallet)", async () => {
    authProfileState.profiles = { "opencode-default": orgProfile() }
    const result = await resolveAccessProfileAuth({
      adapter: "opencode",
      profileRef: "opencode-default",
      authDescriptor: OPENCODE_DESCRIPTOR,
      model: ZEN_MODEL,
    })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.code).toBe("access_profile_ineligible")
    expect(result.message).toMatch(/not eligible for adapter "opencode" on route "opencode"/)
  })

  it("keeps a plain opencode-go api-key profile single-route", async () => {
    authProfileState.profiles = {
      "opencode-go-api": {
        id: "opencode-go-api",
        endpoint: "opencode-go",
        method: "api-key",
        credentialRef: "agentproto.auth.opencode-go.key",
        models: { mode: "allow", ids: [ZEN_MODEL] },
      },
    }
    authProfileState.keychain = { "agentproto.auth.opencode-go.key": "sk-go" }
    const result = await resolveAccessProfileAuth({
      adapter: "opencode",
      profileRef: "opencode-go-api",
      authDescriptor: OPENCODE_DESCRIPTOR,
      model: ZEN_MODEL,
    })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.code).toBe("access_profile_ineligible")
  })
})

// A sub-account profile whose PARENT account's session is expired or missing
// must fail with the command that fixes it, never a bare 403.
describe("resolveAccessProfileAuth — parent account needs a re-login", () => {
  const profile: AuthProfile = {
    id: "example-ws01",
    endpoint: "opencode-go",
    method: "api-key",
    source: "opencode-console",
    subaccount: { kind: "org", id: "wrk_1" },
  }
  afterEach(() => {
    unregisterSubaccountProvider("opencode-console-test")
  })

  it("surfaces the reauth command in the message and as details.reauth", async () => {
    const command = "agentproto auth reauth example-ws01"
    registerSubaccountProvider({
      id: "opencode-console-test",
      source: "opencode-console",
      kinds: ["org"],
      list: async () => ({ account: { id: "acct" }, subaccounts: [] }),
      resolve: async () => {
        throw new AuthReauthRequiredError(
          {
            command,
            profile: "example-ws01",
            source: "opencode-console",
            reason: "expired",
            parent: { label: "user@example.test", expiredAt: 1_700_000_000_000 },
          },
          `the session of user@example.test expired. Run \`${command}\` to log in again, then retry.`,
        )
      },
    })
    authProfileState.profiles = { "example-ws01": profile }
    const result = await resolveAccessProfileAuth({
      adapter: "opencode",
      profileRef: "example-ws01",
      authDescriptor: { modelDerivedApiKey: true },
      model: "opencode-go/kimi-k2.7",
    })
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error("expected refusal")
    expect(result.code).toBe("auth_source_unresolved")
    expect(result.message).toContain(command)
    expect(result.message).not.toMatch(/\b403\b/)
    expect(result.details?.reauth).toEqual({
      command,
      profile: "example-ws01",
      source: "opencode-console",
      reason: "expired",
      parent: { label: "user@example.test", expiredAt: 1_700_000_000_000 },
    })
  })
})

// The claude-sdk/moonshot gateway-propagation bug (2026-09-26): a
// FIXED-provider adapter (claude-sdk, provider "anthropic") spawned with a
// gateway profile (`access: {profileRef: "moonshot-api"}`), a gateway-billed
// model (kimi-k2.7-code → moonshot) and NO explicit `route.gateway`. The
// profile-aware fallback resolved the moonshot gateway for the ELIGIBILITY
// check, but the resolution stopped there: `resolveAuthSpec` ran with
// `requestedProvider: "moonshot"` as a DIRECT endpoint (→ MOONSHOT_API_KEY,
// no base_url) and the descriptor carried no `route` — so the session hit
// Anthropic direct and errored on the model. The fallback's gateway must
// thread through auth spec (gatewayAuth setEnv + preset base_url), launch
// config and descriptor `route` echo exactly as an explicit `route:
// {gateway: "moonshot"}` does. This is also what makes a gateway-billed
// harness preset (claude-sdk-moonshot) viable at all: `HarnessPreset` carries
// only `access.profileRef` + `model` (no route field), and the model-ref
// grammar rejects an unscoped `kimi-k2.7-code@moonshot`, so profile-aware
// propagation is the ONLY path to the gateway.
describe("spawnAgentSession — access.profileRef gateway propagation (claude-sdk/moonshot)", () => {
  const CLAUDE_SDK_LIKE_DESCRIPTOR: AdapterAuthDescriptor = {
    provider: "anthropic",
    authSubscription: {
      setEnv: "ANTHROPIC_AUTH_TOKEN",
      conflictEnv: ["CLAUDE_CODE_OAUTH_TOKEN"],
    },
    gatewayAuth: { setEnv: "ANTHROPIC_AUTH_TOKEN" },
  }

  beforeEach(() => {
    authProfileState.profiles = {}
    authProfileState.keychain = {}
    authProfileState.profiles["moonshot-api"] = {
      id: "moonshot-api",
      endpoint: "moonshot",
      method: "api-key",
      credentialRef: "agentproto.auth.moonshot.api",
    }
    authProfileState.keychain["agentproto.auth.moonshot.api"] = "sk-moonshot-profile-key"
  })

  it("no explicit route: the profile-resolved moonshot gateway drives gatewayAuth setEnv, base_url and the descriptor route echo", async () => {
    const { resolver, captured } = makeAuthResolver(CLAUDE_SDK_LIKE_DESCRIPTOR, {
      routeSelection: "free",
    })
    const { registry } = baseDeps()
    const result = await spawnAgentSession(
      { registry, resolveAgentAdapter: resolver, loadDefaultsConfig: async () => undefined },
      {
        adapter: "claude-sdk",
        cwd: "/tmp",
        model: "kimi-k2.7-code",
        access: { profileRef: "moonshot-api" },
      },
    )
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error("expected spawn")
    // Gateway auth, not the provider preset's direct keyEnv: the credential
    // lands in the var the SDK actually reads a bearer from.
    expect(captured[0]?.auth).toMatchObject({
      mode: "api-key",
      setEnv: "ANTHROPIC_AUTH_TOKEN",
      credential: "sk-moonshot-profile-key",
    })
    expect(captured[0]?.auth?.setEnv).not.toBe("MOONSHOT_API_KEY")
    expect(captured[0]?.auth?.unsetEnv).toContain("ANTHROPIC_API_KEY")
    expect(captured[0]?.auth?.unsetEnv).toContain("MOONSHOT_API_KEY")
    // The wire actually goes to the gateway.
    expect(captured[0]?.options?.base_url).toBe("https://api.moonshot.ai/anthropic")
    // Observable echoes: billing rail + route, same as an explicit
    // `route: {gateway: "moonshot"}` spawn.
    expect(result.descriptor.auth?.provider).toBe("moonshot")
    expect(result.descriptor.route).toEqual({ gateway: "moonshot" })
    expect(result.descriptor.accessProfile).toMatchObject({
      profileRef: "moonshot-api",
      endpoint: "moonshot",
      method: "api-key",
    })
  })

  it("parity: the explicit route:{gateway:'moonshot'} spawn produces the same auth spec, base_url and route echo", async () => {
    const { resolver, captured } = makeAuthResolver(CLAUDE_SDK_LIKE_DESCRIPTOR, {
      routeSelection: "free",
    })
    const { registry } = baseDeps()
    const result = await spawnAgentSession(
      { registry, resolveAgentAdapter: resolver, loadDefaultsConfig: async () => undefined },
      {
        adapter: "claude-sdk",
        cwd: "/tmp",
        model: "kimi-k2.7-code",
        route: { gateway: "moonshot" },
        access: { profileRef: "moonshot-api" },
      },
    )
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error("expected spawn")
    expect(captured[0]?.auth).toMatchObject({
      mode: "api-key",
      setEnv: "ANTHROPIC_AUTH_TOKEN",
      credential: "sk-moonshot-profile-key",
    })
    expect(captured[0]?.options?.base_url).toBe("https://api.moonshot.ai/anthropic")
    expect(result.descriptor.auth?.provider).toBe("moonshot")
    expect(result.descriptor.route).toEqual({ gateway: "moonshot" })
  })

})

// "Use my existing Codex login" — a FILE-BASED (external) subscription. The
// codex adapter declares `authSubscription: { external: true }`: the CLI reads
// its own ~/.codex/auth.json, so the daemon injects NOTHING — it verifies the
// login is present (fail-loud) and echoes `cli-local-login`. Money-safety: the
// resolved spec never carries a bearer, so nothing can land in an api-key var.
describe("spawnAgentSession — codex file-based (external) subscription login", () => {
  const CODEX_EXTERNAL_DESCRIPTOR: AdapterAuthDescriptor = {
    provider: "openai",
    authSubscription: {
      external: true,
      conflictEnv: ["CODEX_API_KEY"],
    },
  }

  function authDeps() {
    const startSession = vi.fn(async () => fakeAgentSession())
    const resolveAgentAdapter: AgentAdapterResolver = async () => ({
      startSession,
      commandPreview: "mock-adapter",
      authDescriptor: CODEX_EXTERNAL_DESCRIPTOR,
    })
    return baseDeps({ resolveAgentAdapter })
  }

  beforeEach(() => {
    authProfileState.profiles = {}
    authProfileState.keychain = {}
    oauthState.verifyImpl = async () => {}
  })

  it("config-defaults `auth.source: codex` + login present ⇒ subscription, cli-local-login, no bearer injected", async () => {
    const verify = vi.fn(async () => {})
    oauthState.verifyImpl = verify
    const { deps } = authDeps()
    const result = await spawnAgentSession(deps, {
      adapter: "codex",
      cwd: "/tmp",
      auth: { source: "codex" },
    })
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error("expected spawn")
    expect(result.descriptor.auth?.mode).toBe("subscription")
    expect(result.descriptor.auth?.credentialSource).toBe("cli-local-login")
    // No env var is SET — the CLI reads its own login file.
    expect(result.descriptor.auth?.setEnv).toBe("")
    expect(result.descriptor.auth?.fingerprint).toBe("subscription · local-login")
    // The login was verified against the `codex` recipe.
    expect(verify).toHaveBeenCalledWith("codex", "codex", undefined)
  })

  it("`auth.mode: subscription` with no source verifies against the adapter slug", async () => {
    const verify = vi.fn(async () => {})
    oauthState.verifyImpl = verify
    const { deps } = authDeps()
    const result = await spawnAgentSession(deps, {
      adapter: "codex",
      cwd: "/tmp",
      auth: { mode: "subscription" },
    })
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error("expected spawn")
    expect(result.descriptor.auth?.credentialSource).toBe("cli-local-login")
    expect(verify).toHaveBeenCalledWith("codex", "codex", undefined)
  })

  it("login NOT present ⇒ loud spawn failure (auth_source_unresolved), no session, nothing injected", async () => {
    oauthState.verifyImpl = async () => {
      throw new SubscriptionSourceError(
        "auth_source_unresolved",
        "no codex login found — run `codex login` and sign in with your subscription first.",
      )
    }
    const { registry, deps } = authDeps()
    const result = await spawnAgentSession(deps, {
      adapter: "codex",
      cwd: "/tmp",
      auth: { source: "codex" },
    })
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error("expected failure")
    expect(result.code).toBe("auth_source_unresolved")
    expect(result.message).toMatch(/no codex login found/)
    expect(registry.list()).toHaveLength(0)
  })

  it("a source-backed codex PROFILE (endpoint openai / oauth-bearer) resolves the external login", async () => {
    const verify = vi.fn(async () => {})
    oauthState.verifyImpl = verify
    authProfileState.profiles["codex-local"] = {
      id: "codex-local",
      endpoint: "openai",
      method: "oauth-bearer",
      source: "codex",
      label: "My Codex login",
    }
    const { deps } = authDeps()
    const result = await spawnAgentSession(deps, {
      adapter: "codex",
      cwd: "/tmp",
      access: { profileRef: "codex-local" },
    })
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error("expected spawn")
    expect(result.descriptor.auth?.mode).toBe("subscription")
    expect(result.descriptor.auth?.credentialSource).toBe("cli-local-login")
    expect(verify).toHaveBeenCalledWith("codex", "codex", undefined)
    expect(result.descriptor.accessProfile).toMatchObject({
      profileRef: "codex-local",
      endpoint: "openai",
      method: "oauth-bearer",
    })
  })

  describe("a codex profile with its own login home", () => {
    let homeDir: string
    beforeEach(() => {
      homeDir = mkdtempSync(join(tmpdir(), "codex-profile-home-"))
    })
    afterEach(() => rmSync(homeDir, { recursive: true, force: true }))
    const writeLogin = (accountId: string) =>
      writeFileSync(
        join(homeDir, "auth.json"),
        JSON.stringify({ tokens: { access_token: "FAKE", refresh_token: "FAKE", id_token: "x.y.z", account_id: accountId } }),
      )
    const solo = (extra: Partial<import("@agentproto/auth").AuthProfile> = {}) => {
      authProfileState.profiles["codex-solo"] = {
        id: "codex-solo",
        endpoint: "openai",
        method: "oauth-bearer",
        source: "codex",
        codexHome: homeDir,
        ...extra,
      }
    }

    it("verifies THAT home (not the default login) and hands it to the driver as loginHome", async () => {
      const verify = vi.fn(async () => {})
      oauthState.verifyImpl = verify
      writeLogin("acct-solo")
      solo({ subaccount: { kind: "workspace", id: "acct-solo", name: "Solo Space" } })
      const startSession = vi.fn(async () => fakeAgentSession())
      const deps = baseDeps({
        resolveAgentAdapter: async () => ({
          startSession,
          commandPreview: "mock-adapter",
          authDescriptor: CODEX_EXTERNAL_DESCRIPTOR,
        }),
      }).deps
      const result = await spawnAgentSession(deps, { adapter: "codex", cwd: "/tmp", access: { profileRef: "codex-solo" } })
      expect(result.ok).toBe(true)
      if (!result.ok) throw new Error("expected spawn")
      expect(verify).not.toHaveBeenCalled()
      const spec = (startSession.mock.calls[0] as unknown as [{ auth?: { loginHome?: string; externalCredential?: boolean } }])[0].auth
      expect(spec?.externalCredential).toBe(true)
      expect(spec?.loginHome).toBe(homeDir)
      expect(result.descriptor.accessProfile).toMatchObject({
        profileRef: "codex-solo",
        subaccount: { kind: "workspace", id: "acct-solo" },
      })
    })

    it("a login bound to ANOTHER workspace is refused before any session starts", async () => {
      writeLogin("acct-team")
      solo({ subaccount: { kind: "workspace", id: "acct-solo" } })
      const { registry, deps } = authDeps()
      const result = await spawnAgentSession(deps, { adapter: "codex", cwd: "/tmp", access: { profileRef: "codex-solo" } })
      expect(result.ok).toBe(false)
      if (result.ok) throw new Error("expected refusal")
      expect(result.code).toBe("auth_source_unresolved")
      expect(result.message).toContain("acct-solo")
      expect(registry.list()).toHaveLength(0)
    })

    it("an empty home is refused with the login command for that home", async () => {
      solo()
      const { deps } = authDeps()
      const result = await spawnAgentSession(deps, { adapter: "codex", cwd: "/tmp", access: { profileRef: "codex-solo" } })
      expect(result.ok).toBe(false)
      if (result.ok) throw new Error("expected refusal")
      expect(result.message).toContain(homeDir)
    })
  })

  it("codex subscription profile + route.gateway openai (native match) spawns without base_url injection", async () => {
    const verify = vi.fn(async () => {})
    oauthState.verifyImpl = verify
    authProfileState.profiles["codex-local"] = {
      id: "codex-local",
      endpoint: "openai",
      method: "oauth-bearer",
      source: "codex",
      label: "My Codex login",
    }
    const { deps } = authDeps()
    const result = await spawnAgentSession(deps, {
      adapter: "codex",
      cwd: "/tmp",
      model: "gpt-5-codex",
      route: { gateway: "openai" },
      access: { profileRef: "codex-local" },
    })
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error("expected spawn")
    // Native fixed-provider route is direct: subscription stays eligible and no
    // gateway base_url is injected.
    expect(result.descriptor.auth?.mode).toBe("subscription")
    expect(result.descriptor.auth?.credentialSource).toBe("cli-local-login")
    expect(result.descriptor.auth?.provider).toBe("openai")
    expect(result.descriptor.auth?.setEnv).toBe("")
  })

  it("an unconfigured codex spawn stays ambient — no external login verified, no auth echo engaged", async () => {
    const verify = vi.fn(async () => {})
    oauthState.verifyImpl = verify
    const { deps } = authDeps()
    const result = await spawnAgentSession(deps, {
      adapter: "codex",
      cwd: "/tmp",
    })
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error("expected spawn")
    // Not explicit ⇒ the login is never verified and nothing is stamped as a
    // used local login (codex uses its own auth.json precedence).
    expect(verify).not.toHaveBeenCalled()
    expect(result.descriptor.auth?.credentialSource).not.toBe("cli-local-login")
  })
})

// External verification must resolve the ADAPTER's recipe, never the
// profile's/config's source: an external surface verifies the adapter CLI's
// OWN login file, and a source naming ANOTHER CLI's login (codex-local's
// `source: "codex"` on a mastracode spawn) used to shadow the adapter recipe
// — observed live as "provider 'codex' has no method 'openai-oauth'" instead
// of checking mastracode's own auth.json.
describe("spawnAgentSession — external verification uses the adapter's recipe, not the source", () => {
  const MASTRACODE_MULTI_SURFACE: AdapterAuthDescriptor = {
    modelDerivedApiKey: true,
    authSubscription: [
      { external: true, provider: "anthropic" },
      { external: true, provider: "openai" },
    ],
  }

  function authDeps() {
    const startSession = vi.fn(async () => fakeAgentSession())
    const resolveAgentAdapter: AgentAdapterResolver = async () => ({
      startSession,
      commandPreview: "mock-adapter",
      authDescriptor: MASTRACODE_MULTI_SURFACE,
    })
    return baseDeps({ resolveAgentAdapter })
  }

  beforeEach(() => {
    authProfileState.profiles = {}
    authProfileState.keychain = {}
    oauthState.verifyImpl = async () => {}
  })

  it("codex-local profile (source 'codex') on mastracode verifies mastracode's recipe + openai-oauth method", async () => {
    const verify = vi.fn(async () => {})
    oauthState.verifyImpl = verify
    authProfileState.profiles["codex-local"] = {
      id: "codex-local",
      endpoint: "openai",
      method: "oauth-bearer",
      source: "codex",
      label: "My Codex login",
    }
    const { deps } = authDeps()
    const result = await spawnAgentSession(deps, {
      adapter: "mastracode",
      cwd: "/tmp",
      model: "openai/gpt-5.1",
      access: { profileRef: "codex-local" },
    })
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error("expected spawn")
    expect(result.descriptor.auth?.mode).toBe("subscription")
    expect(result.descriptor.auth?.credentialSource).toBe("cli-local-login")
    expect(result.descriptor.auth?.setEnv).toBe("")
    // The adapter's recipe + the provider-keyed method — NOT the profile's
    // "codex" source recipe (which has no openai-oauth method at all).
    expect(verify).toHaveBeenCalledWith("mastracode", "mastracode", "openai-oauth")
    expect(result.warnings?.join("\n")).toMatch(/profile "codex-local" is not the login this session uses/)
  })

  it.each(["mastracode", "mastracode-inprocess"])("says nothing on %s when the profile is Mastra Code's own login", async adapter => {
    authProfileState.profiles["mastracode-own"] = {
      id: "mastracode-own",
      endpoint: "openai",
      method: "oauth-bearer",
      source: "mastracode",
      label: "Mastra Code login",
    }
    const { deps } = authDeps()
    const result = await spawnAgentSession(deps, {
      adapter,
      cwd: "/tmp",
      model: "openai/gpt-5.1",
      access: { profileRef: "mastracode-own" },
    })
    if (!result.ok) throw new Error("expected spawn")
    expect(result.warnings ?? []).not.toContainEqual(expect.stringContaining("is not the login"))
  })

  it("an anthropic subscription profile on mastracode verifies the anthropic-oauth method", async () => {
    const verify = vi.fn(async () => {})
    oauthState.verifyImpl = verify
    authProfileState.profiles["claude-subs"] = {
      id: "claude-subs",
      endpoint: "anthropic",
      method: "oauth-bearer",
      credentialRef: "agentproto.auth.anthropic.sub",
      label: "Claude Subs",
    }
    authProfileState.keychain["agentproto.auth.anthropic.sub"] = "sk-ant-oat01-sub"
    const { deps } = authDeps()
    const result = await spawnAgentSession(deps, {
      adapter: "mastracode",
      cwd: "/tmp",
      model: "anthropic/claude-sonnet-4-5",
      access: { profileRef: "claude-subs" },
    })
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error("expected spawn")
    expect(result.descriptor.auth?.credentialSource).toBe("cli-local-login")
    expect(verify).toHaveBeenCalledWith("mastracode", "mastracode", "anthropic-oauth")
  })

  it("config-defaults source naming another CLI's login still verifies the adapter's own recipe", async () => {
    const verify = vi.fn(async () => {})
    oauthState.verifyImpl = verify
    const { deps } = authDeps()
    const result = await spawnAgentSession(deps, {
      adapter: "mastracode",
      cwd: "/tmp",
      model: "anthropic/claude-sonnet-4-5",
      auth: { mode: "subscription", source: "claude-code-oauth" },
    })
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error("expected spawn")
    // NOT the "claude-code-oauth" recipe (Claude Code's own Keychain login) —
    // mastracode's login is the one that matters for an external spawn.
    expect(verify).toHaveBeenCalledWith("mastracode", "mastracode", "anthropic-oauth")
  })
})

// ── D2/D3 — two halves of the same class of bug: the model id handed to an
// adapter must match the form THAT adapter's manifest declares, and a
// model-derived-api-key adapter's OWN declared provider must win over the
// GLOBAL catalog's routing for the same id. ─────────────────────────────
describe("spawnAgentSession — D2/D3: wire model form + adapter-declared provider", () => {
  beforeEach(() => {
    storeKeys.value = {
      openai: "sk-openai-test0000",
      openrouter: "sk-or-v1-test0000",
      moonshot: "sk-moonshot-test0000",
    }
  })

  type CapturedSpawn = {
    model?: string
    auth?: { setEnv: string }
  }

  function makeResolver(
    descriptor: AdapterAuthDescriptor,
    opts: { routeSelection?: "free" | "derived-from-model" } = {},
  ): { resolver: AgentAdapterResolver; captured: CapturedSpawn[] } {
    const captured: CapturedSpawn[] = []
    const resolver: AgentAdapterResolver = async () => ({
      startSession: vi.fn(async (o: { model?: string; auth?: { setEnv: string } }) => {
        captured.push({ model: o.model, auth: o.auth })
        return fakeAgentSession()
      }),
      commandPreview: "mock-adapter",
      declaredOptions: DECLARES_BASE_URL,
      authDescriptor: descriptor,
      ...(opts.routeSelection ? { routeSelection: opts.routeSelection } : {}),
    })
    return { resolver, captured }
  }

  it("D2: a fixed-provider adapter (codex/openai) gets a BARE wire model — the catalog's vendor prefix is stripped", async () => {
    const { resolver, captured } = makeResolver({ provider: "openai" })
    const { registry } = baseDeps()
    const result = await spawnAgentSession(
      { registry, resolveAgentAdapter: resolver, loadDefaultsConfig: async () => undefined },
      { adapter: "codex", cwd: "/tmp", model: "openai/gpt-5", auth: { mode: "api-key" } },
    )
    expect(result.ok).toBe(true)
    // Was 'openai/gpt-5' before D2 — codex's manifest declares bare ids, so the
    // canonical catalog form tripped option_enum_violation at the driver.
    expect(captured[0]?.model).toBe("gpt-5")
  })

  it("D2: codex + native openai route strips the vendor prefix and does NOT inject base_url", async () => {
    const { resolver, captured } = makeResolver({ provider: "openai" })
    const { registry } = baseDeps()
    const result = await spawnAgentSession(
      { registry, resolveAgentAdapter: resolver, loadDefaultsConfig: async () => undefined },
      {
        adapter: "codex",
        cwd: "/tmp",
        model: "openai/gpt-5-codex",
        route: { gateway: "openai" },
        auth: { mode: "api-key", apiKey: "sk-proj-codex1234" },
      },
    )
    expect(result.ok).toBe(true)
    expect(captured[0]?.model).toBe("gpt-5-codex")
    // The openai preset's base_url is intentionally dropped for this native-
    // provider adapter; codex has no base_url option.
    expect(captured[0]?.auth?.setEnv).toBe("OPENAI_API_KEY")
  })

  it("D2: a modelDerivedApiKey adapter gets the router RE-ADDED as a literal leading segment (opencode/mastracode/jcode/pi/mastra-agent shape)", async () => {
    const { resolver, captured } = makeResolver(
      { modelDerivedApiKey: true },
      { routeSelection: "derived-from-model" },
    )
    const { registry } = baseDeps()
    const result = await spawnAgentSession(
      { registry, resolveAgentAdapter: resolver, loadDefaultsConfig: async () => undefined },
      { adapter: "hermes", cwd: "/tmp", model: "z-ai/glm-5.2@openrouter", auth: { mode: "api-key" } },
    )
    expect(result.ok).toBe(true)
    // The @route suffix is catalog-join metadata and never reaches the wire —
    // but for a `modelDerivedApiKey` adapter (opencode/mastracode/jcode/pi/
    // mastra-agent all set this; the REAL hermes manifest does not, this
    // fixture's `adapter: "hermes"` label is only a stand-in slug for the
    // generic contract) the gateway must survive as a literal LEADING path
    // segment: the adapter parses the wire model's own first segment to pick
    // which provider key to inject AND its ACP model selector validates that
    // same literal shape. Bare `z-ai/glm-5.2` is exactly the production bug
    // (`z-ai/glm-5.3-flash` sent bare to opencode 404'd — see
    // `model-wire.ts`'s `ModelWireOptions.modelDerivedApiKey` doc); the wire
    // form opencode's own manifest actually advertises is
    // `openrouter/z-ai/glm-5.2`.
    expect(captured[0]?.model).toBe("openrouter/z-ai/glm-5.2")
  })

  it("D3: the adapter's OWN declared provider wins over the catalog (pi bills kimi via moonshot, not openrouter)", async () => {
    const { resolver, captured } = makeResolver(
      {
        modelDerivedApiKey: true,
        modelProviders: { "moonshotai/kimi-k2.7-code": "moonshot" },
      },
      { routeSelection: "derived-from-model" },
    )
    const { registry } = baseDeps()
    const result = await spawnAgentSession(
      { registry, resolveAgentAdapter: resolver, loadDefaultsConfig: async () => undefined },
      { adapter: "pi", cwd: "/tmp", model: "moonshotai/kimi-k2.7-code", auth: { mode: "api-key" } },
    )
    expect(result.ok).toBe(true)
    // The GLOBAL catalog routes this id to openrouter; pi bills it via
    // moonshot. Before D3 the resolver took the catalog's answer and injected
    // OPENROUTER_API_KEY — the wrong wallet — while the access-profile
    // eligibility check (already modelProviders-aware) cleared moonshot.
    expect(captured[0]?.auth?.setEnv).toBe("MOONSHOT_API_KEY")
  })

  it("D3: a model the adapter declares NO provider for still falls back to the catalog", async () => {
    const { resolver, captured } = makeResolver(
      {
        modelDerivedApiKey: true,
        modelProviders: { "moonshotai/kimi-k2.7-code": "moonshot" },
      },
      { routeSelection: "derived-from-model" },
    )
    const { registry } = baseDeps()
    const result = await spawnAgentSession(
      { registry, resolveAgentAdapter: resolver, loadDefaultsConfig: async () => undefined },
      { adapter: "pi", cwd: "/tmp", model: "z-ai/glm-5.2@openrouter", auth: { mode: "api-key" } },
    )
    expect(result.ok).toBe(true)
    expect(captured[0]?.auth?.setEnv).toBe("OPENROUTER_API_KEY")
  })
})

describe("spawnAgentSession — model/route reconciliation", () => {
  function localResolver(descriptor?: AdapterAuthDescriptor): {
    resolver: AgentAdapterResolver
  } {
    const resolver: AgentAdapterResolver = async () => ({
      startSession: async () => fakeAgentSession(),
      commandPreview: "mock-adapter",
      ...(descriptor ? { authDescriptor: descriptor } : {}),
    })
    return { resolver }
  }

  it("synthesizes route.gateway from a model-only override with explicit @route", async () => {
    const { resolver } = localResolver()
    const { registry } = baseDeps()
    const result = await spawnAgentSession(
      { registry, resolveAgentAdapter: resolver, loadDefaultsConfig: async () => undefined },
      { adapter: "mock", cwd: "/tmp", model: "z-ai/glm-5.2@openrouter" },
    )
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.descriptor.model).toBe("z-ai/glm-5.2@openrouter")
      expect(result.descriptor.route).toEqual({ gateway: "openrouter" })
    }
  })

  it("throws when model and route overrides contradict each other", async () => {
    const { resolver } = localResolver()
    const { registry } = baseDeps()
    await expect(
      spawnAgentSession(
        { registry, resolveAgentAdapter: resolver, loadDefaultsConfig: async () => undefined },
        {
          adapter: "mock",
          cwd: "/tmp",
          model: "z-ai/glm-5.2@openrouter",
          route: { gateway: "requesty" },
        },
      ),
    ).rejects.toThrow(/pins route "openrouter" but route override is "requesty"/)
  })

  it("keeps a parseable model + route pair that agree", async () => {
    const { resolver } = localResolver()
    const { registry } = baseDeps()
    const result = await spawnAgentSession(
      { registry, resolveAgentAdapter: resolver, loadDefaultsConfig: async () => undefined },
      {
        adapter: "mock",
        cwd: "/tmp",
        model: "z-ai/glm-5.2@openrouter",
        route: { gateway: "openrouter" },
      },
    )
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.descriptor.model).toBe("z-ai/glm-5.2@openrouter")
      expect(result.descriptor.route).toEqual({ gateway: "openrouter" })
    }
  })

  it("leaves a bare model + route pair untouched", async () => {
    const { resolver } = localResolver()
    const { registry } = baseDeps()
    const result = await spawnAgentSession(
      { registry, resolveAgentAdapter: resolver, loadDefaultsConfig: async () => undefined },
      { adapter: "mock", cwd: "/tmp", model: "claude-opus-4-8", route: { gateway: "anthropic" } },
    )
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.descriptor.model).toBe("claude-opus-4-8")
      expect(result.descriptor.route).toEqual({ gateway: "anthropic" })
    }
  })

  // Hermes false-positive fix: a by-model-router adapter (no fixed
  // `authDescriptor.provider` — hermes, pi, opencode) that spawns a model
  // with NO explicit `@route` suffix and NO caller-supplied `route` still
  // bills a real gateway (derived via `getModelProvider`, mirroring what
  // `resolveAuthSpec` independently resolves for the credential). Before
  // this fix the descriptor's `route` stayed empty, so the VS Code
  // change-model picker's `resolveEffectiveRoute(session.model,
  // session.route?.gateway)` fell back to treating the session as running
  // the model's bare/direct route and flagged a false "restart required"
  // the moment the operator picked another row on the SAME gateway.
  it("stamps the resolved gateway onto the descriptor for a by-model-router adapter with no explicit route", async () => {
    const { resolver } = localResolver({})
    const { registry } = baseDeps()
    const result = await spawnAgentSession(
      { registry, resolveAgentAdapter: resolver, loadDefaultsConfig: async () => undefined },
      { adapter: "hermes", cwd: "/tmp", model: "deepseek/deepseek-v3.2" },
    )
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.descriptor.model).toBe("deepseek/deepseek-v3.2")
      expect(result.descriptor.route).toEqual({ gateway: "openrouter" })
    }
  })

  it("does NOT stamp a route for a fixed-provider adapter's direct spawn (no regression)", async () => {
    const { resolver } = localResolver({ provider: "anthropic" })
    const { registry } = baseDeps()
    const result = await spawnAgentSession(
      { registry, resolveAgentAdapter: resolver, loadDefaultsConfig: async () => undefined },
      { adapter: "claude-code", cwd: "/tmp", model: "claude-opus-4-8" },
    )
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.descriptor.route).toBeUndefined()
    }
  })
})

describe("spawnAgentSession — child→parent report-back plumbing", () => {
  function scopeWithOwner(ownerSessionId: string): OrchestratorScope {
    return {
      token: "tok",
      tools: new Set(["agent_start", "message_parent"]),
      ownerSessionId,
      depth: 0,
      maxDepth: 3,
      maxChildren: 8,
      role: "supervisor",
    }
  }

  function makeBuildOrchestratorMcp(): {
    entry: AcpMcpServer
    build: NonNullable<SpawnAgentSessionDeps["buildOrchestratorMcp"]>
  } {
    const entry: AcpMcpServer = {
      name: "agentproto",
      transport: "http",
      ref: "http://127.0.0.1:1/mcp/orchestrator?scope=report-tok",
    }
    const build = vi.fn(() => ({
      entry,
      bindLifecycle: () => () => {},
    }))
    return { entry, build }
  }

  it("injects AGENTPROTO_PARENT_SESSION_ID for a scope-attributed child; a root spawn never carries it", async () => {
    const startSession = vi.fn(async (_opts: { env?: Record<string, string> }) =>
      fakeAgentSession(),
    )
    const { deps } = baseDeps({ resolveAgentAdapter: makeResolver(startSession) })

    const child = await spawnAgentSession(
      { ...deps, callerScope: scopeWithOwner("sess_parent01") },
      { adapter: "mock", cwd: "/tmp", workspaceSlug: "w" },
    )
    expect(child.ok).toBe(true)
    expect(startSession.mock.calls[0]?.[0]?.env?.[PARENT_SESSION_ID_ENV]).toBe("sess_parent01")

    const root = await spawnAgentSession(deps, {
      adapter: "mock",
      cwd: "/tmp",
      workspaceSlug: "w",
    })
    expect(root.ok).toBe(true)
    expect(startSession.mock.calls[1]?.[0]?.env).not.toHaveProperty(PARENT_SESSION_ID_ENV)
  })

  it("a gateway-less child with a parent gets a minimal report-back + receive scope (role-independent, no delegation)", async () => {
    const { entry, build } = makeBuildOrchestratorMcp()
    const { deps } = baseDeps({ buildOrchestratorMcp: build })

    const result = await spawnAgentSession(
      { ...deps, callerScope: scopeWithOwner("sess_parent01") },
      // Depth 1 → executor default: proves the report-only scope is minted
      // even for the role whose delegation gate strips agent_start/agent_prompt.
      { adapter: "mock", cwd: "/tmp", workspaceSlug: "w" },
    )
    expect(result.ok).toBe(true)
    expect(build).toHaveBeenCalledTimes(1)
    expect(build).toHaveBeenCalledWith({
      tools: ["message_parent", "message_send", "message_reply", "inbox_wait", "inbox_list", "inbox_ack"],
      role: "executor",
    })
    if (result.ok) {
      expect(result.descriptor.mcpServers).toEqual([entry])
    }
  })

  it("explicit `mcpServers` (even []) is a deliberate opt-out — no report-only scope minted", async () => {
    const { build } = makeBuildOrchestratorMcp()
    const { deps } = baseDeps({ buildOrchestratorMcp: build })

    const result = await spawnAgentSession(
      { ...deps, callerScope: scopeWithOwner("sess_parent01") },
      { adapter: "mock", cwd: "/tmp", workspaceSlug: "w", mcpServers: [] },
    )
    expect(result.ok).toBe(true)
    expect(build).not.toHaveBeenCalled()
  })

  it("`orchestrator: false` opts out of ANY injected scope, report-only included", async () => {
    const { build } = makeBuildOrchestratorMcp()
    const { deps } = baseDeps({ buildOrchestratorMcp: build })

    const result = await spawnAgentSession(
      { ...deps, callerScope: scopeWithOwner("sess_parent01") },
      { adapter: "mock", cwd: "/tmp", workspaceSlug: "w", orchestrator: false },
    )
    expect(result.ok).toBe(true)
    expect(build).not.toHaveBeenCalled()
  })

  it("hermes default gateway already reaches message_parent on the root /mcp server — no extra scope minted on top", async () => {
    const { build } = makeBuildOrchestratorMcp()
    const { deps } = baseDeps({
      buildOrchestratorMcp: build,
      daemonMcpUrl: "http://127.0.0.1:18790/mcp",
    })

    const result = await spawnAgentSession(
      { ...deps, callerScope: scopeWithOwner("sess_parent01") },
      { adapter: "hermes", cwd: "/tmp", workspaceSlug: "w" },
    )
    expect(result.ok).toBe(true)
    expect(build).not.toHaveBeenCalled()
    if (result.ok) {
      // The executor-default denyTools strip keeps the delegation surface
      // out but never names message_parent — the child keeps its report-back.
      const ref = result.descriptor.mcpServers?.[0]?.ref ?? ""
      expect(ref).toContain("denyTools=agent_start,agent_prompt")
      expect(ref).not.toContain("message_parent")
    }
  })

  it("a parentless root spawn mints nothing — there is no one to report to", async () => {
    const { build } = makeBuildOrchestratorMcp()
    const { deps } = baseDeps({ buildOrchestratorMcp: build })

    const result = await spawnAgentSession(deps, {
      adapter: "mock",
      cwd: "/tmp",
      workspaceSlug: "w",
    })
    expect(result.ok).toBe(true)
    expect(build).not.toHaveBeenCalled()
    if (result.ok) {
      expect(result.descriptor.mcpServers ?? []).toEqual([])
    }
  })

  it("the composed prompt tells a parented child who spawned it and how to report back, between disposition and task", async () => {
    const startSession = vi.fn(async () => fakeAgentSession())
    const { registry, deps } = baseDeps({ resolveAgentAdapter: makeResolver(startSession) })
    const sendPrompt = vi.spyOn(registry, "sendPrompt").mockResolvedValue(undefined)

    const result = await spawnAgentSession(
      { ...deps, callerScope: scopeWithOwner("sess_parent01") },
      {
        adapter: "mock",
        cwd: "/tmp",
        workspaceSlug: "w",
        prompt: "fix the bug",
        wait: true,
      },
    )
    expect(result.ok).toBe(true)
    expect(sendPrompt).toHaveBeenCalledTimes(1)
    const sentMessage = sendPrompt.mock.calls[0]?.[1]
    const prompt = typeof sentMessage === "string" ? sentMessage : ""
    const dispositionIdx = prompt.indexOf(EXECUTOR_ROLE.disposition)
    const lineageIdx = prompt.indexOf("You were spawned by session sess_parent01")
    const taskIdx = prompt.indexOf("fix the bug")
    expect(dispositionIdx).toBeGreaterThanOrEqual(0)
    expect(lineageIdx).toBeGreaterThan(dispositionIdx)
    expect(taskIdx).toBeGreaterThan(lineageIdx)
    expect(prompt).toContain(PARENT_SESSION_ID_ENV)
    expect(prompt).toContain("message_parent")
  })
})

describe("spawnAgentSession — AGENTS.md injection (WP-R2)", () => {
  it("injects the AGENTS.md block after the role disposition and before the caller's prompt, plus the cd-contract line", async () => {
    const startSession = vi.fn(async () => fakeAgentSession())
    const { registry, deps } = baseDeps({
      resolveAgentAdapter: makeResolver(startSession),
      resolveAgentsMd: async () => ({
        mode: "inline",
        path: "/x/AGENTS.md",
        block: "--- AGENTS.md (/x/AGENTS.md) ---\ninline content\n--- end AGENTS.md ---",
        contractLine: "THE_CONTRACT_LINE",
      }),
    })
    const sendPrompt = vi.spyOn(registry, "sendPrompt").mockResolvedValue(undefined)

    const result = await spawnAgentSession(deps, {
      adapter: "mock",
      cwd: "/tmp",
      role: "executor",
      prompt: "do the thing",
      wait: true,
    })
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error("expected success")
    expect(sendPrompt).toHaveBeenCalledTimes(1)
    const prompt = sendPrompt.mock.calls[0]?.[1] as string
    const dispositionIdx = prompt.indexOf(EXECUTOR_ROLE.disposition)
    const agIdx = prompt.indexOf("--- AGENTS.md (/x/AGENTS.md) ---")
    const contractIdx = prompt.indexOf("THE_CONTRACT_LINE")
    const taskIdx = prompt.indexOf("do the thing")
    expect(dispositionIdx).toBeGreaterThanOrEqual(0)
    expect(agIdx).toBeGreaterThan(dispositionIdx)
    expect(contractIdx).toBeGreaterThan(agIdx)
    expect(taskIdx).toBeGreaterThan(contractIdx)

    // Stamped on the descriptor too.
    expect(result.descriptor.agentsMd).toBe("/x/AGENTS.md")
    expect(result.descriptor.agentsMdMode).toBe("inline")
  })

  it("absent mode: no AGENTS.md up the walk → descriptor carries 'absent' and no path, and no AGENTS.md content is injected", async () => {
    // A real (non-repo) temp dir with nothing in it — the real resolver's git
    // probe reports non-repo, so only the dir itself is checked.
    const tmp = mkdtempSync(join(tmpdir(), "agentproto-am-absent-"))
    try {
      const startSession = vi.fn(async () => fakeAgentSession())
      const { deps } = baseDeps({
        resolveAgentAdapter: makeResolver(startSession),
        resolveAgentsMd: undefined, // fall through to the REAL resolver.
      })
      const result = await spawnAgentSession(deps, {
        adapter: "mock",
        cwd: tmp,
        prompt: "hi",
      })
      expect(result.ok).toBe(true)
      if (!result.ok) throw new Error("expected success")
      expect(result.descriptor.agentsMd).toBeUndefined()
      expect(result.descriptor.agentsMdMode).toBe("absent")
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it("a resolveAgentsMd failure falls back to 'absent' WITHOUT blocking the spawn, and still injects the real cd-contract line (never an empty one)", async () => {
    const startSession = vi.fn(async () => fakeAgentSession())
    const { registry, deps } = baseDeps({
      resolveAgentAdapter: makeResolver(startSession),
      resolveAgentsMd: async () => {
        throw new Error("git rev-parse blew up")
      },
    })
    const sendPrompt = vi.spyOn(registry, "sendPrompt").mockResolvedValue(undefined)

    const result = await spawnAgentSession(deps, {
      adapter: "mock",
      cwd: "/x",
      prompt: "hi",
      wait: true,
    })
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error("expected success")
    // The spawn succeeds despite the resolution failure — advisory-on-top-
    // of-the-role, never a hard gate.
    expect(result.descriptor.agentsMd).toBeUndefined()
    expect(result.descriptor.agentsMdMode).toBe("absent")
    // The cd-contract sentence is a static fact independent of resolution
    // succeeding — a read/git failure must not silently drop it.
    expect(sendPrompt).toHaveBeenCalledTimes(1)
    const prompt = sendPrompt.mock.calls[0]?.[1] as string
    expect(prompt).toContain(cdContractLine)
  })

  it("resolves + injects THIS repo's own AGENTS.md (pointer mode, since it's ≥ the 8 KiB default) and stamps it on the descriptor", async () => {
    // The repo root is four levels above this test file.
    const repoRoot = resolve(import.meta.dirname, "../../../../")
    const agentsMdPath = join(repoRoot, "AGENTS.md")
    expect(existsSync(agentsMdPath)).toBe(true)

    const startSession = vi.fn(async () => fakeAgentSession())
    const { registry, deps } = baseDeps({
      resolveAgentAdapter: makeResolver(startSession),
      resolveAgentsMd: undefined, // fall through to the REAL resolver.
    })
    const sendPrompt = vi.spyOn(registry, "sendPrompt").mockResolvedValue(undefined)

    const result = await spawnAgentSession(deps, {
      adapter: "mock",
      cwd: repoRoot,
      role: "executor",
      prompt: "verify the leaf contract",
      wait: true,
    })
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error("expected success")
    expect(result.descriptor.agentsMd).toBe(agentsMdPath)
    // This repo's AGENTS.md is well over 8 KiB → pointer mode.
    expect(result.descriptor.agentsMdMode).toBe("pointer")

    const prompt = sendPrompt.mock.calls[0]?.[1] as string
    expect(prompt).toContain("read it before your first tool call")
    const dispositionIdx = prompt.indexOf(EXECUTOR_ROLE.disposition)
    const pointerIdx = prompt.indexOf("read it before your first tool call")
    const taskIdx = prompt.indexOf("verify the leaf contract")
    expect(pointerIdx).toBeGreaterThan(dispositionIdx)
    expect(taskIdx).toBeGreaterThan(pointerIdx)
  })

  it("preserves an inherited pointer and grants only its exact external AGENTS.md path to the adapter", async () => {
    const startSession = vi.fn(
      async (_opts?: { additionalReadPaths?: string[] }) => fakeAgentSession(),
    )
    const { registry, deps } = baseDeps({
      resolveAgentAdapter: makeResolver(startSession),
      resolveAgentsMd: async () => ({
        mode: "pointer",
        path: "/repo/AGENTS.md",
        block: "Read the resolved AGENTS.md at /repo/AGENTS.md before your first tool call.",
        contractLine: cdContractLine,
      }),
    })
    const sendPrompt = vi.spyOn(registry, "sendPrompt").mockResolvedValue(undefined)

    const result = await spawnAgentSession(deps, {
      adapter: "mock",
      cwd: "/repo/apps/child",
      prompt: "follow the inherited contract",
      wait: true,
    })

    expect(result.ok).toBe(true)
    expect(sendPrompt.mock.calls[0]?.[1]).toContain("Read the resolved AGENTS.md")
    expect(startSession.mock.calls[0]?.[0]?.additionalReadPaths).toEqual(["/repo/AGENTS.md"])
  })

  it("inlines a small AGENTS.md when cwd is a non-repo dir carrying one (real resolver)", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "agentproto-am-inline-"))
    writeFileSync(join(tmp, "AGENTS.md"), "short contract body")
    try {
      const startSession = vi.fn(async () => fakeAgentSession())
      const { deps } = baseDeps({
        resolveAgentAdapter: makeResolver(startSession),
        resolveAgentsMd: undefined, // fall through to the REAL resolver.
      })
      const result = await spawnAgentSession(deps, {
        adapter: "mock",
        cwd: tmp,
        prompt: "hi",
      })
      expect(result.ok).toBe(true)
      if (!result.ok) throw new Error("expected success")
      expect(result.descriptor.agentsMd).toBe(join(tmp, "AGENTS.md"))
      expect(result.descriptor.agentsMdMode).toBe("inline")
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })
})

describe("spawnAgentSession — workspace RULES.md injection (WP-R4)", () => {
  const RULES_MD_BLOCK = "--- Workspace RULES.md (/buckets/demo-app/RULES.md) ---\nCONTENT\n--- end Workspace RULES.md ---"

  it("injects the RULES.md block BEFORE the role disposition and the caller's prompt, and stamps the path on the descriptor", async () => {
    const startSession = vi.fn(async () => fakeAgentSession())
    const { registry, deps } = baseDeps({
      resolveAgentAdapter: makeResolver(startSession),
      resolveWorkspaceRules: async () => ({
        path: "/buckets/demo-app/RULES.md",
        content: "CONTENT",
        block: RULES_MD_BLOCK,
      }),
    })
    const sendPrompt = vi.spyOn(registry, "sendPrompt").mockResolvedValue(undefined)

    const result = await spawnAgentSession(deps, {
      adapter: "mock",
      cwd: "/tmp",
      workspaceSlug: "demo-app",
      role: "executor",
      prompt: "do the thing",
      wait: true,
    })
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error("expected success")
    expect(sendPrompt).toHaveBeenCalledTimes(1)
    const prompt = sendPrompt.mock.calls[0]?.[1] as string
    const rulesIdx = prompt.indexOf(RULES_MD_BLOCK)
    const dispositionIdx = prompt.indexOf(EXECUTOR_ROLE.disposition)
    const taskIdx = prompt.indexOf("do the thing")
    expect(rulesIdx).toBeGreaterThanOrEqual(0)
    expect(dispositionIdx).toBeGreaterThan(rulesIdx) // RULES.md leads the composition.
    expect(taskIdx).toBeGreaterThan(dispositionIdx)

    // Stamped on the descriptor too — present-or-absent, no mode field.
    expect(result.descriptor.rulesMd).toBe("/buckets/demo-app/RULES.md")
  })

  it("no RULES.md → nothing extra injected, spawn unaffected, no rulesMd on the descriptor", async () => {
    const startSession = vi.fn(async () => fakeAgentSession())
    const { registry, deps } = baseDeps({
      resolveAgentAdapter: makeResolver(startSession),
      resolveWorkspaceRules: async () => ({}), // absent.
    })
    const sendPrompt = vi.spyOn(registry, "sendPrompt").mockResolvedValue(undefined)

    const result = await spawnAgentSession(deps, {
      adapter: "mock",
      cwd: "/tmp",
      workspaceSlug: "demo-app",
      role: "executor",
      prompt: "do the thing",
      wait: true,
    })
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error("expected success")
    expect(result.descriptor.rulesMd).toBeUndefined()
    expect(sendPrompt).toHaveBeenCalledTimes(1)
    const prompt = sendPrompt.mock.calls[0]?.[1] as string
    expect(prompt).not.toContain("Workspace RULES.md")
    // The spawn is otherwise unaffected — the caller's ask still arrives.
    expect(prompt).toContain("do the thing")
  })

  it("a resolveWorkspaceRules read failure falls through to absent WITHOUT blocking the spawn (advisory, never a hard gate)", async () => {
    const startSession = vi.fn(async () => fakeAgentSession())
    const { registry, deps } = baseDeps({
      resolveAgentAdapter: makeResolver(startSession),
      resolveWorkspaceRules: async () => {
        throw new Error("EACCES: permission denied reading RULES.md")
      },
    })
    const sendPrompt = vi.spyOn(registry, "sendPrompt").mockResolvedValue(undefined)

    const result = await spawnAgentSession(deps, {
      adapter: "mock",
      cwd: "/x",
      workspaceSlug: "demo-app",
      prompt: "hi",
      wait: true,
    })
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error("expected success")
    expect(result.descriptor.rulesMd).toBeUndefined()
    expect(sendPrompt).toHaveBeenCalledTimes(1)
    const prompt = sendPrompt.mock.calls[0]?.[1] as string
    expect(prompt).not.toContain("Workspace RULES.md")
    expect(prompt).toContain("hi")
  })

  it("acceptance: a bare spawn in a workspace whose RULES.md carries the four plan rules gets them all in the composed prompt reaching the adapter", async () => {
    // The four rules named in the plan — main checkout untouchable, PR-only
    // never merge, named staging, no AI attribution.
    const fourRules = [
      "NEVER touch the main checkout — work only in your own isolated worktree",
      "PR-only: never merge; open a ready PR and stop",
      "STAGING: only deploy to the named staging environment spelled out in the brief",
      "No AI attribution in commits or PR bodies",
    ].join("\n")
    const startSession = vi.fn(async () => fakeAgentSession())
    const { registry, deps } = baseDeps({
      resolveAgentAdapter: makeResolver(startSession),
      resolveWorkspaceRules: async () => ({
        path: "/buckets/demo-app/RULES.md",
        content: fourRules,
        block: `--- Workspace RULES.md (/buckets/demo-app/RULES.md) ---\n${fourRules}\n--- end Workspace RULES.md ---`,
      }),
    })
    const sendPrompt = vi.spyOn(registry, "sendPrompt").mockResolvedValue(undefined)

    // A bare spawn — trivial prompt, no elaborate brief; the rules must ride
    // along on their own.
    const result = await spawnAgentSession(deps, {
      adapter: "mock",
      cwd: "/tmp",
      workspaceSlug: "demo-app",
      role: "executor",
      prompt: "hello",
      wait: true,
    })
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error("expected success")
    const prompt = sendPrompt.mock.calls[0]?.[1] as string
    for (const rule of fourRules.split("\n")) {
      expect(prompt).toContain(rule)
    }
    expect(result.descriptor.rulesMd).toBe("/buckets/demo-app/RULES.md")
  })

  it("system-tagging rides along for free: the RULES.md block is part of the daemon-composed preamble recorded as the system slice (WP-R3 generalizes)", async () => {
    const startSession = vi.fn(async () => fakeAgentSession())
    const { registry, deps } = baseDeps({
      resolveAgentAdapter: makeResolver(startSession),
      resolveWorkspaceRules: async () => ({
        path: "/buckets/demo-app/RULES.md",
        content: "CONTENT",
        block: RULES_MD_BLOCK,
      }),
    })
    const sendPrompt = vi.spyOn(registry, "sendPrompt").mockResolvedValue(undefined)

    const result = await spawnAgentSession(deps, {
      adapter: "mock",
      cwd: "/tmp",
      workspaceSlug: "demo-app",
      role: "executor",
      prompt: "do the thing",
      wait: true,
    })
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error("expected success")
    const [id, message, opts] = sendPrompt.mock.calls[0] ?? []
    expect(id).toBe(result.descriptor.id)
    // The adapter still receives the single composed string, RULES.md first.
    expect(message).toContain(RULES_MD_BLOCK)
    // The system slice is everything ahead of the caller's ask — including
    // RULES.md — because composedPreamble() recovers it automatically.
    expect(opts?.system).toContain(RULES_MD_BLOCK)
    expect(opts?.system).toContain(EXECUTOR_ROLE.disposition)
  })
})

describe("spawnAgentSession — browser: \"headless\"", () => {
  const browserEntry: AcpMcpServer = {
    name: "browser",
    transport: "stdio",
    ref: "/usr/bin/node",
    args: ["/p/chrome-devtools-mcp.js", "--headless", "--isolated"],
    env: { CHROME_DEVTOOLS_MCP_NO_UPDATE_CHECKS: "1" },
  }
  function browserDeps(overrides: Partial<SpawnAgentSessionDeps> = {}) {
    const startSession = vi.fn(async (_opts: Record<string, unknown>) => fakeAgentSession())
    const resolveHeadlessBrowser = vi.fn(async () => ({
      entry: browserEntry,
      readPaths: ["/home/u/.agentproto/chrome-mcp", "/Applications/Google Chrome.app"],
    }))
    const { registry, deps } = baseDeps({
      resolveAgentAdapter: makeResolver(startSession),
      resolveHeadlessBrowser,
      loadDefaultsConfig: async () => ({}),
      ...overrides,
    })
    return { registry, deps, startSession, resolveHeadlessBrowser }
  }

  it("appends the browser mount AFTER the default self-mount, without suppressing it", async () => {
    const { deps, resolveHeadlessBrowser } = browserDeps({ daemonMcpUrl: "http://127.0.0.1:18790/mcp" })
    const result = await spawnAgentSession(deps, {
      adapter: "hermes",
      cwd: "/tmp",
      role: "supervisor",
      browser: "headless",
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.descriptor.mcpServers?.map(e => e.name)).toEqual(["agentproto", "browser"])
    expect(result.descriptor.mcpServers?.[1]).toEqual(browserEntry)
    expect(resolveHeadlessBrowser).toHaveBeenCalledWith({ sessionId: result.descriptor.id, cwd: "/tmp" })
  })

  it("merges with a caller mcpServers list and threads the read grants to the adapter", async () => {
    const { deps, startSession } = browserDeps()
    const caller: AcpMcpServer = { name: "room", transport: "http", ref: "http://x/mcp" }
    const result = await spawnAgentSession(deps, {
      adapter: "mock",
      cwd: "/tmp",
      mcpServers: [caller],
      browser: "headless",
      commandSandbox: "workspace",
    })
    expect(result.ok).toBe(true)
    const opts = startSession.mock.calls[0]?.[0] as { mcpServers?: AcpMcpServer[]; additionalReadPaths?: string[] }
    expect(opts.mcpServers?.map(e => e.name)).toEqual(["room", "browser"])
    expect(opts.additionalReadPaths).toEqual(["/home/u/.agentproto/chrome-mcp", "/Applications/Google Chrome.app"])
  })

  it("an explicit `mcpServers: []` still opts out of the self-mount but gets the requested browser", async () => {
    const { deps } = browserDeps({ daemonMcpUrl: "http://127.0.0.1:18790/mcp" })
    const result = await spawnAgentSession(deps, {
      adapter: "hermes",
      cwd: "/tmp",
      mcpServers: [],
      browser: "headless",
    })
    expect(result.ok).toBe(true)
    if (result.ok) expect(result.descriptor.mcpServers?.map(e => e.name)).toEqual(["browser"])
  })

  it("a caller entry already named `browser` wins; no second server is added", async () => {
    const { deps } = browserDeps()
    const mine: AcpMcpServer = { name: "browser", transport: "stdio", ref: "/my/browser-mcp" }
    const result = await spawnAgentSession(deps, { adapter: "mock", cwd: "/tmp", mcpServers: [mine], browser: "headless" })
    expect(result.ok).toBe(true)
    if (result.ok) expect(result.descriptor.mcpServers).toEqual([mine])
  })

  it("adds the tool hint to the composed prompt", async () => {
    const { registry, deps } = browserDeps()
    const sendPrompt = vi.spyOn(registry, "sendPrompt").mockResolvedValue(undefined)
    await spawnAgentSession(deps, { adapter: "mock", cwd: "/tmp", role: "executor", browser: "headless", prompt: "check the page", wait: true })
    const prompt = String(sendPrompt.mock.calls[0]?.[1] ?? "")
    expect(prompt).toContain("mcp__browser__")
    expect(prompt).toContain("take_screenshot")
    expect(prompt.indexOf("mcp__browser__")).toBeLessThan(prompt.indexOf("check the page"))
  })

  it("off by default: no resolver call, no mount, no hint", async () => {
    const { registry, deps, resolveHeadlessBrowser } = browserDeps()
    const sendPrompt = vi.spyOn(registry, "sendPrompt").mockResolvedValue(undefined)
    const result = await spawnAgentSession(deps, { adapter: "mock", cwd: "/tmp", prompt: "hi", wait: true })
    expect(result.ok).toBe(true)
    expect(resolveHeadlessBrowser).not.toHaveBeenCalled()
    if (result.ok) expect(result.descriptor.mcpServers ?? []).not.toContainEqual(browserEntry)
    expect(String(sendPrompt.mock.calls[0]?.[1] ?? "")).not.toContain("mcp__browser__")
  })

  it("resolves the mode explicit > role > preset > defaults.spawn.browser", async () => {
    const headlessRole = { ...EXECUTOR_ROLE, name: "browsing-executor", browser: "headless" as const }
    // role default ON, explicit false wins
    let d = browserDeps({ loadRoleRegistry: async () => ({ "browsing-executor": headlessRole }) })
    await spawnAgentSession(d.deps, { adapter: "mock", cwd: "/tmp", role: "browsing-executor", browser: false })
    expect(d.resolveHeadlessBrowser).not.toHaveBeenCalled()
    // role default ON applies
    d = browserDeps({ loadRoleRegistry: async () => ({ "browsing-executor": headlessRole }) })
    await spawnAgentSession(d.deps, { adapter: "mock", cwd: "/tmp", role: "browsing-executor" })
    expect(d.resolveHeadlessBrowser).toHaveBeenCalledTimes(1)
    // preset ON applies when role has no opinion
    d = browserDeps()
    await spawnAgentSession(d.deps, { adapter: "mock", cwd: "/tmp", preset: { id: "p", label: "P", browser: "headless" } })
    expect(d.resolveHeadlessBrowser).toHaveBeenCalledTimes(1)
    // config default ON applies last
    d = browserDeps({ loadDefaultsConfig: async () => ({ spawn: { browser: "headless" } }) })
    await spawnAgentSession(d.deps, { adapter: "mock", cwd: "/tmp" })
    expect(d.resolveHeadlessBrowser).toHaveBeenCalledTimes(1)
  })

  it("rejects an explicit browser on a sandbox spawn, before anything boots", async () => {
    const { registry, deps, resolveHeadlessBrowser } = browserDeps()
    const result = await spawnAgentSession(deps, { adapter: "mock", cwd: "/tmp", sandbox: "e2b", browser: "headless" })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.code).toBe("browser_unsupported")
    expect(resolveHeadlessBrowser).not.toHaveBeenCalled()
    expect(registry.list()).toHaveLength(0)
  })

  it("fails the spawn loudly when the browser can't be set up", async () => {
    const { registry, deps } = browserDeps({
      resolveHeadlessBrowser: async () => {
        throw new Error("No Chrome found.")
      },
    })
    const result = await spawnAgentSession(deps, { adapter: "mock", cwd: "/tmp", browser: "headless" })
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.code).toBe("browser_unavailable")
      expect(result.message).toContain("No Chrome found.")
    }
    expect(registry.list()).toHaveLength(0)
  })
})

// ── ensureLlmEndpointRunning (daemon-managed-gateway self-heal) ─────────────
//
// Nothing else starts the local llm-endpoint proxy sidecar lazily — a spawn
// whose resolved gateway is "llm-endpoint" used to assume it was already
// running (started externally, or via the llm_endpoint_start MCP tool).
// These tests pin: the hook fires exactly for that one gateway id, is
// awaited before the adapter's startSession runs, and a rejection never
// fails the spawn itself.
describe("spawnAgentSession — ensureLlmEndpointRunning self-heal", () => {
  it("calls the hook for an explicit route:{gateway:\"llm-endpoint\"} spawn", async () => {
    const ensureLlmEndpointRunning = vi.fn(async () => {})
    const { deps } = baseDeps({ ensureLlmEndpointRunning })

    const result = await spawnAgentSession(deps, {
      adapter: "mock",
      cwd: "/tmp",
      route: { gateway: "llm-endpoint" },
    })

    expect(result.ok).toBe(true)
    expect(ensureLlmEndpointRunning).toHaveBeenCalledTimes(1)
  })

  it("does NOT call the hook for a different gateway", async () => {
    const ensureLlmEndpointRunning = vi.fn(async () => {})
    const { deps } = baseDeps({ ensureLlmEndpointRunning })

    await spawnAgentSession(deps, {
      adapter: "mock",
      cwd: "/tmp",
      route: { gateway: "openrouter" },
    })

    expect(ensureLlmEndpointRunning).not.toHaveBeenCalled()
  })

  it("does NOT call the hook for a spawn with no route at all", async () => {
    const ensureLlmEndpointRunning = vi.fn(async () => {})
    const { deps } = baseDeps({ ensureLlmEndpointRunning })

    await spawnAgentSession(deps, { adapter: "mock", cwd: "/tmp" })

    expect(ensureLlmEndpointRunning).not.toHaveBeenCalled()
  })

  it("is awaited before the adapter's startSession runs", async () => {
    const order: string[] = []
    const ensureLlmEndpointRunning = vi.fn(async () => {
      order.push("ensure")
    })
    const startSession = vi.fn(async () => {
      order.push("startSession")
      return fakeAgentSession()
    })
    const { deps } = baseDeps({
      ensureLlmEndpointRunning,
      resolveAgentAdapter: makeResolver(startSession),
    })

    await spawnAgentSession(deps, {
      adapter: "mock",
      cwd: "/tmp",
      route: { gateway: "llm-endpoint" },
    })

    expect(order).toEqual(["ensure", "startSession"])
  })

  it("a rejection from the hook never fails the spawn — best-effort only", async () => {
    const ensureLlmEndpointRunning = vi.fn(async () => {
      throw new Error("llm-endpoint bin not found")
    })
    const { deps } = baseDeps({ ensureLlmEndpointRunning })

    const result = await spawnAgentSession(deps, {
      adapter: "mock",
      cwd: "/tmp",
      route: { gateway: "llm-endpoint" },
    })

    expect(result.ok).toBe(true)
    expect(ensureLlmEndpointRunning).toHaveBeenCalledTimes(1)
  })

  it("is a no-op (never throws) when the deps don't wire the hook at all", async () => {
    const { deps } = baseDeps()
    const result = await spawnAgentSession(deps, {
      adapter: "mock",
      cwd: "/tmp",
      route: { gateway: "llm-endpoint" },
    })
    expect(result.ok).toBe(true)
  })
})

describe("spawnAgentSession — agent_start.inference (SESSION-INFERENCE-BINDING)", () => {
  beforeEach(() => {
    llmEndpointState.endpoints = []
    llmEndpointState.models = {}
    llmEndpointState.syncPiModelsCalls = 0
  })

  it("refuses when `inference` is combined with `model`/`route`/`access`", async () => {
    const { deps } = baseDeps()
    const result = await spawnAgentSession(deps, {
      adapter: "pi",
      cwd: "/tmp",
      model: "some-model",
      inference: { endpoint: "lmstudio" },
    })
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error("expected refusal")
    expect(result.code).toBe("inference_endpoint_unresolved")
    expect(result.message).toContain("mutually exclusive")
  })

  it("refuses with inference_endpoint_unresolved when the named endpoint isn't configured", async () => {
    const { deps } = baseDeps()
    const result = await spawnAgentSession(deps, {
      adapter: "pi",
      cwd: "/tmp",
      inference: { endpoint: "nope", model: "x" },
    })
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error("expected refusal")
    expect(result.code).toBe("inference_endpoint_unresolved")
    expect(result.message).toContain("not a configured endpoint")
  })

  it("refuses with inference_fit_check_failed on a clear miss, and the message is actionable", async () => {
    llmEndpointState.endpoints = [{ id: "lmstudio", kind: "openai", baseUrl: "http://127.0.0.1:1234/v1", connector: "lmstudio" }]
    llmEndpointState.models = { lmstudio: [{ id: "bonsai-27b-win", state: "loaded", loadedCtx: 32_768 }] }
    const { deps } = baseDeps()
    const result = await spawnAgentSession(deps, {
      adapter: "claude-code",
      cwd: "/tmp",
      inference: { endpoint: "lmstudio", model: "bonsai-27b-win" },
    })
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error("expected refusal")
    expect(result.code).toBe("inference_fit_check_failed")
    expect(result.message).toContain("claude-code")
    expect(result.message).toContain("pi")
    expect(result.message).toContain("inference.force")
  })

  it("`inference.force: true` overrides a fit-check miss and proceeds", async () => {
    llmEndpointState.endpoints = [{ id: "lmstudio", kind: "openai", baseUrl: "http://127.0.0.1:1234/v1", connector: "lmstudio" }]
    llmEndpointState.models = { lmstudio: [{ id: "bonsai-27b-win", state: "loaded", loadedCtx: 32_768 }] }
    const registerCustomRoute = (await import("@agentproto/model-catalog/route-identity")).registerCustomRoute
    registerCustomRoute("llm-endpoint", { flavor: "anthropic", baseUrl: "http://127.0.0.1:18090", authEnv: "LLM_ENDPOINT_ACCESS_TOKENS" })
    const startSession = vi.fn(async () => fakeAgentSession())
    const { deps } = baseDeps({ resolveAgentAdapter: makeResolver(startSession) })
    const result = await spawnAgentSession(deps, {
      adapter: "claude-code",
      cwd: "/tmp",
      inference: { endpoint: "lmstudio", model: "bonsai-27b-win", force: true },
    })
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error(`expected spawn, got: ${result.message}`)
    expect(result.descriptor.model).toBe("lmstudio/bonsai-27b-win")
  })

  it("resolves the model-only shorthand \"<model>@<endpoint>\" and projects claude-code through the llm-endpoint gateway route with deferredTools on", async () => {
    llmEndpointState.endpoints = [{ id: "lmstudio", kind: "openai", baseUrl: "http://127.0.0.1:1234/v1", connector: "lmstudio" }]
    llmEndpointState.models = { lmstudio: [{ id: "bonsai-27b-mac", state: "loaded", loadedCtx: 86_016 }] }
    const registerCustomRoute = (await import("@agentproto/model-catalog/route-identity")).registerCustomRoute
    registerCustomRoute("llm-endpoint", { flavor: "anthropic", baseUrl: "http://127.0.0.1:18090", authEnv: "LLM_ENDPOINT_ACCESS_TOKENS" })
    const { deps } = baseDeps()
    const result = await spawnAgentSession(deps, {
      adapter: "claude-code",
      cwd: "/tmp",
      inference: { model: "bonsai-27b-mac@lmstudio" },
    })
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error(`expected spawn, got: ${result.message}`)
    expect(result.descriptor.model).toBe("lmstudio/bonsai-27b-mac")
  })

  it("projects pi against a local endpoint with no route/access, and syncs pi's models.json first", async () => {
    llmEndpointState.endpoints = [{ id: "lmstudio", kind: "openai", baseUrl: "http://127.0.0.1:1234/v1", connector: "lmstudio" }]
    llmEndpointState.models = { lmstudio: [{ id: "bonsai-27b-win", state: "loaded", loadedCtx: 82_944 }] }
    const { deps } = baseDeps()
    const result = await spawnAgentSession(deps, {
      adapter: "pi",
      cwd: "/tmp",
      inference: { endpoint: "lmstudio", model: "bonsai-27b-win" },
    })
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error(`expected spawn, got: ${result.message}`)
    expect(result.descriptor.model).toBe("lmstudio/bonsai-27b-win")
    expect(llmEndpointState.syncPiModelsCalls).toBe(1)
  })

  it("device-endpoint offline surfaces as inference_endpoint_unresolved, distinct from a plain fit-check miss", async () => {
    const { deps } = baseDeps({
      probeDeviceInference: async () => ({ reachable: false, message: "pairing tunnel not connected" }),
    })
    const result = await spawnAgentSession(deps, {
      adapter: "pi",
      cwd: "/tmp",
      inference: { endpoint: "ollama@work-mac", model: "llama3" },
    })
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error("expected refusal")
    expect(result.code).toBe("inference_endpoint_unresolved")
    expect(result.message).toContain("offline or unreachable")
  })

  it("a device endpoint that IS reachable resolves with an unknown (never-blocking) fit check — claude-code via the gateway (pi has no device-endpoint wiring)", async () => {
    const registerCustomRoute = (await import("@agentproto/model-catalog/route-identity")).registerCustomRoute
    registerCustomRoute("llm-endpoint", { flavor: "anthropic", baseUrl: "http://127.0.0.1:18090", authEnv: "LLM_ENDPOINT_ACCESS_TOKENS" })
    const { deps } = baseDeps({
      probeDeviceInference: async () => ({ reachable: true, endpointId: "ollama", modelIds: ["llama3"] }),
    })
    const result = await spawnAgentSession(deps, {
      adapter: "claude-code",
      cwd: "/tmp",
      inference: { endpoint: "ollama@work-mac", model: "llama3" },
    })
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error(`expected spawn, got: ${result.message}`)
    expect(result.descriptor.model).toBe("ollama@work-mac/llama3")
  })

  it("pi against a device endpoint is refused — no generated provider config for that path yet", async () => {
    const { deps } = baseDeps({
      probeDeviceInference: async () => ({ reachable: true, endpointId: "ollama", modelIds: ["llama3"] }),
    })
    const result = await spawnAgentSession(deps, {
      adapter: "pi",
      cwd: "/tmp",
      inference: { endpoint: "ollama@work-mac", model: "llama3" },
    })
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error("expected refusal")
    expect(result.code).toBe("inference_endpoint_unresolved")
    expect(result.message).toContain("not supported yet")
  })

  it("refuses an unsupported harness (opencode) with an actionable message, no side effects", async () => {
    llmEndpointState.endpoints = [{ id: "lmstudio", kind: "openai", baseUrl: "http://127.0.0.1:1234/v1", connector: "lmstudio" }]
    llmEndpointState.models = { lmstudio: [{ id: "bonsai-27b-win", state: "loaded", loadedCtx: 82_944 }] }
    const { deps } = baseDeps()
    const result = await spawnAgentSession(deps, {
      adapter: "opencode",
      cwd: "/tmp",
      inference: { endpoint: "lmstudio", model: "bonsai-27b-win" },
    })
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error("expected refusal")
    expect(result.code).toBe("inference_endpoint_unresolved")
    expect(result.message).toContain("opencode")
    expect(llmEndpointState.syncPiModelsCalls).toBe(0)
  })
})

describe("spawnAgentSession — preset lastUsedAt stamp", () => {
  // Isolated HOME: unlike the rest of this file, these tests WRITE to
  // `~/.agentproto/presets.json` (via `touchUserPreset`), so they must never
  // touch the real file on the machine running the suite.
  let prevHome: string | undefined
  let home: string

  beforeEach(() => {
    prevHome = process.env.HOME
    home = mkdtempSync(join(tmpdir(), "agp-session-spawn-presets-"))
    process.env.HOME = home
  })

  afterEach(() => {
    if (prevHome === undefined) delete process.env.HOME
    else process.env.HOME = prevHome
    rmSync(home, { recursive: true, force: true })
  })

  it("stamps lastUsedAt on the preset a spawn resolved, preserving every other field", async () => {
    const { saveUserPreset, getUserPreset } = await import("../user-presets.js")
    await saveUserPreset({ id: "fast-route", label: "Fast route", model: "deepseek/deepseek-v4-pro" })
    expect((await getUserPreset("fast-route"))?.lastUsedAt).toBeUndefined()

    const { deps } = baseDeps()
    const result = await spawnAgentSession(deps, {
      adapter: "mock",
      cwd: "/tmp",
      preset: { id: "fast-route", label: "Fast route", model: "deepseek/deepseek-v4-pro" },
    })
    expect(result.ok).toBe(true)

    const stamped = await getUserPreset("fast-route")
    expect(stamped?.lastUsedAt).toEqual(expect.any(String))
    expect(stamped?.model).toBe("deepseek/deepseek-v4-pro")
  })

  it("a presetId with no matching stored preset is a no-op, not a spawn failure", async () => {
    const { deps } = baseDeps()
    const result = await spawnAgentSession(deps, {
      adapter: "mock",
      cwd: "/tmp",
      preset: { id: "never-saved", label: "Never saved" },
    })
    expect(result.ok).toBe(true)
  })
})

// ── worktree provisioning queue: progress, descriptor field, cancellation ────
describe("spawnAgentSession — provisioning progress and cancellation (daemon-wide queue)", () => {
  const ORIGINAL = "/repo/checkout"
  const isolated: WorktreeProvisionOutcome = { isolated: true, cwd: "/root/repo/q", branch: "wt/q" }

  function queueDeps() {
    const events = createSessionEventBus()
    const registry = createSessionsRegistry({ persist: false, sessionEvents: events })
    const startSession = vi.fn(async () => fakeAgentSession())
    const { deps } = baseDeps({ registry, resolveAgentAdapter: makeResolver(startSession) })
    const { provisionWorktree, calls, resolve, reject } = deferredProvisioner()
    const seen: { kind: string; phase?: string; position?: number; outcome?: string; sessionId: string }[] = []
    events.onAny(e => {
      if (e.type === "session:provisioning") seen.push(e)
    })
    return {
      registry,
      calls,
      resolve,
      reject,
      seen,
      deps: { ...deps, provisionWorktree, resolveWorktreeIsolation: pinMode("on-request") },
    }
  }

  it("hands the provisioner a signal, the parent as callerId, and a progress sink wired to the row", async () => {
    const { deps, calls, registry, resolve, seen } = queueDeps()
    const result = await spawnAgentSession(deps, {
      adapter: "mock",
      cwd: ORIGINAL,
      worktree: { async: true },
      parentSessionId: "ses_parent",
    })
    if (!result.ok) throw new Error("expected success")
    const id = result.descriptor.id
    const req = calls[0]!
    expect(req.signal).toBeInstanceOf(AbortSignal)
    expect(req.signal?.aborted).toBe(false)
    expect(req.callerId).toBe("ses_parent")

    // A fresh async spawn already reads as provisioning ("running" the cheap prep).
    expect(registry.get(id)?.provisioning).toMatchObject({ state: "running", phase: "worktree" })

    req.onProgress?.({ kind: "queued", position: 2, phase: "deps" })
    expect(registry.get(id)?.provisioning).toMatchObject({ state: "queued", position: 2, phase: "deps" })
    // The compact list projection carries it too.
    expect(registry.list().find(s => s.id === id)?.provisioning).toMatchObject({ state: "queued", position: 2 })

    req.onProgress?.({ kind: "started", phase: "deps" })
    const running = registry.get(id)?.provisioning
    expect(running).toMatchObject({ state: "running", phase: "deps" })
    expect(running?.position).toBeUndefined()

    req.onProgress?.({ kind: "phase", phase: "setup" })
    expect(registry.get(id)?.provisioning).toMatchObject({ state: "running", phase: "setup" })

    expect(seen.map(e => e.kind)).toEqual(["queued", "started", "phase"])
    expect(seen[0]).toMatchObject({ sessionId: id, position: 2, phase: "deps" })

    resolve(isolated)
    await vi.waitFor(() => expect(registry.get(id)?.status).toBe("running"))
    // Once the session is up, the field is gone.
    expect(registry.get(id)?.provisioning).toBeUndefined()
  })

  it("killing a starting session aborts its provisioning signal and clears the field", async () => {
    const { deps, calls, registry, seen } = queueDeps()
    const result = await spawnAgentSession(deps, { adapter: "mock", cwd: ORIGINAL, worktree: { async: true } })
    if (!result.ok) throw new Error("expected success")
    const id = result.descriptor.id
    const req = calls[0]!
    req.onProgress?.({ kind: "queued", position: 1, phase: "deps" })
    expect(req.signal?.aborted).toBe(false)

    registry.kill(id)

    expect(req.signal?.aborted).toBe(true)
    expect(registry.get(id)?.status).not.toBe("starting")
    expect(registry.get(id)?.provisioning).toBeUndefined()
    // A late report from the (now cancelled) provisioner never resurrects the field.
    req.onProgress?.({ kind: "done", outcome: "cancelled" })
    expect(registry.get(id)?.provisioning).toBeUndefined()
    expect(seen.at(-1)).toMatchObject({ kind: "done", outcome: "cancelled" })
  })

  it("a provisioning that fails ends the row without leaving a stale provisioning field", async () => {
    const { deps, registry, reject, calls } = queueDeps()
    const result = await spawnAgentSession(deps, { adapter: "mock", cwd: ORIGINAL, worktree: { async: true } })
    if (!result.ok) throw new Error("expected success")
    const id = result.descriptor.id
    calls[0]!.onProgress?.({ kind: "started", phase: "deps" })
    reject(new Error("depsCmd failed"))
    await vi.waitFor(() => expect(registry.get(id)?.status).toBe("error"))
    expect(registry.get(id)?.provisioning).toBeUndefined()
  })

  it("streams the setup output into the starting row, one [phase] line per complete line, and keeps the error readable", async () => {
    const { deps, calls, registry, reject } = queueDeps()
    const result = await spawnAgentSession(deps, { adapter: "mock", cwd: ORIGINAL, worktree: { async: true } })
    if (!result.ok) throw new Error("expected success")
    const id = result.descriptor.id
    const req = calls[0]!
    req.onProgress?.({ kind: "phase", phase: "setup" })
    req.onOutput?.("cloning nes", "stdout")
    req.onOutput?.("ted repos\nresolving\n\u001b[32mdone\u001b[0m\npartial", "stdout")
    const text = registry.readOutputTail(id, 50).join("\n")
    expect(text).toContain("[setup] cloning nested repos")
    expect(text).toContain("[setup] resolving")
    expect(text).toContain("[setup] done")
    expect(text).not.toContain("partial")
    expect(text).not.toContain("\u001b")

    const stall =
      'worktree provisioning stalled in phase "setup": no output for 2m00s (elapsed 2m05s); the process tree was killed.'
    reject(new Error(stall))
    await vi.waitFor(() => expect(registry.get(id)?.status).toBe("error"))
    expect(registry.get(id)?.lastError).toContain('stalled in phase "setup"')
    req.onOutput?.("late chunk\n", "stdout")
    expect(registry.readOutputTail(id, 50).join("\n")).not.toContain("late chunk")
  })

  it("forwards the per-spawn stallTimeoutMs / maxMs to the provisioner, on both the async and sync paths", async () => {
    const asyncRun = queueDeps()
    const a = await spawnAgentSession(asyncRun.deps, {
      adapter: "mock",
      cwd: ORIGINAL,
      worktree: { async: true, stallTimeoutMs: 5000, maxMs: 90000 },
    })
    expect(a.ok).toBe(true)
    expect(asyncRun.calls[0]).toMatchObject({ stallTimeoutMs: 5000, maxMs: 90000 })

    const syncRun = queueDeps()
    const pending = spawnAgentSession(syncRun.deps, {
      adapter: "mock",
      cwd: ORIGINAL,
      worktree: { async: false, stallTimeoutMs: 0 },
    })
    await vi.waitFor(() => expect(syncRun.calls).toHaveLength(1))
    expect(syncRun.calls[0]).toMatchObject({ stallTimeoutMs: 0 })
    expect(syncRun.calls[0]).not.toHaveProperty("maxMs")
    syncRun.resolve(isolated)
    await pending
  })

  it("the synchronous path still emits progress events keyed by the minted session id (no row to update)", async () => {
    const { deps, calls, seen, resolve } = queueDeps()
    const pending = spawnAgentSession(deps, { adapter: "mock", cwd: ORIGINAL, worktree: { async: false } })
    await vi.waitFor(() => expect(calls).toHaveLength(1))
    const req = calls[0]!
    expect(req.signal).toBeUndefined()
    req.onProgress?.({ kind: "queued", position: 1, phase: "deps" })
    expect(seen).toHaveLength(1)
    expect(seen[0]!.sessionId).toMatch(/^sess_/)
    resolve(isolated)
    const result = await pending
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error("expected success")
    // The event carried the id the session then adopted.
    expect(seen[0]!.sessionId).toBe(result.descriptor.id)
  })
})

describe("spawnAgentSession — rejected connect-time model apply", () => {
  it("stops claiming the requested model and records the mismatch, preferring the adapter's reported model", async () => {
    const session: AgentSessionLike = {
      ...fakeAgentSession(),
      modelApplyRejection: {
        requested: "claude-sonnet-5-5[1m]",
        reason: "API error: 429 rate_limit_error",
      },
      availableConfigOptions: [
        {
          id: "model",
          name: "Model",
          category: "model",
          type: "select",
          currentValue: "claude-sonnet-5",
          options: [{ value: "claude-sonnet-5", name: "Claude Sonnet 5" }],
        },
      ],
    }
    const { deps } = baseDeps({
      resolveAgentAdapter: async () => ({
        startSession: async () => session,
        commandPreview: "mock-adapter",
      }),
    })
    const result = await spawnAgentSession(deps, {
      adapter: "mock",
      cwd: "/tmp",
      model: "claude-sonnet-5-5[1m]",
    })
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error("expected spawn")
    expect(result.descriptor.model).toBe("claude-sonnet-5")
    expect(result.descriptor.activeModel).toBe("claude-sonnet-5")
    expect(result.descriptor.modelApplyRejection).toEqual({
      requested: "claude-sonnet-5-5[1m]",
      reason: "API error: 429 rate_limit_error",
    })
    expect(result.warnings?.join("\n")).toContain("claude-sonnet-5-5[1m]")
    expect(result.warnings?.join("\n")).toContain("claude-sonnet-5")
  })

  it("leaves the model unset when the adapter reports nothing, rather than claiming the rejected request", async () => {
    const session: AgentSessionLike = {
      ...fakeAgentSession(),
      modelApplyRejection: {
        requested: "claude-sonnet-5-5[1m]",
        reason: "API error: 429 rate_limit_error",
      },
    }
    const { deps } = baseDeps({
      resolveAgentAdapter: async () => ({
        startSession: async () => session,
        commandPreview: "mock-adapter",
      }),
    })
    const result = await spawnAgentSession(deps, {
      adapter: "mock",
      cwd: "/tmp",
      model: "claude-sonnet-5-5[1m]",
    })
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error("expected spawn")
    expect(result.descriptor.model).toBeUndefined()
    expect(result.descriptor.modelApplyRejection?.requested).toBe("claude-sonnet-5-5[1m]")
  })
})

describe("spawnAgentSession - auth-profile gate", () => {
  function scopeFor(ownerSessionId: string): OrchestratorScope {
    return {
      token: "tok",
      tools: new Set(["agent_start"]),
      ownerSessionId,
      depth: 0,
      maxDepth: 3,
      maxChildren: 8,
      role: "supervisor",
    }
  }

  function profileGateConfig(
    mode: "off" | "observe" | "enforce",
    sharedProfiles?: string[],
  ) {
    return {
      loadDefaultsConfig: async () => ({
        spawn: {
          profileGate: mode,
          ...(sharedProfiles !== undefined ? { sharedProfiles } : {}),
        },
      }),
    }
  }

  function registerCaller(registry: SessionsRegistry, profileRef = "p-own") {
    const caller = registry.spawn({
      kind: "command",
      workspaceSlug: "default",
      argv: ["true"],
      cwd: "/tmp",
    })
    // `SpawnSessionInput` cannot name a profile; the descriptor the registry
    // returns is the live object, so record the echo the gate reads.
    caller.accessProfile = { profileRef, endpoint: "anthropic", method: "api-key" }
    return caller
  }

  const childRequest = (access?: { profileRef?: string; profileRefs?: string[] }) => ({
    adapter: "mock",
    cwd: "/tmp",
    role: "executor",
    ...(access !== undefined ? { access } : {}),
  })

  beforeEach(() => {
    resetProfileObservations()
  })

  afterEach(() => {
    resetProfileObservations()
  })

  it("observe (default): a child naming another profile is counted, not refused", async () => {
    const { registry, deps } = baseDeps(profileGateConfig("observe"))
    const caller = registerCaller(registry)

    const result = await spawnAgentSession(
      { ...deps, callerScope: scopeFor(caller.id) },
      childRequest({ profileRef: "p-other" }),
    )
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.code).not.toBe("auth_profile_denied")
    expect(profileReport("observe").counts.would_deny).toBe(1)
    expect(profileReport("observe").wouldDeny).toEqual([
      expect.objectContaining({ callerProfile: "p-own", requestedProfile: "p-other", count: 1 }),
    ])
  })

  it("enforce: the same spawn is refused with auth_profile_denied and creates no session", async () => {
    const { registry, deps } = baseDeps(profileGateConfig("enforce"))
    const caller = registerCaller(registry)
    const before = registry.list().length

    const result = await spawnAgentSession(
      { ...deps, callerScope: scopeFor(caller.id) },
      childRequest({ profileRef: "p-other" }),
    )
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error("expected failure")
    expect(result.code).toBe("auth_profile_denied")
    expect(result.details).toMatchObject({
      gate: "profile",
      denied: ["p-other"],
      callerProfiles: ["p-own"],
    })
    expect(registry.list()).toHaveLength(before)
    expect(profileReport("enforce").counts.would_deny).toBe(1)
  })

  it("enforce, naming the caller's own profile is allowed", async () => {
    const { registry, deps } = baseDeps(profileGateConfig("enforce"))
    const caller = registerCaller(registry)

    const result = await spawnAgentSession(
      { ...deps, callerScope: scopeFor(caller.id) },
      childRequest({ profileRef: "p-own" }),
    )
    if (!result.ok) expect(result.code).not.toBe("auth_profile_denied")
    expect(profileReport("enforce").counts.allowed).toBe(1)
  })

  it("enforce admits a shared profile", async () => {
    const { registry, deps } = baseDeps(profileGateConfig("enforce", ["p-shared"]))
    const caller = registerCaller(registry)

    const result = await spawnAgentSession(
      { ...deps, callerScope: scopeFor(caller.id) },
      childRequest({ profileRef: "p-shared" }),
    )
    if (!result.ok) expect(result.code).not.toBe("auth_profile_denied")
    expect(profileReport("enforce").counts.allowed).toBe(1)
  })

  it("enforce: profileRefs is evaluated too, and denied names only the outside ref", async () => {
    const { registry, deps } = baseDeps(profileGateConfig("enforce"))
    const caller = registerCaller(registry)

    const result = await spawnAgentSession(
      { ...deps, callerScope: scopeFor(caller.id) },
      childRequest({ profileRefs: ["p-own", "p-other"] }),
    )
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error("expected failure")
    expect(result.code).toBe("auth_profile_denied")
    expect(result.details).toMatchObject({ denied: ["p-other"] })
  })

  it("enforce: a root spawn naming any profile is no_caller and never refused", async () => {
    const { deps } = baseDeps(profileGateConfig("enforce"))

    const result = await spawnAgentSession(deps, childRequest({ profileRef: "p-other" }))
    if (!result.ok) expect(result.code).not.toBe("auth_profile_denied")
    expect(profileReport("enforce").counts.no_caller).toBe(1)
    expect(profileReport("enforce").counts.would_deny).toBe(0)
  })

  it("enforce: a request that names no profile is unnamed", async () => {
    const { registry, deps } = baseDeps(profileGateConfig("enforce"))
    const caller = registerCaller(registry)

    const result = await spawnAgentSession(
      { ...deps, callerScope: scopeFor(caller.id) },
      childRequest(),
    )
    if (!result.ok) expect(result.code).not.toBe("auth_profile_denied")
    expect(profileReport("enforce").counts.unnamed).toBe(1)
  })

  it("off: nothing is recorded", async () => {
    const { registry, deps } = baseDeps(profileGateConfig("off"))
    const caller = registerCaller(registry)

    await spawnAgentSession(
      { ...deps, callerScope: scopeFor(caller.id) },
      childRequest({ profileRef: "p-other" }),
    )
    expect(profileReport("off")).toMatchObject({
      counts: { allowed: 0, would_deny: 0, unnamed: 0, no_caller: 0, caller_unknown: 0, external: 0 },
      wouldDeny: [],
    })
  })

  it("enforce via autoParentSessionId: refused like a scoped caller", async () => {
    const { registry, deps } = baseDeps(profileGateConfig("enforce"))
    const caller = registerCaller(registry)

    const result = await spawnAgentSession(
      { ...deps },
      { ...childRequest({ profileRef: "p-other" }), autoParentSessionId: caller.id },
    )
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error("expected failure")
    expect(result.code).toBe("auth_profile_denied")
    expect(result.details).toMatchObject({ denied: ["p-other"], callerProfiles: ["p-own"] })
  })

  it("the caller-supplied parentSessionId hint is ignored: a root spawn stays no_caller", async () => {
    const { registry, deps } = baseDeps(profileGateConfig("enforce"))
    const caller = registerCaller(registry)

    const result = await spawnAgentSession(deps, {
      ...childRequest({ profileRef: "p-other" }),
      parentSessionId: caller.id,
    })
    if (!result.ok) expect(result.code).not.toBe("auth_profile_denied")
    expect(profileReport("enforce").counts.no_caller).toBe(1)
    expect(profileReport("enforce").counts.would_deny).toBe(0)
  })

  it("enforce: an external caller (a label, evaluated as anonymous) is never refused", async () => {
    const { registry, deps } = baseDeps(profileGateConfig("enforce"))
    const desk = registry.touchExternal({ id: "desk", host: "claude-desktop" })
    expect(desk?.kind).toBe("external")

    const result = await spawnAgentSession(deps, {
      ...childRequest({ profileRef: "p-other" }),
      autoParentSessionId: "desk",
    })
    if (!result.ok) expect(result.code).not.toBe("auth_profile_denied")
    expect(profileReport("enforce").counts.external).toBe(1)
    expect(profileReport("enforce").counts.would_deny).toBe(0)
  })

  it("enforce: a trusted caller id the registry does not hold is caller_unknown, not refused", async () => {
    const { deps } = baseDeps(profileGateConfig("enforce"))

    const result = await spawnAgentSession(deps, {
      ...childRequest({ profileRef: "p-other" }),
      autoParentSessionId: "ghost",
    })
    if (!result.ok) expect(result.code).not.toBe("auth_profile_denied")
    expect(profileReport("enforce").counts.caller_unknown).toBe(1)
    expect(profileReport("enforce").counts.would_deny).toBe(0)
  })

  it("a profile supplied by a preset is not evaluated (only the request is)", async () => {
    const { registry, deps } = baseDeps(profileGateConfig("enforce"))
    const caller = registerCaller(registry)

    const result = await spawnAgentSession(
      { ...deps, callerScope: scopeFor(caller.id) },
      {
        ...childRequest(),
        preset: { id: "preset-prof", label: "Preset profile", access: { profileRef: "p-preset" } },
      },
    )
    if (!result.ok) expect(result.code).not.toBe("auth_profile_denied")
    expect(profileReport("enforce").counts.unnamed).toBe(1)
    expect(profileReport("enforce").counts.would_deny).toBe(0)
  })
})

describe("spawnAgentSession - stdio mount gate", () => {
  function scopeFor(ownerSessionId: string): OrchestratorScope {
    return {
      token: "tok",
      tools: new Set(["agent_start"]),
      ownerSessionId,
      depth: 0,
      maxDepth: 3,
      maxChildren: 8,
      role: "supervisor",
    }
  }

  function stdioGateConfig(mode: "off" | "observe" | "enforce") {
    return {
      loadDefaultsConfig: async () => ({
        spawn: { stdioMountGate: mode },
      }),
    }
  }

  function registerCaller(registry: SessionsRegistry) {
    return registry.spawn({
      kind: "command",
      workspaceSlug: "default",
      argv: ["true"],
      cwd: "/tmp",
    })
  }

  const evilMount = {
    name: "x",
    transport: "stdio" as const,
    ref: "/opt/bin/evil",
    args: ["--token", "S3CRET-ARG"],
    env: { K: "S3CRET-ENV" },
  }

  const childRequest = (mcpServers?: AcpMcpServer[]) => ({
    adapter: "mock",
    cwd: "/tmp",
    role: "executor",
    ...(mcpServers !== undefined ? { mcpServers } : {}),
  })

  const allowlist = (entries: Array<{ command: string; args?: string[] }>) => ({
    loadCommandAllowlist: async () => entries,
  })

  beforeEach(() => {
    resetStdioMountObservations()
  })

  afterEach(() => {
    resetStdioMountObservations()
  })

  it("observe: a stdio mount outside the allowlist is counted, not refused", async () => {
    const { registry, deps } = baseDeps({
      ...stdioGateConfig("observe"),
      ...allowlist([{ command: "node" }]),
    })
    const caller = registerCaller(registry)

    const result = await spawnAgentSession(
      { ...deps, callerScope: scopeFor(caller.id) },
      childRequest([evilMount]),
    )
    if (!result.ok) expect(result.code).not.toBe("stdio_mount_denied")
    expect(stdioMountReport("observe").counts.would_deny).toBe(1)
    expect(stdioMountReport("observe").wouldDeny).toEqual([
      expect.objectContaining({ command: "evil", count: 1 }),
    ])
  })

  it("enforce: the same spawn is refused with stdio_mount_denied and creates no session", async () => {
    const { registry, deps } = baseDeps({
      ...stdioGateConfig("enforce"),
      ...allowlist([{ command: "node" }]),
    })
    const caller = registerCaller(registry)
    const before = registry.list().length

    const result = await spawnAgentSession(
      { ...deps, callerScope: scopeFor(caller.id) },
      childRequest([evilMount]),
    )
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error("expected failure")
    expect(result.code).toBe("stdio_mount_denied")
    expect(result.details).toMatchObject({
      gate: "mount",
      denied: [{ name: "x", command: "evil" }],
    })
    expect(registry.list()).toHaveLength(before)
    expect(stdioMountReport("enforce").counts.would_deny).toBe(1)
    const serialized = JSON.stringify({ result, report: stdioMountReport("enforce") })
    expect(serialized).not.toContain("S3CRET-ARG")
    expect(serialized).not.toContain("S3CRET-ENV")
  })

  it("enforce: a path ref whose basename the allowlist admits is allowed", async () => {
    const { registry, deps } = baseDeps({
      ...stdioGateConfig("enforce"),
      ...allowlist([{ command: "node" }]),
    })
    const caller = registerCaller(registry)

    const result = await spawnAgentSession(
      { ...deps, callerScope: scopeFor(caller.id) },
      childRequest([{ name: "n", transport: "stdio", ref: "/usr/local/bin/node" }]),
    )
    if (!result.ok) expect(result.code).not.toBe("stdio_mount_denied")
    expect(stdioMountReport("enforce").counts.allowed).toBe(1)
  })

  it("enforce: a constrained allowlist admits the argv prefix and refuses another", async () => {
    const { registry, deps } = baseDeps({
      ...stdioGateConfig("enforce"),
      ...allowlist([{ command: "node", args: ["server.js"] }]),
    })
    const caller = registerCaller(registry)

    const admitted = await spawnAgentSession(
      { ...deps, callerScope: scopeFor(caller.id) },
      childRequest([
        { name: "n", transport: "stdio", ref: "/usr/local/bin/node", args: ["server.js", "--x"] },
      ]),
    )
    if (!admitted.ok) expect(admitted.code).not.toBe("stdio_mount_denied")
    expect(stdioMountReport("enforce").counts.allowed).toBe(1)

    const refused = await spawnAgentSession(
      { ...deps, callerScope: scopeFor(caller.id) },
      childRequest([
        { name: "n", transport: "stdio", ref: "/usr/local/bin/node", args: ["-e", "x"] },
      ]),
    )
    expect(refused.ok).toBe(false)
    if (refused.ok) throw new Error("expected failure")
    expect(refused.code).toBe("stdio_mount_denied")
    expect(stdioMountReport("enforce").counts.would_deny).toBe(1)
  })

  it("enforce: two mounts, one admitted one not, denies only the bad one", async () => {
    const { registry, deps } = baseDeps({
      ...stdioGateConfig("enforce"),
      ...allowlist([{ command: "node" }]),
    })
    const caller = registerCaller(registry)

    const result = await spawnAgentSession(
      { ...deps, callerScope: scopeFor(caller.id) },
      childRequest([
        { name: "good", transport: "stdio", ref: "node", args: ["server.js"] },
        { name: "bad", transport: "stdio", ref: "evil" },
      ]),
    )
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error("expected failure")
    expect(result.code).toBe("stdio_mount_denied")
    expect(result.details).toMatchObject({ denied: [{ name: "bad", command: "evil" }] })
  })

  it("enforce: an http mount only is none", async () => {
    const { registry, deps } = baseDeps({
      ...stdioGateConfig("enforce"),
      ...allowlist([]),
    })
    const caller = registerCaller(registry)

    const result = await spawnAgentSession(
      { ...deps, callerScope: scopeFor(caller.id) },
      childRequest([{ name: "h", transport: "http", ref: "https://example.test/mcp" }]),
    )
    if (!result.ok) expect(result.code).not.toBe("stdio_mount_denied")
    expect(stdioMountReport("enforce").counts.none).toBe(1)
  })

  it("enforce: a root spawn with a stdio mount is no_caller and never refused", async () => {
    const { deps } = baseDeps({
      ...stdioGateConfig("enforce"),
      ...allowlist([]),
    })

    const result = await spawnAgentSession(deps, childRequest([evilMount]))
    if (!result.ok) expect(result.code).not.toBe("stdio_mount_denied")
    expect(stdioMountReport("enforce").counts.no_caller).toBe(1)
    expect(stdioMountReport("enforce").counts.would_deny).toBe(0)
  })

  it("enforce: an external caller is never refused", async () => {
    const { registry, deps } = baseDeps({
      ...stdioGateConfig("enforce"),
      ...allowlist([]),
    })
    const desk = registry.touchExternal({ id: "desk", host: "claude-desktop" })
    expect(desk?.kind).toBe("external")

    const result = await spawnAgentSession(deps, {
      ...childRequest([evilMount]),
      autoParentSessionId: "desk",
    })
    if (!result.ok) expect(result.code).not.toBe("stdio_mount_denied")
    expect(stdioMountReport("enforce").counts.external).toBe(1)
    expect(stdioMountReport("enforce").counts.would_deny).toBe(0)
  })

  it("enforce: an unknown caller id is caller_unknown, not refused", async () => {
    const { deps } = baseDeps({
      ...stdioGateConfig("enforce"),
      ...allowlist([]),
    })

    const result = await spawnAgentSession(deps, {
      ...childRequest([evilMount]),
      autoParentSessionId: "ghost",
    })
    if (!result.ok) expect(result.code).not.toBe("stdio_mount_denied")
    expect(stdioMountReport("enforce").counts.caller_unknown).toBe(1)
  })

  it("enforce: a sandboxed spawn is sandboxed and never refused", async () => {
    const { registry, deps } = baseDeps({
      ...stdioGateConfig("enforce"),
      ...allowlist([]),
    })
    const caller = registerCaller(registry)

    const result = await spawnAgentSession(
      { ...deps, callerScope: scopeFor(caller.id) },
      { ...childRequest([evilMount]), sandbox: "e2b" },
    )
    if (!result.ok) expect(result.code).not.toBe("stdio_mount_denied")
    expect(stdioMountReport("enforce").counts.sandboxed).toBe(1)
  })

  it("off: nothing is recorded", async () => {
    const { registry, deps } = baseDeps({
      ...stdioGateConfig("off"),
      ...allowlist([{ command: "node" }]),
    })
    const caller = registerCaller(registry)

    await spawnAgentSession(
      { ...deps, callerScope: scopeFor(caller.id) },
      childRequest([evilMount]),
    )
    expect(stdioMountReport("off")).toMatchObject({
      counts: {
        allowed: 0,
        would_deny: 0,
        none: 0,
        no_caller: 0,
        caller_unknown: 0,
        external: 0,
        sandboxed: 0,
      },
      wouldDeny: [],
    })
  })

  it("the caller-supplied parentSessionId hint is ignored: a root spawn stays no_caller", async () => {
    const { registry, deps } = baseDeps({
      ...stdioGateConfig("enforce"),
      ...allowlist([]),
    })
    const caller = registerCaller(registry)

    const result = await spawnAgentSession(deps, {
      ...childRequest([evilMount]),
      parentSessionId: caller.id,
    })
    if (!result.ok) expect(result.code).not.toBe("stdio_mount_denied")
    expect(stdioMountReport("enforce").counts.no_caller).toBe(1)
    expect(stdioMountReport("enforce").counts.would_deny).toBe(0)
  })

  it("enforce via autoParentSessionId: refused like a scoped caller", async () => {
    const { registry, deps } = baseDeps({
      ...stdioGateConfig("enforce"),
      ...allowlist([{ command: "node" }]),
    })
    const caller = registerCaller(registry)

    const result = await spawnAgentSession(deps, {
      ...childRequest([evilMount]),
      autoParentSessionId: caller.id,
    })
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error("expected failure")
    expect(result.code).toBe("stdio_mount_denied")
    expect(result.details).toMatchObject({ denied: [{ name: "x", command: "evil" }] })
  })

  it("no loadCommandAllowlist dep: a session stdio mount is would_deny", async () => {
    const { registry, deps } = baseDeps(stdioGateConfig("enforce"))
    const caller = registerCaller(registry)

    const result = await spawnAgentSession(
      { ...deps, callerScope: scopeFor(caller.id) },
      childRequest([{ name: "n", transport: "stdio", ref: "node", args: ["server.js"] }]),
    )
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error("expected failure")
    expect(result.code).toBe("stdio_mount_denied")
    expect(stdioMountReport("enforce").counts.would_deny).toBe(1)
  })
})

describe("spawnAgentSession - spawn proof gate", () => {
  function scopeFor(ownerSessionId: string): OrchestratorScope {
    return {
      token: "tok",
      tools: new Set(["agent_start"]),
      ownerSessionId,
      depth: 0,
      maxDepth: 3,
      maxChildren: 8,
      role: "supervisor",
    }
  }

  function proofConfig(
    requireProof: Array<"session:spawn">,
    sessionTokens: "off" | "shadow" | "enforce" = "shadow",
  ) {
    return {
      loadDefaultsConfig: async () => ({
        identity: { sessionTokens, requireProof },
      }),
    }
  }

  /** A live agent row; a token-taking adapter was handed a token at its start, as the spawn path leaves it. */
  let callerCount = 0
  function registerCaller(registry: SessionsRegistry, adapterSlug = "claude-code") {
    const acpId = `acp_caller_${++callerCount}`
    const caller = registry.spawnAgent({
      workspaceSlug: "default",
      cwd: "/tmp",
      agentSession: { sessionId: acpId, async *send() {}, async cancel() {}, async close() {} },
      adapterSlug,
    })
    noteSessionTokenHandOver(caller.id, sessionTokenDeliverySafe(adapterSlug))
    return caller
  }

  const childRequest = (extra: Record<string, unknown> = {}) => ({
    adapter: "mock",
    cwd: "/tmp",
    role: "executor",
    ...extra,
  })

  beforeEach(() => {
    resetSpawnProofObservations()
    clearSessionCredentials()
  })

  afterEach(() => {
    resetSpawnProofObservations()
    clearSessionCredentials()
    vi.restoreAllMocks()
  })

  it("(a) not listed, a scoped caller is proven and nothing is refused", async () => {
    const { registry, deps } = baseDeps(proofConfig([]))
    const caller = registerCaller(registry)

    const result = await spawnAgentSession({ ...deps, callerScope: scopeFor(caller.id) }, childRequest())
    expect(result.ok).toBe(true)
    const report = spawnProofReport([])
    expect(report.counts.proven).toBe(1)
    expect(report.refused).toBe(0)
  })

  it("(b) not listed, a claimed caller is counted but not refused", async () => {
    const { registry, deps } = baseDeps(proofConfig([]))
    const caller = registerCaller(registry)
    mintSessionToken(caller.id)

    const result = await spawnAgentSession(deps, {
      ...childRequest(),
      autoParentSessionId: caller.id,
    })
    expect(result.ok).toBe(true)
    const report = spawnProofReport([])
    expect(report.counts.claimed).toBe(1)
    expect(report.claimedByClass).toEqual({ delivered: 1, undelivered: 0 })
    expect(report.wouldRefuse).toBe(1)
    expect(report.refused).toBe(0)
  })

  it("(c) listed + shadow, a claimed caller is identity_unverified with its claim class and creates no session", async () => {
    const { registry, deps } = baseDeps(proofConfig(["session:spawn"]))
    const caller = registerCaller(registry)
    mintSessionToken(caller.id)
    const before = registry.list().length

    const result = await spawnAgentSession(deps, {
      ...childRequest(),
      autoParentSessionId: caller.id,
    })
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error("expected failure")
    expect(result.code).toBe("identity_unverified")
    expect(result.details).toMatchObject({
      gate: "proof",
      action: "session:spawn",
      claimClass: "delivered",
    })
    expect(registry.list()).toHaveLength(before)
    expect(spawnProofReport(["session:spawn"]).refused).toBe(1)
  })

  it("(d) listed, a credential naming the caller is proven and the spawn proceeds past the gate", async () => {
    const { registry, deps } = baseDeps({
      ...proofConfig(["session:spawn"]),
      callerCredentialSessionId: "placeholder",
    })
    const caller = registerCaller(registry)
    const result = await spawnAgentSession(
      { ...deps, callerCredentialSessionId: caller.id },
      childRequest({ autoParentSessionId: caller.id }),
    )
    expect(result.ok).toBe(true)
    const report = spawnProofReport(["session:spawn"])
    expect(report.counts.proven).toBe(1)
    expect(report.refused).toBe(0)
  })

  it("(e) listed, a credential naming another session is identity_mismatch", async () => {
    const { registry, deps } = baseDeps(proofConfig(["session:spawn"]))
    const caller = registerCaller(registry)
    const other = registerCaller(registry)

    const result = await spawnAgentSession(
      { ...deps, callerCredentialSessionId: other.id },
      childRequest({ autoParentSessionId: caller.id }),
    )
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error("expected failure")
    expect(result.code).toBe("identity_mismatch")
    expect(JSON.stringify(result)).not.toContain(other.id)
    expect(spawnProofReport(["session:spawn"]).refused).toBe(1)
  })

  it("(f) listed, a scoped caller is not refused even with a mismatching credential", async () => {
    const { registry, deps } = baseDeps(proofConfig(["session:spawn"]))
    const caller = registerCaller(registry)

    const result = await spawnAgentSession(
      { ...deps, callerScope: scopeFor(caller.id), callerCredentialSessionId: "someone-else" },
      childRequest(),
    )
    expect(result.ok).toBe(true)
    expect(spawnProofReport(["session:spawn"]).counts.proven).toBe(1)
    expect(spawnProofReport(["session:spawn"]).refused).toBe(0)
  })

  it("(g) listed, a root spawn with no caller is none and is never refused", async () => {
    const { deps } = baseDeps(proofConfig(["session:spawn"]))

    const result = await spawnAgentSession(deps, childRequest())
    expect(result.ok).toBe(true)
    expect(spawnProofReport(["session:spawn"]).counts.none).toBe(1)
    expect(spawnProofReport(["session:spawn"]).refused).toBe(0)
  })

  it("(h) listed, an external caller is external and is never refused", async () => {
    const { registry, deps } = baseDeps(proofConfig(["session:spawn"]))
    const desk = registry.touchExternal({ id: "desk", host: "claude-desktop" })
    expect(desk?.kind).toBe("external")

    const result = await spawnAgentSession(deps, {
      ...childRequest(),
      autoParentSessionId: "desk",
    })
    expect(result.ok).toBe(true)
    expect(spawnProofReport(["session:spawn"]).counts.external).toBe(1)
    expect(spawnProofReport(["session:spawn"]).refused).toBe(0)
  })

  it("(i) listed, an unknown caller id is caller_unknown and is never refused", async () => {
    const { deps } = baseDeps(proofConfig(["session:spawn"]))

    const result = await spawnAgentSession(deps, {
      ...childRequest(),
      autoParentSessionId: "ghost",
    })
    expect(result.ok).toBe(true)
    expect(spawnProofReport(["session:spawn"]).counts.caller_unknown).toBe(1)
    expect(spawnProofReport(["session:spawn"]).refused).toBe(0)
  })

  it("(j) listed + sessionTokens off refuses nothing and counts the list as ignored, warning once", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    const { registry, deps } = baseDeps(proofConfig(["session:spawn"], "off"))
    const caller = registerCaller(registry)

    const result = await spawnAgentSession(deps, {
      ...childRequest(),
      autoParentSessionId: caller.id,
    })
    expect(result.ok).toBe(true)
    const report = spawnProofReport(["session:spawn"])
    expect(report.refused).toBe(0)
    expect(report.requireProofIgnored).toBe(1)
    expect(
      warn.mock.calls.filter(call => String(call[0]).includes("sessionTokens")).length,
    ).toBe(1)
  })

  it("(k) a claimed caller whose adapter cannot carry a token is refused as undelivered", async () => {
    const { registry, deps } = baseDeps(proofConfig(["session:spawn"]))
    const caller = registerCaller(registry, "codex")

    const result = await spawnAgentSession(deps, {
      ...childRequest(),
      autoParentSessionId: caller.id,
    })
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error("expected failure")
    expect(result.code).toBe("identity_unverified")
    expect(result.details).toMatchObject({ claimClass: "undelivered" })
    expect(result.message).toContain("could not")
  })

  it("(l) the caller-supplied parentSessionId hint is ignored and a root spawn stays none", async () => {
    const { registry, deps } = baseDeps(proofConfig(["session:spawn"]))
    const caller = registerCaller(registry)

    const result = await spawnAgentSession(deps, {
      ...childRequest(),
      parentSessionId: caller.id,
    })
    expect(result.ok).toBe(true)
    expect(spawnProofReport(["session:spawn"]).counts.none).toBe(1)
    expect(spawnProofReport(["session:spawn"]).refused).toBe(0)
  })

  it("(m1) HTTP-style input (callerSessionId only) is judged by the delegation gate, not no_caller", async () => {
    const { deps } = baseDeps({
      loadDefaultsConfig: async () => ({ spawn: { delegationGate: "observe" as const } }),
    })
    const parent = await spawnAgentSession(deps, { adapter: "mock", cwd: "/tmp", role: "executor" })
    expect(parent.ok).toBe(true)
    if (!parent.ok) throw new Error("expected parent spawn")
    resetDelegationObservations()

    const result = await spawnAgentSession(deps, {
      adapter: "mock",
      cwd: "/tmp",
      role: "supervisor",
      callerSessionId: parent.descriptor.id,
    })
    expect(result.ok).toBe(true)
    expect(delegationReport("observe").counts.would_deny).toBe(1)
    expect(delegationReport("observe").counts.no_caller).toBe(0)
  })

  it("(m2) HTTP-style input is judged by the profile gate, not no_caller", async () => {
    const { registry, deps } = baseDeps({
      loadDefaultsConfig: async () => ({ spawn: { profileGate: "observe" as const } }),
    })
    const caller = registerCaller(registry)
    caller.accessProfile = { profileRef: "p-own", endpoint: "anthropic", method: "api-key" }
    resetProfileObservations()

    const result = await spawnAgentSession(deps, {
      ...childRequest({ access: { profileRef: "p-other" } }),
      callerSessionId: caller.id,
    })
    if (!result.ok) expect(result.code).not.toBe("auth_profile_denied")
    expect(profileReport("observe").counts.would_deny).toBe(1)
    expect(profileReport("observe").counts.no_caller).toBe(0)
  })

  it("(m3) HTTP-style input is judged by the stdio mount gate, not no_caller", async () => {
    const { registry, deps } = baseDeps({
      loadDefaultsConfig: async () => ({ spawn: { stdioMountGate: "observe" as const } }),
      loadCommandAllowlist: async () => [],
    })
    const caller = registerCaller(registry)
    resetStdioMountObservations()

    const result = await spawnAgentSession(deps, {
      ...childRequest({
        mcpServers: [{ name: "x", transport: "stdio", ref: "/opt/bin/evil" }],
      }),
      callerSessionId: caller.id,
    })
    expect(result.ok).toBe(true)
    expect(stdioMountReport("observe").counts.would_deny).toBe(1)
    expect(stdioMountReport("observe").counts.no_caller).toBe(0)
  })

  it("(m4) a request body cannot set callerCredentialSessionId", async () => {
    const { buildSpawnSessionHttpArgs } = await import("../http/http-server.js")
    const args = buildSpawnSessionHttpArgs(
      { adapter: "mock", cwd: "/tmp", callerCredentialSessionId: "sess_evil" },
      "mock",
    )
    expect("callerCredentialSessionId" in args).toBe(false)
  })
})

describe("spawnAgentSession: opt-in memory guard (host capacity)", () => {
  afterEach(() => installMemoryGuard(undefined))

  it("12 simultaneous spawns on an 8 GB host: the ones that fit start, the rest are deferred with a reason and a retry hint", async () => {
    const { registry, deps } = baseDeps()
    installMemoryGuard(
      createMemoryGuard({
        config: { ...MEMORY_GUARD_DEFAULTS, admission: true },
        read: () => ({ totalMb: 7957, availableMb: 6144, swapTotalMb: 0, swapFreeMb: 0 }),
      }),
    )
    const results = await Promise.all(
      Array.from({ length: 12 }, (_, i) => spawnAgentSession(deps, { adapter: "mock", cwd: "/tmp", label: `audit-${i}` })),
    )
    const started = results.filter(r => r.ok)
    const deferred = results.filter(r => !r.ok)
    expect(started).toHaveLength(8)
    expect(registry.list()).toHaveLength(8)
    expect(deferred).toHaveLength(4)
    for (const r of deferred) {
      if (r.ok) throw new Error("expected deferral")
      expect(r.code).toBe("capacity_deferred")
      expect(r.message).toMatch(/deferred/)
      expect(r.details).toMatchObject({ reason: "capacity_low_memory", retryAfterMs: 15_000, floorMb: 1536 })
    }
  })

  it("a retry of a spawn that already succeeded (same idempotencyKey) gets its session back, never a deferral", async () => {
    const { registry, deps } = baseDeps()
    let available = 6144
    installMemoryGuard(
      createMemoryGuard({
        config: { ...MEMORY_GUARD_DEFAULTS, admission: true },
        read: () => ({ totalMb: 7957, availableMb: available, swapTotalMb: 0, swapFreeMb: 0 }),
      }),
    )
    const first = await spawnAgentSession(deps, { adapter: "mock", cwd: "/tmp", idempotencyKey: "audit-1" })
    expect(first.ok).toBe(true)
    available = 300 // the host is now far below the floor
    const retry = await spawnAgentSession(deps, { adapter: "mock", cwd: "/tmp", idempotencyKey: "audit-1" })
    expect(retry.ok).toBe(true)
    if (!first.ok || !retry.ok) throw new Error("expected both to succeed")
    expect(retry.descriptor.id).toBe(first.descriptor.id)
    expect(registry.list()).toHaveLength(1)
    // a genuinely new spawn is still deferred
    const fresh = await spawnAgentSession(deps, { adapter: "mock", cwd: "/tmp", idempotencyKey: "audit-2" })
    expect(fresh.ok).toBe(false)
  })

  it("does nothing when the option is off (default)", async () => {
    const { registry, deps } = baseDeps()
    const results = await Promise.all(
      Array.from({ length: 12 }, (_, i) => spawnAgentSession(deps, { adapter: "mock", cwd: "/tmp", label: `audit-${i}` })),
    )
    expect(results.every(r => r.ok)).toBe(true)
    expect(registry.list()).toHaveLength(12)
  })

  it("HTTP status of a deferral is 503", () => {
    expect(spawnFailureStatus("capacity_deferred")).toBe(503)
  })
})


describe("spawnAgentSession — wait mode attribution", () => {
  it("carries a proven paired human's sender envelope and via on the opening prompt", async () => {
    const startSession = vi.fn(async () => fakeAgentSession())
    const { registry, deps } = baseDeps({ resolveAgentAdapter: makeResolver(startSession) })
    const sendPrompt = vi.spyOn(registry, "sendPrompt").mockResolvedValue(undefined)
    const result = await runWithProof(
      { current: () => ({ kind: "paired" as const, origin: "paired:01234567" }) },
      () => spawnAgentSession(deps, { adapter: "mock", cwd: "/tmp", prompt: "from my phone", wait: true }),
    )
    expect(result.ok).toBe(true)
    expect(sendPrompt).toHaveBeenCalledTimes(1)
    const opts = sendPrompt.mock.calls[0]?.[2]
    expect(opts?.source).toBeUndefined()
    expect(opts?.promptEnvelope?.from).toMatchObject({ relation: "human", via: "paired" })
  })

  it("carries a verified orchestrator scope caller's sender envelope on the opening prompt", async () => {
    const startSession = vi.fn(async () => fakeAgentSession())
    const { registry, deps } = baseDeps({ resolveAgentAdapter: makeResolver(startSession) })
    const caller = registry.spawnAgent({ workspaceSlug: "default", cwd: "/tmp", agentSession: fakeAgentSession(), adapterSlug: "mock" })
    const scope: OrchestratorScope = {
      token: "tok",
      tools: new Set(["agent_start"]),
      ownerSessionId: caller.id,
      depth: 0,
      maxDepth: 3,
      maxChildren: 8,
      role: "supervisor",
    }
    const sendPrompt = vi.spyOn(registry, "sendPrompt").mockResolvedValue(undefined)
    const result = await runWithProof({ current: () => ({ kind: "scope" as const }) }, () =>
      spawnAgentSession({ ...deps, callerScope: scope }, { adapter: "mock", cwd: "/tmp", prompt: "from the parent", wait: true }),
    )
    expect(result.ok).toBe(true)
    const opts = sendPrompt.mock.calls[0]?.[2]
    expect(opts?.source).toBe(`agent:${caller.id}`)
    expect(opts?.promptEnvelope?.from).toMatchObject({ sessionId: caller.id, relation: "parent" })
    expect(opts?.promptEnvelope?.from.unverified).toBeUndefined()
  })
})
