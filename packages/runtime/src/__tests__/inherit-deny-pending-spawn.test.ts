/**
 * The copy of the inherited tool refusals a session keeps when it is started in two steps (a pending row first, the running
 * row once the preparation ends): through an asynchronous worktree and through a sandbox boot, the two places a pending row
 * is written. The launcher disappears while the preparation runs; the child must still carry what the launcher was refused.
 * Real spawn path, made-up sessions and grants.
 */

import type { Grant } from "@agentproto/policy"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { spawnAgentSession, type SpawnAgentSessionDeps } from "../spawn/session-spawn.js"
import { createSessionsRegistry, type AgentSessionLike, type SessionsRegistry } from "../sessions/sessions.js"
import { cdContractLine } from "../agents-md.js"
import { resetInheritDenyMode } from "../tools/inherit-deny.js"
import type { SandboxProviderHandle } from "../sandbox/providers/types.js"

const deny = (tool: string): Grant => ({ principal: "*", effect: "deny", actions: [{ action: "tool:invoke", scope: `agentproto/${tool}` }] })
const OWN = deny("file_write")
const INH = deny("branch_gc")

let home: string
let oldHome: string | undefined

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "inherit-pending-"))
  mkdirSync(home, { recursive: true })
  oldHome = process.env.AGENTPROTO_HOME
  process.env.AGENTPROTO_HOME = home
  resetInheritDenyMode()
  writeFileSync(join(home, "config.json"), JSON.stringify({ tools: { inheritDeny: "on" } }))
})
afterEach(() => {
  if (oldHome === undefined) delete process.env.AGENTPROTO_HOME
  else process.env.AGENTPROTO_HOME = oldHome
  resetInheritDenyMode()
  rmSync(home, { recursive: true, force: true })
  vi.restoreAllMocks()
})

const fake = (): AgentSessionLike => ({ sessionId: "acp_test", async *send() { return }, async cancel() {}, async close() {} })

/** A launcher that was itself refused OWN and inherited INH. */
function launcherRow(registry: SessionsRegistry): string {
  return registry.spawnAgent({ workspaceSlug: "default", cwd: "/tmp", agentSession: fake(), adapterSlug: "mock", toolDenyGrants: [OWN], inheritedToolDenyGrants: [INH] }).id
}

/** What a child launched by `launcher` must hold: what the launcher was refused, kept apart as inherited. */
const COPY = [OWN, INH]

function baseDeps(registry: SessionsRegistry): SpawnAgentSessionDeps {
  return {
    registry,
    resolveAgentAdapter: async () => ({ startSession: (async () => fake()) as never, commandPreview: "mock-adapter" }),
    resolveAgentsMd: async () => ({ mode: "absent", contractLine: cdContractLine }),
    resolveWorkspaceRules: async () => ({}),
    resolveProvenanceWrapGh: async () => false,
  }
}

describe("a session started in two steps keeps the copy of the refusals it inherited", () => {
  it("through an asynchronous worktree: the launcher is gone before the pending row is written, so the pending row and the running row both hold the copy", async () => {
    const registry = createSessionsRegistry({ persist: false })
    const launcher = launcherRow(registry)
    const seen: { pendingStatus?: string; pending?: unknown; launcherGone?: boolean } = {}
    let childId = ""
    const deps: SpawnAgentSessionDeps = {
      ...baseDeps(registry),
      resolveWorktreeIsolation: async () => "on-request",
      // read after the copy is taken and before the pending row is written: the launcher is gone by then
      loadDefaultsConfig: async () => {
        registry.forget(launcher)
        return undefined
      },
      provisionWorktree: vi.fn(async () => {
        seen.launcherGone = registry.get(launcher) === undefined
        const row = registry.list().find(r => r.parentSessionId === launcher)
        childId = row?.id ?? ""
        seen.pendingStatus = row?.status
        seen.pending = row?.inheritedToolDenyGrants
        return { isolated: true as const, cwd: "/tmp", branch: "wt/pending-copy" }
      }),
    }
    const result = await spawnAgentSession(deps, { adapter: "mock", cwd: "/tmp", dedupe: false, parentSessionId: launcher, worktree: { async: true } })
    if (!result.ok) throw new Error(`spawn failed: ${result.message}`)
    expect(result.descriptor.id).not.toBe("")
    await vi.waitFor(() => expect(registry.get(result.descriptor.id)?.status).toBe("running"))
    expect(seen.launcherGone).toBe(true)
    expect(childId).toBe(result.descriptor.id)
    expect(seen.pendingStatus).not.toBe("running")
    expect(seen.pending, "pending row").toEqual(COPY)
    expect(registry.get(result.descriptor.id)?.inheritedToolDenyGrants, "running row").toEqual(COPY)
    expect(registry.get(launcher)).toBeUndefined()
  })

  it("through a sandbox boot: the launcher is gone before the pending row is written, so the pending row holds the copy", async () => {
    const registry = createSessionsRegistry({ persist: false })
    const launcher = launcherRow(registry)
    const seen: { launcherGone?: boolean; pendingStatus?: string; pending?: unknown } = {}
    const handle: SandboxProviderHandle = {
      provider: {
        boot: vi.fn(async () => {
          seen.launcherGone = registry.get(launcher) === undefined
          const row = registry.list().find(r => r.parentSessionId === launcher)
          seen.pendingStatus = row?.status
          seen.pending = row?.inheritedToolDenyGrants
          throw new Error("box boot stopped for the test")
        }),
        connect: vi.fn(async () => { throw new Error("no connect") }),
      } as never,
      slug: "fake",
      name: "Fake",
      version: "test",
      description: "test double",
      requiresSetup: false,
      capabilities: { networkEgress: false, mounts: false, lifecyclePause: false, readOnly: false },
      defaultCwd: "/home/user",
      async check() { return true },
    }
    const deps: SpawnAgentSessionDeps = {
      ...baseDeps(registry),
      resolveSandboxProvider: vi.fn(async (slug: string) => (slug === "fake" ? handle : null)),
      // read after the copy is taken and before the pending row is written: the launcher is gone by then
      loadDefaultsConfig: async () => {
        registry.forget(launcher)
        return undefined
      },
      loadRoleRegistry: async () => ({}),
    }
    const result = await spawnAgentSession(deps, { adapter: "mock", cwd: "/home/user/project", dedupe: false, parentSessionId: launcher, sandbox: "fake" })
    expect(result.ok).toBe(false)
    expect(handle.provider.boot).toHaveBeenCalled()
    expect(seen.launcherGone).toBe(true)
    expect(seen.pendingStatus).toBeDefined()
    expect(seen.pending, "pending sandbox row").toEqual(COPY)
  })
})
