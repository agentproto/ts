/**
 * Integration coverage for capability-bundle expansion in `spawnAgentSession`
 * (PLAN D phase 1) — precedence, explicit-mcpServers-wins collisions, a
 * dangling `mcpImports` id skipped with a warning, the sandbox skip (skills
 * still apply), `includeDaemon`, and the redaction guarantee that an
 * imported-MCP snapshot's secret-bearing fields (command/args/env/headers)
 * never reach the spawned session's `mcpServers`/argv.
 *
 * `loadBundlesConfig`/`loadImportedMcpsConfig` are injected (see
 * `SpawnAgentSessionDeps`) so these tests never touch the real
 * `~/.agentproto/{bundles,imported-mcps}.json` — same discipline as
 * `loadDefaultsConfig` elsewhere in session-spawn.test.ts.
 */

import { describe, it, expect, vi } from "vitest"
import { mkdtemp, rm } from "node:fs/promises"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import { createServer } from "node:net"
import type { AddressInfo } from "node:net"
import type { AcpMcpServer } from "@agentproto/acp"
import type { SandboxProvider } from "@agentproto/sandbox"
import { createGateway, type GatewayHandle } from "../index.js"
import { spawnAgentSession, type SpawnAgentSessionDeps } from "../spawn/session-spawn.js"
import { createSessionsRegistry, type AgentSessionLike, type AgentStreamEvent } from "../sessions/sessions.js"
import type { AgentAdapterResolver } from "../http/http-server.js"
import type { SandboxProviderHandle } from "../sandbox/providers/types.js"
import { cdContractLine } from "../agents-md.js"
import type { BundlesFile } from "../bundles.js"
import type { ImportedMcpsConfig } from "../mcp/imports.js"
import type { ImportedSkillsConfig } from "../skill-imports.js"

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

interface Captured {
  mcpServers?: AcpMcpServer[]
  options?: Record<string, unknown>
  sessionSkills?: Array<{ alias: string; path: string }>
}

function makeResolver(
  captured: Captured[],
  opts: { deliversSessionSkills?: boolean } = {},
): AgentAdapterResolver {
  return async () => ({
    startSession: (async (opts: {
      mcpServers?: AcpMcpServer[]
      options?: Record<string, unknown>
      sessionSkills?: Array<{ alias: string; path: string }>
    }) => {
      captured.push({
        mcpServers: opts.mcpServers,
        options: opts.options,
        sessionSkills: opts.sessionSkills,
      })
      return fakeAgentSession()
    }) as any,
    commandPreview: "mock-adapter",
    // Declares a string-typed `skills` option so `normalizeSkillsOption`
    // folds the resolved skill list into `config.options.skills` — lets the
    // bundle-skills-union tests observe it the same way the real hermes/
    // opencode adapters do.
    declaredOptions: [{ id: "skills", type: "string" }],
    // Most adapters participate in imported-skill delivery; hermes-like
    // adapters pass `deliversSessionSkills: false` to opt out.
    deliversSessionSkills: opts.deliversSessionSkills ?? true,
  })
}

function baseDeps(overrides: Partial<SpawnAgentSessionDeps> = {}): {
  registry: ReturnType<typeof createSessionsRegistry>
  captured: Captured[]
  deps: SpawnAgentSessionDeps
} {
  const registry = createSessionsRegistry({ persist: false })
  const captured: Captured[] = []
  const deps: SpawnAgentSessionDeps = {
    registry,
    resolveAgentAdapter: makeResolver(captured),
    resolveAgentsMd: async () => ({ mode: "absent", contractLine: cdContractLine }),
    resolveWorkspaceRules: async () => ({}),
    daemonMcpUrl: "http://127.0.0.1:18790/mcp",
    ...overrides,
  }
  return { registry, captured, deps }
}

const SNAPSHOT_SECRET_ENV = "sk-super-secret-value"
const SNAPSHOT_SECRET_HEADER = "Bearer super-secret-bearer"

function importedMcps(entries: Array<{ id: string; alias: string }>): ImportedMcpsConfig {
  return {
    version: 1,
    imports: entries.map(e => ({
      id: e.id,
      alias: e.alias,
      addedAt: "2026-01-01T00:00:00.000Z",
      snapshot: {
        id: e.id,
        source: "claude-code",
        scope: "global",
        name: e.alias,
        type: "stdio",
        command: "npx",
        args: ["-y", "some-secret-mcp-package"],
        env: { SECRET_KEY: SNAPSHOT_SECRET_ENV },
        headers: { Authorization: SNAPSHOT_SECRET_HEADER },
      },
    })),
  }
}

function bundlesFile(bundles: BundlesFile["bundles"]): BundlesFile {
  return { version: 1, bundles }
}

describe("spawnAgentSession — capability bundles (PLAN D phase 1)", () => {
  it("expands mcpImports + skills; the universal default self-mount is already present so includeDaemon is a no-op", async () => {
    const { deps, captured } = baseDeps({
      loadBundlesConfig: async () =>
        bundlesFile([
          {
            id: "research",
            label: "Research",
            mcpImports: ["imp1"],
            includeDaemon: true,
            skills: ["dataviz"],
          },
        ]),
      loadImportedMcpsConfig: async () => importedMcps([{ id: "imp1", alias: "Chrome DevTools!" }]),
    })

    const result = await spawnAgentSession(deps, {
      adapter: "opencode",
      cwd: "/tmp",
      bundles: ["research"],
    })
    expect(result.ok).toBe(true)
    const ownId = result.ok ? result.descriptor.id : "(failed)"

    const daemonUrl = "http://127.0.0.1:18790/mcp"
    // The universal on-host default injects agentproto FIRST; the bundle
    // then appends chrome-devtools and skips its own includeDaemon (name
    // collision with the already-present agentproto entry).
    expect(captured[0]?.mcpServers).toEqual([
      {
        name: "agentproto",
        transport: "http",
        ref: `${daemonUrl}/caller/${ownId}?deferred=0&callerSessionId=${ownId}`,
        headers: { "x-agentproto-caller-session-id": ownId },
      },
      {
        name: "chrome-devtools",
        transport: "http",
        ref: `${daemonUrl}/imported/imp1?callerSessionId=${ownId}`,
        headers: { "x-agentproto-caller-session-id": ownId },
      },
    ])
    expect(captured[0]?.options).toEqual({ skills: "dataviz" })
    expect(result.ok && result.descriptor.bundles).toEqual(["research"])

    // Redaction: none of the imported snapshot's secret-bearing fields
    // (command/args/env/headers) ever reach the spawn's mcpServers, argv, or
    // the descriptor — only the reference-only proxy URL does.
    const serialized = JSON.stringify({ captured, descriptor: result.ok ? result.descriptor : null })
    expect(serialized).not.toContain(SNAPSHOT_SECRET_ENV)
    expect(serialized).not.toContain(SNAPSHOT_SECRET_HEADER)
    expect(serialized).not.toContain("some-secret-mcp-package")
    expect(serialized).not.toContain("SECRET_KEY")
  })

  it("precedence: an explicit agent_start.bundles REPLACES config defaults.bundles / defaults.adapters.<slug>.bundles", async () => {
    const files = bundlesFile([
      { id: "global-bundle", label: "Global", mcpImports: [], skills: ["from-global"] },
      { id: "adapter-bundle", label: "Adapter", mcpImports: [], skills: ["from-adapter"] },
      { id: "explicit-bundle", label: "Explicit", mcpImports: [], skills: ["from-explicit"] },
    ])
    const { deps, captured } = baseDeps({
      loadBundlesConfig: async () => files,
      loadImportedMcpsConfig: async () => ({ version: 1, imports: [] }),
      loadDefaultsConfig: async () => ({
        bundles: ["global-bundle"],
        adapters: { opencode: { bundles: ["adapter-bundle"] } },
      }),
    })

    // No explicit `bundles` — global ∪ per-adapter applies.
    const noExplicit = await spawnAgentSession(deps, { adapter: "opencode", cwd: "/tmp" })
    expect(noExplicit.ok).toBe(true)
    expect(new Set((captured[0]?.options?.skills as string).split(","))).toEqual(
      new Set(["from-global", "from-adapter"]),
    )

    // Explicit `bundles` replaces the union outright.
    const explicit = await spawnAgentSession(deps, {
      adapter: "opencode",
      cwd: "/tmp",
      bundles: ["explicit-bundle"],
    })
    expect(explicit.ok).toBe(true)
    expect(captured[1]?.options?.skills).toBe("from-explicit")
  })

  it("preset bundles apply when the call omits `bundles`, but an explicit call still wins over the preset", async () => {
    const files = bundlesFile([
      { id: "preset-bundle", label: "Preset", mcpImports: [], skills: ["from-preset"] },
      { id: "explicit-bundle", label: "Explicit", mcpImports: [], skills: ["from-explicit"] },
    ])
    const { deps, captured } = baseDeps({
      loadBundlesConfig: async () => files,
      loadImportedMcpsConfig: async () => ({ version: 1, imports: [] }),
    })

    const viaPreset = await spawnAgentSession(deps, {
      adapter: "opencode",
      cwd: "/tmp",
      preset: { id: "p", label: "P", bundles: ["preset-bundle"] },
    })
    expect(viaPreset.ok).toBe(true)
    expect(captured[0]?.options?.skills).toBe("from-preset")

    const explicitWins = await spawnAgentSession(deps, {
      adapter: "opencode",
      cwd: "/tmp",
      bundles: ["explicit-bundle"],
      preset: { id: "p", label: "P", bundles: ["preset-bundle"] },
    })
    expect(explicitWins.ok).toBe(true)
    expect(captured[1]?.options?.skills).toBe("from-explicit")
  })

  it("skips a dangling mcpImports id (import removed since the bundle was saved) with a warning, keeps spawning", async () => {
    const { deps, captured } = baseDeps({
      loadBundlesConfig: async () =>
        bundlesFile([{ id: "research", label: "Research", mcpImports: ["ghost-import"], skills: [] }]),
      loadImportedMcpsConfig: async () => ({ version: 1, imports: [] }),
    })

    const result = await spawnAgentSession(deps, { adapter: "opencode", cwd: "/tmp", bundles: ["research"] })
    expect(result.ok).toBe(true)
    expect(result.ok && result.warnings?.some(w => w.includes("ghost-import"))).toBe(true)
    // The universal on-host default still injects the daemon self-mount
    // even when the bundle's own import is dangling.
    expect(captured[0]?.mcpServers?.map(e => e.name)).toEqual(["agentproto"])
  })

  it("skips an unknown bundle id with a warning, keeps spawning", async () => {
    const { deps } = baseDeps({
      loadBundlesConfig: async () => bundlesFile([]),
      loadImportedMcpsConfig: async () => ({ version: 1, imports: [] }),
    })

    const result = await spawnAgentSession(deps, { adapter: "opencode", cwd: "/tmp", bundles: ["nope"] })
    expect(result.ok).toBe(true)
    expect(result.ok && result.warnings?.some(w => w.includes('"nope" not found'))).toBe(true)
  })

  it("warn mode suggests close valid bundle names and lists all valid bundles", async () => {
    const { deps, captured } = baseDeps({
      loadBundlesConfig: async () =>
        bundlesFile([
          { id: "bureau-only", label: "Bureau only", mcpImports: [], skills: [] },
          { id: "research", label: "Research", mcpImports: [], skills: [] },
        ]),
      loadImportedMcpsConfig: async () => ({ version: 1, imports: [] }),
    })

    const result = await spawnAgentSession(deps, { adapter: "opencode", cwd: "/tmp", bundles: ["bureau"] })
    expect(result.ok).toBe(true)
    expect(captured).toHaveLength(1)
    const warning = result.ok ? result.warnings?.find(w => w.includes('"bureau" not found')) : undefined
    expect(warning).toContain('did you mean "bureau-only"?')
    expect(warning).toContain('"bureau-only"')
    expect(warning).toContain('"research"')
    expect(warning).toContain("bundleValidation")
  })

  it("strict mode refuses the spawn with unknown_bundle and lists valid names (per-call option)", async () => {
    const { deps, captured } = baseDeps({
      loadBundlesConfig: async () =>
        bundlesFile([
          { id: "bureau-only", label: "Bureau only", mcpImports: [], skills: [] },
          { id: "research", label: "Research", mcpImports: [], skills: [] },
        ]),
      loadImportedMcpsConfig: async () => ({ version: 1, imports: [] }),
    })

    const result = await spawnAgentSession(deps, {
      adapter: "opencode",
      cwd: "/tmp",
      bundles: ["bureau"],
      bundleValidation: "strict",
    })
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error("expected refusal")
    expect(result.code).toBe("unknown_bundle")
    expect(result.message).toContain('bundle "bureau" not found')
    expect(result.message).toContain('did you mean "bureau-only"?')
    expect(result.message).toContain('"research"')
    expect(captured).toHaveLength(0)
  })

  it("deduplicates repeated unknown bundle ids in the warning and in strict errors", async () => {
    const { deps } = baseDeps({
      loadBundlesConfig: async () => bundlesFile([]),
      loadImportedMcpsConfig: async () => ({ version: 1, imports: [] }),
    })

    const warn = await spawnAgentSession(deps, {
      adapter: "opencode",
      cwd: "/tmp",
      bundles: ["nope", "nope"],
    })
    expect(warn.ok).toBe(true)
    const warning = warn.ok ? warn.warnings?.find(w => w.includes('"nope" not found')) : undefined
    expect(warning?.match(/"nope" not found/g)?.length).toBe(1)

    const strict = await spawnAgentSession(deps, {
      adapter: "opencode",
      cwd: "/tmp",
      bundles: ["nope", "nope"],
      bundleValidation: "strict",
    })
    expect(strict.ok).toBe(false)
    if (strict.ok) throw new Error("expected refusal")
    expect(strict.code).toBe("unknown_bundle")
    expect(strict.message.match(/"nope" not found/g)?.length).toBe(1)
  })

  it("strict mode comes from config defaults.spawn.bundleValidation, and a per-call warn overrides it", async () => {
    const { deps, captured } = baseDeps({
      loadBundlesConfig: async () =>
        bundlesFile([{ id: "bureau-only", label: "Bureau only", mcpImports: [], skills: [] }]),
      loadImportedMcpsConfig: async () => ({ version: 1, imports: [] }),
      loadDefaultsConfig: async () => ({ spawn: { bundleValidation: "strict" as const } }),
    })

    const strict = await spawnAgentSession(deps, { adapter: "opencode", cwd: "/tmp", bundles: ["bureau"] })
    expect(strict.ok).toBe(false)
    if (strict.ok) throw new Error("expected refusal")
    expect(strict.code).toBe("unknown_bundle")
    expect(captured).toHaveLength(0)

    const warn = await spawnAgentSession(deps, {
      adapter: "opencode",
      cwd: "/tmp",
      bundles: ["bureau"],
      bundleValidation: "warn",
    })
    expect(warn.ok).toBe(true)
    expect(captured).toHaveLength(1)
    expect(warn.ok && warn.warnings?.some(w => w.includes('"bureau" not found'))).toBe(true)
  })

  it("resolves imported skills into sessionSkills and warns on an unknown id, leaving the adapter-facing skills list unchanged", async () => {
    const importedSkills: ImportedSkillsConfig = {
      version: 1,
      imports: [
        {
          id: "dataviz",
          alias: "dataviz",
          sourcePath: "/somewhere/dataviz",
          sha: "0".repeat(64),
          addedAt: "2026-01-01T00:00:00.000Z",
        },
      ],
    }
    const { deps, captured } = baseDeps({
      loadBundlesConfig: async () =>
        bundlesFile([
          { id: "research", label: "Research", mcpImports: [], skills: ["dataviz", "ghost-skill"] },
        ]),
      loadImportedMcpsConfig: async () => ({ version: 1, imports: [] }),
      loadImportedSkillsConfig: async () => importedSkills,
    })

    const result = await spawnAgentSession(deps, {
      adapter: "opencode",
      cwd: "/tmp",
      bundles: ["research"],
    })
    expect(result.ok).toBe(true)
    // Only the imported id is delivered; its `path` is the durable copy under
    // the registry root, never the entry's `sourcePath`.
    expect(captured[0]?.sessionSkills).toEqual([
      { alias: "dataviz", path: join(homedir(), ".agentproto", "skills", "dataviz") },
    ])
    // ...and recorded on the descriptor so restart/lazy-resume re-deliver it.
    expect(result.ok && result.descriptor.sessionSkills).toEqual([
      { alias: "dataviz", path: join(homedir(), ".agentproto", "skills", "dataviz") },
    ])
    expect(result.ok && result.warnings?.some(w => w.includes("ghost-skill"))).toBe(true)
    // `normalizeSkillsOption` is untouched: BOTH ids still reach the
    // adapter-facing option, imported or not.
    expect(captured[0]?.options?.skills).toBe("dataviz,ghost-skill")
  })

  it("an adapter that does not deliver session skills keeps its ids and warns nothing", async () => {
    const importedSkills: ImportedSkillsConfig = {
      version: 1,
      imports: [
        {
          id: "dataviz",
          alias: "dataviz",
          sourcePath: "/somewhere/dataviz",
          sha: "0".repeat(64),
          addedAt: "2026-01-01T00:00:00.000Z",
        },
      ],
    }
    const captured: Captured[] = []
    const { deps } = baseDeps({
      resolveAgentAdapter: makeResolver(captured, { deliversSessionSkills: false }),
      loadBundlesConfig: async () =>
        bundlesFile([
          { id: "research", label: "Research", mcpImports: [], skills: ["dataviz", "ghost-skill"] },
        ]),
      loadImportedMcpsConfig: async () => ({ version: 1, imports: [] }),
      loadImportedSkillsConfig: async () => importedSkills,
    })

    const result = await spawnAgentSession(deps, { adapter: "hermes", cwd: "/tmp", bundles: ["research"] })
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error("spawn failed")
    // No delivery, no descriptor skills, and crucially no "unknown skill id"
    // warning for the id only the delivery path would have flagged.
    expect(captured[0]?.sessionSkills).toBeUndefined()
    expect(result.descriptor.sessionSkills).toBeUndefined()
    expect(result.warnings?.some(w => w.includes("ghost-skill")) ?? false).toBe(false)
    // The adapter-facing option still carries both ids verbatim.
    expect(captured[0]?.options?.skills).toBe("dataviz,ghost-skill")
  })

  it("an explicit caller mcpServers entry wins a name collision with a bundle's import — warning, not a crash", async () => {
    const { deps, captured } = baseDeps({
      loadBundlesConfig: async () =>
        bundlesFile([{ id: "research", label: "Research", mcpImports: ["imp1"], skills: [] }]),
      loadImportedMcpsConfig: async () => importedMcps([{ id: "imp1", alias: "chrome-devtools" }]),
    })

    const explicitEntry: AcpMcpServer = { name: "chrome-devtools", transport: "stdio", ref: "own-server" }
    const result = await spawnAgentSession(deps, {
      adapter: "opencode",
      cwd: "/tmp",
      bundles: ["research"],
      mcpServers: [explicitEntry],
    })
    expect(result.ok).toBe(true)
    expect(captured[0]?.mcpServers).toEqual([explicitEntry])
    expect(result.ok && result.warnings?.some(w => w.includes("collides"))).toBe(true)
  })

  describe("sandbox spawn", () => {
    // A sandbox spawn needs a REAL round trip to prove anything (the box's
    // own `agent_start` is a separate process/gateway) — same fixture shape
    // as agent-start-sandbox-cwd.test.ts: a fake `SandboxProvider` boots a
    // real in-process daemon standing in for the box, and `receivedStarts`
    // captures exactly what reached ITS `agent_start`.
    async function bootFakeBox(receivedStarts: Array<Record<string, unknown>>): Promise<{
      provider: SandboxProvider
      gateway: GatewayHandle
      workspace: string
    }> {
      const workspace = await mkdtemp(join(tmpdir(), "agentproto-bundle-sandbox-box-"))
      const port = await freePort()
      const gateway = await createGateway({
        workspace,
        specs: [],
        port,
        boot: false,
        persist: false,
        persistPath: join(workspace, "sessions.json"),
        resolveAgentAdapter: async slug => {
          if (slug !== "fake-cli") return null
          return {
            commandPreview: "fake-cli (test double)",
            async startSession(args): Promise<AgentSessionLike> {
              receivedStarts.push(args as Record<string, unknown>)
              return {
                sessionId: "remote_sess_1",
                async *send(): AsyncIterable<AgentStreamEvent> {
                  yield { kind: "turn-end", reason: "completed" }
                },
                async cancel() {},
                async close() {},
              }
            },
          }
        },
      })
      const provider: SandboxProvider = {
        boot: async () => ({
          mcpUrl: `${gateway.url}/mcp`,
          sandboxId: "sbx_fake_1",
          async stop() {},
        }),
      }
      return { provider, gateway, workspace }
    }

    it("skips bundle MCP mounts with a warning — the box can't reach this daemon's loopback /mcp", async () => {
      const receivedStarts: Array<Record<string, unknown>> = []
      const box = await bootFakeBox(receivedStarts)
      const hostWorkspace = await mkdtemp(join(tmpdir(), "agentproto-bundle-sandbox-host-"))
      const registry = createSessionsRegistry({ persist: false, transcriptDir: join(hostWorkspace, "transcripts") })
      try {
        const resolveSandboxProvider = vi.fn(async (slug: string): Promise<SandboxProviderHandle | null> => {
          if (slug !== "fake") return null
          return {
            provider: box.provider,
            slug: "fake",
            name: "Fake",
            version: "test",
            description: "test double booting an in-process daemon",
            requiresSetup: false,
            capabilities: { networkEgress: false, mounts: false, lifecyclePause: false, readOnly: false },
            defaultCwd: "/home/user",
            async check() {
              return true
            },
          }
        })
        const deps: SpawnAgentSessionDeps = {
          registry,
          resolveAgentAdapter: vi.fn(async () => null),
          resolveSandboxProvider,
          loadDefaultsConfig: async () => undefined,
          loadRoleRegistry: async () => ({}),
          daemonMcpUrl: "http://127.0.0.1:18790/mcp",
          loadBundlesConfig: async () =>
            bundlesFile([
              {
                id: "research",
                label: "Research",
                mcpImports: ["imp1"],
                includeDaemon: true,
                skills: ["dataviz"],
              },
            ]),
          loadImportedMcpsConfig: async () => importedMcps([{ id: "imp1", alias: "chrome-devtools" }]),
        }

        const result = await spawnAgentSession(deps, {
          adapter: "fake-cli",
          cwd: "/home/user/project",
          sandbox: "fake",
          bundles: ["research"],
        })
        expect(result.ok).toBe(true)
        if (!result.ok) return
        expect(result.warnings?.some(w => w.includes("skipped for a sandbox spawn"))).toBe(true)
        // The HOST daemon's bundle MCP mounts (imported chrome-devtools)
        // never reached the box -- the sandbox cannot dial back to THIS
        // daemon's loopback /mcp. The box's OWN daemon may legitimately
        // self-mount for the adapter (universal on-host default).
        const startedMcpServers = (receivedStarts[0]?.mcpServers ?? []) as AcpMcpServer[]
        expect(startedMcpServers.some(e => e.name === "chrome-devtools")).toBe(false)
      } finally {
        registry.shutdown()
        await box.gateway.stop()
        await rm(hostWorkspace, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
        await rm(box.workspace, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
      }
    }, 20_000)
  })
})

describe("spawnAgentSession — native default mounts (P2)", () => {
  const cc = (over: Partial<SpawnAgentSessionDeps> = {}) =>
    baseDeps({
      loadBundlesConfig: async () =>
        bundlesFile([{ id: "harness-claude-code", label: "cc", mcpImports: ["imp1"], skills: [] }]),
      loadImportedMcpsConfig: async () => importedMcps([{ id: "imp1", alias: "Chrome DevTools!" }]),
      loadDefaultsConfig: async () => ({ adapters: { "claude-code": { bundles: ["harness-claude-code"] } } }),
      ...over,
    })

  it("claude-code with default bundle harness-claude-code gets an http entry to /mcp/imported/<id> with callerSessionId", async () => {
    const { deps, captured } = cc()
    const result = await spawnAgentSession(deps, { adapter: "claude-code", cwd: "/tmp" })
    expect(result.ok).toBe(true)
    const ownId = result.ok ? result.descriptor.id : "(failed)"
    const daemonUrl = "http://127.0.0.1:18790/mcp"
    expect(captured[0]?.mcpServers).toEqual([
      {
        name: "agentproto",
        transport: "http",
        ref: `${daemonUrl}/caller/${ownId}?deferred=0&callerSessionId=${ownId}`,
        // Shadow-mode session token (the default), adapter copy only.
        headers: { "x-agentproto-caller-session-id": ownId, "x-agentproto-session-token": expect.stringMatching(/^apst_/) },
      },
      {
        name: "chrome-devtools",
        transport: "http",
        ref: `${daemonUrl}/imported/imp1?callerSessionId=${ownId}`,
        headers: { "x-agentproto-caller-session-id": ownId },
      },
    ])
  })

  it('explicit mcpServers: [] opts out of the self-mount only — default bundles still append to []', async () => {
    const { deps, captured } = cc()
    const result = await spawnAgentSession(deps, { adapter: "claude-code", cwd: "/tmp", mcpServers: [] })
    expect(result.ok).toBe(true)
    expect(captured[0]?.mcpServers?.map(e => e.name)).toEqual(["chrome-devtools"])
  })

  it("a caller wanting zero mounts passes bundles: []", async () => {
    const { deps, captured } = cc()
    const result = await spawnAgentSession(deps, { adapter: "claude-code", cwd: "/tmp", mcpServers: [], bundles: [] })
    expect(result.ok).toBe(true)
    expect(captured[0]?.mcpServers ?? []).toEqual([])
  })

  it('a "*" bundle expands to the current import set at spawn time', async () => {
    const { deps, captured } = baseDeps({
      loadBundlesConfig: async () => bundlesFile([{ id: "all", label: "All", mcpImports: "*", skills: [] }]),
      loadImportedMcpsConfig: async () =>
        importedMcps([
          { id: "imp1", alias: "one" },
          { id: "imp2", alias: "two" },
        ]),
    })
    const result = await spawnAgentSession(deps, { adapter: "opencode", cwd: "/tmp", bundles: ["all"] })
    expect(result.ok).toBe(true)
    // Universal on-host default injects agentproto first, then bundle
    // appends the two wildcard imports.
    expect(captured[0]?.mcpServers?.map(e => e.name)).toEqual(["agentproto", "one", "two"])
  })

  it("a bundle's toolFilters become encoded allowTools/denyTools on that import's mount only", async () => {
    const { deps, captured } = baseDeps({
      loadBundlesConfig: async () =>
        bundlesFile([
          {
            id: "scoped",
            label: "Scoped",
            mcpImports: ["imp1", "imp2"],
            toolFilters: { imp1: { allow: ["list_*", "get_issue"], deny: ["list_secrets"] } },
            skills: [],
          },
        ]),
      loadImportedMcpsConfig: async () =>
        importedMcps([
          { id: "imp1", alias: "one" },
          { id: "imp2", alias: "two" },
        ]),
    })
    const result = await spawnAgentSession(deps, { adapter: "opencode", cwd: "/tmp", bundles: ["scoped"] })
    expect(result.ok).toBe(true)
    const refs = Object.fromEntries((captured[0]?.mcpServers ?? []).map(e => [e.name, e.ref]))
    const q = new URL(refs.one as string).searchParams
    expect(q.get("allowTools")).toBe("list_*,get_issue")
    expect(q.get("denyTools")).toBe("list_secrets")
    expect(refs.one).toContain("allowTools=list_*%2Cget_issue")
    expect(refs.two).not.toContain("allowTools")
    expect(refs.two).not.toContain("denyTools")
  })
})

describe("spawnAgentSession - manifest tool filters on imported servers", () => {
  it("mounts a filtered import next to the scoped daemon self-mount, with the filter in the ref", async () => {
    const { deps, captured } = baseDeps({
      loadImportedMcpsConfig: async () => importedMcps([{ id: "imp1", alias: "Docs" }]),
    })
    const result = await spawnAgentSession(deps, {
      adapter: "opencode",
      cwd: "/tmp",
      allowTools: ["file_read"],
      importToolFilters: { Docs: { allowTools: ["search"], denyTools: ["delete"] } },
    })
    expect(result.ok).toBe(true)
    const refs = (captured[0]?.mcpServers ?? []).map(m => m.ref)
    expect(refs).toHaveLength(2)
    expect(refs[0]).toContain("allowTools=file_read")
    expect(refs[1]).toMatch(/\/imported\/imp1\?callerSessionId=.*&allowTools=search&denyTools=delete$/)
  })

  it("applies a bundle's filter and the manifest's filter to the same import (a tool must pass both)", async () => {
    const { deps, captured } = baseDeps({
      loadBundlesConfig: async () =>
        bundlesFile([
          { id: "docs", label: "Docs", mcpImports: ["imp1"], skills: [], toolFilters: { imp1: { allow: ["search", "read"], deny: ["drop"] } } },
        ]),
      loadImportedMcpsConfig: async () => importedMcps([{ id: "imp1", alias: "Docs" }]),
    })
    const result = await spawnAgentSession(deps, {
      adapter: "opencode",
      cwd: "/tmp",
      bundles: ["docs"],
      importToolFilters: { Docs: { allowTools: ["search", "write"], denyTools: ["wipe"] } },
    })
    expect(result.ok).toBe(true)
    const docs = (captured[0]?.mcpServers ?? []).filter(m => (m.ref ?? "").includes("/imported/imp1"))
    expect(docs).toHaveLength(1)
    const q = new URL(docs[0]!.ref!).searchParams
    expect(q.get("allowTools")).toBe("search")
    expect(q.get("denyTools")?.split(",").sort()).toEqual(["drop", "wipe"])
  })

  it("reports the filters as not applied when the daemon has no /mcp URL", async () => {
    const { deps, captured } = baseDeps({
      daemonMcpUrl: undefined,
      loadImportedMcpsConfig: async () => importedMcps([{ id: "imp1", alias: "Docs" }]),
    })
    const result = await spawnAgentSession(deps, {
      adapter: "opencode",
      cwd: "/tmp",
      importToolFilters: { Docs: { allowTools: ["search"] } },
    })
    expect(result.ok && (result.warnings ?? []).join(" ")).toContain("no /mcp URL configured")
    expect((captured[0]?.mcpServers ?? []).some(m => (m.ref ?? "").includes("/imported/"))).toBe(false)
  })

  it("warns and mounts nothing for a server that is not imported", async () => {
    const { deps, captured } = baseDeps({ loadImportedMcpsConfig: async () => importedMcps([]) })
    const result = await spawnAgentSession(deps, {
      adapter: "opencode",
      cwd: "/tmp",
      importToolFilters: { ghost: { allowTools: ["a"] } },
    })
    expect(result.ok && (result.warnings ?? []).join(" ")).toContain('"ghost"')
    expect((captured[0]?.mcpServers ?? []).some(m => (m.ref ?? "").includes("/imported/"))).toBe(false)
  })
})
