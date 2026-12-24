/**
 * What a session started for another session takes of the refusals of the sessions that started it: the launchers' own refusals
 * as its own, what they inherited apart (inert once `tools.inheritDeny` goes back to `report`); and the copy it keeps when a
 * launcher disappears while it starts. Real spawn path, made-up sessions and grants.
 */

import type { Grant } from "@agentproto/policy"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { spawnAgentSession, type SpawnAgentSessionDeps } from "../spawn/session-spawn.js"
import { createSessionsRegistry, type AgentSessionLike } from "../sessions/sessions.js"
import { cdContractLine } from "../agents-md.js"
import { launcherOf } from "../orchestration/run-launchers.js"
import { withRunLaunchers } from "../orchestration/run-launchers-context.js"
import { configuredInheritDenyMode, inheritedFor, resetInheritDenyMode } from "../tools/inherit-deny.js"
import { toolDenyRefusal } from "../tools/tool-deny-refusal.js"

const deny = (tool: string): Grant => ({ principal: "*", effect: "deny", actions: [{ action: "tool:invoke", scope: `agentproto/${tool}` }] })
const OWN = deny("file_write")
const INH = deny("branch_gc")

let home: string
let oldHome: string | undefined
const setMode = (mode: "on" | "report") => writeFileSync(join(home, "config.json"), JSON.stringify({ tools: { inheritDeny: mode } }))

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "inherit-spawn-"))
  mkdirSync(home, { recursive: true })
  oldHome = process.env.AGENTPROTO_HOME
  process.env.AGENTPROTO_HOME = home
  resetInheritDenyMode()
  setMode("on")
})
afterEach(() => {
  if (oldHome === undefined) delete process.env.AGENTPROTO_HOME
  else process.env.AGENTPROTO_HOME = oldHome
  resetInheritDenyMode()
  rmSync(home, { recursive: true, force: true })
  vi.restoreAllMocks()
})

const fake = (): AgentSessionLike => ({ sessionId: "acp_test", async *send() { return }, async cancel() {}, async close() {} })

function makeDeps(onStart?: () => void): SpawnAgentSessionDeps {
  const registry = createSessionsRegistry({ persist: false })
  return {
    registry,
    resolveAgentAdapter: async () => ({ startSession: (async () => { onStart?.(); return fake() }) as never, commandPreview: "mock-adapter" }),
    resolveAgentsMd: async () => ({ mode: "absent", contractLine: cdContractLine }),
    resolveWorkspaceRules: async () => ({}),
    resolveSpawnAttach: async () => "on-request",
  }
}

async function spawn(deps: SpawnAgentSessionDeps, extra: Record<string, unknown> = {}): Promise<string> {
  const result = await spawnAgentSession(deps, { adapter: "mock", cwd: "/tmp", dedupe: false, ...extra })
  if (!result.ok) throw new Error(`spawn failed: ${result.message}`)
  return result.descriptor.id
}

const bindsOwn = (deps: SpawnAgentSessionDeps, id: string, tool: string) => toolDenyRefusal(deps.registry.get(id)?.toolDenyGrants, tool, id) !== undefined

describe("a session started inside a step of a run", () => {
  const launchers = [{ sessionId: "sess_gone", proved: false, denyGrants: [OWN], inheritedDenyGrants: [INH] }]

  it("started under on takes the launchers' own refusals as its own and what they inherited apart: back to report, the own still binds, the inherited no longer does", async () => {
    expect(await configuredInheritDenyMode()).toBe("on")
    const deps = makeDeps()
    const first = await withRunLaunchers(launchers, () => spawn(deps))
    expect(deps.registry.get(first)?.toolDenyGrants).toEqual([OWN])
    expect(deps.registry.get(first)?.inheritedToolDenyGrants).toEqual([INH])
    // a second generation, started by a run the first one started
    const second = await withRunLaunchers([launcherOf(deps.registry, first)], () => spawn(deps))
    // a second generation started directly by the first
    const direct = await spawn(deps, { parentSessionId: first })
    const mode = { current: "on" as "on" | "report" }
    const applied = (id: string, tool: string) => {
      const grants = [...(deps.registry.get(id)?.toolDenyGrants ?? []), ...(mode.current === "on" ? inheritedFor(deps.registry, id)!.grants() : [])]
      return toolDenyRefusal(grants, tool, id) !== undefined
    }
    for (const id of [first, second, direct]) {
      expect(applied(id, "file_write"), `${id} on`).toBe(true)
      expect(applied(id, "branch_gc"), `${id} on`).toBe(true)
    }
    setMode("report"); mode.current = "report"
    // by a run, over two generations: the own refusal stays, the inherited one is released
    for (const id of [first, second]) {
      expect(bindsOwn(deps, id, "file_write"), `${id} report`).toBe(true)
      expect(bindsOwn(deps, id, "branch_gc"), `${id} report`).toBe(false)
      expect(applied(id, "branch_gc"), `${id} report`).toBe(false)
    }
    // by a direct launch: what the first one is refused reaches the next one as inherited, so under report nothing of it binds
    expect(bindsOwn(deps, direct, "file_write")).toBe(false)
    expect(bindsOwn(deps, direct, "branch_gc")).toBe(false)
    expect(deps.registry.get(direct)?.inheritedToolDenyGrants).toEqual([OWN, INH])
  })
})

describe("the copy a started session keeps", () => {
  it("survives a launcher that disappears while the session starts, whichever descriptor is written", async () => {
    const deps = makeDeps()
    const launcher = deps.registry.spawnAgent({ workspaceSlug: "default", cwd: "/tmp", agentSession: fake(), adapterSlug: "mock", toolDenyGrants: [OWN] }).id
    const deps2: SpawnAgentSessionDeps = { ...deps, resolveAgentAdapter: async () => ({ startSession: (async () => { deps.registry.forget(launcher); return fake() }) as never, commandPreview: "mock-adapter" }) }
    const child = await spawn(deps2, { parentSessionId: launcher })
    expect(deps.registry.get(launcher)).toBeUndefined()
    expect(deps.registry.get(child)?.inheritedToolDenyGrants).toEqual([OWN])
  })

  it("a pending descriptor is given the same copy, from the one place it is worked out", () => {
    const registry = createSessionsRegistry({ persist: false })
    const pending = registry.spawnAgentPending({ workspaceSlug: "default", cwd: "/tmp", adapterSlug: "mock", parentSessionId: "sess_gone", inheritedToolDenyGrants: [OWN] } as never)
    expect(registry.get(pending.id)?.inheritedToolDenyGrants).toEqual([OWN])
  })
})
