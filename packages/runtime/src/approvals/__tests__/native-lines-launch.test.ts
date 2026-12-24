/**
 * The identity a launch computes its native lines under: the descriptor does not exist yet when the adapter starts, so the
 * launch gives it (`launchIdentity`, built once from the same fields the descriptor is written with). Real sessions registry
 * and the real reader of its rows, real `spawnAgentSession` / `restartAgentSession`; only the rules are given as sealed input.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { installCallGate } from "../call-gate/installed.js"
import { createCallGate, type LoadedRules } from "../call-gate/gate.js"
import { daemonRulesReader } from "../call-gate/daemon.js"
import { installNativeLines } from "../native-lines/installed.js"
import { withNativeLines } from "../native-lines/wrap.js"
import { parseRulesBlock } from "../rules/parse.js"
import type { RulesInput } from "../rules/types.js"
import { createSessionsRegistry, type AgentSessionLike, type AgentStreamEvent, type SessionsRegistry } from "../../sessions/sessions.js"
import { spawnAgentSession, type SpawnAgentSessionDeps } from "../../spawn/session-spawn.js"
import { restartAgentSession } from "../../lifecycle/restart-core.js"
import type { AgentAdapterResolver } from "../../http/http-adapter-types.js"
import { cdContractLine } from "../../agents-md.js"

const sealed = (block: unknown): RulesInput => ({ sealed: parseRulesBlock(block), unsealed: { state: "absent" } })
const RM = { decision: "deny", exception: "none" }
const H = "harness:claude-code/"

let tmp: string
let registry: SessionsRegistry
let rules: RulesInput
let logged: string[]
let calls: Array<Record<string, any>>

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "native-lines-launch-"))
  registry = createSessionsRegistry({ persist: false })
  logged = []
  calls = []
  const real = daemonRulesReader({ registry, findApprovalForCall: () => undefined, stateDir: join(tmp, "state"), configPath: join(tmp, "none.json"), log: () => {} })
  const reader = { ...real, loadRules: async (): Promise<LoadedRules | "unreadable"> => ({ input: rules, sealMissing: false }) }
  installCallGate(createCallGate({ loadRules: reader.loadRules, chainOf: reader.chainOf, attestedOperatorOf: () => undefined, findApprovalForCall: () => undefined, consume: () => {} }))
  installNativeLines(reader)
})
afterEach(() => {
  installCallGate(undefined)
  installNativeLines(undefined)
  registry.shutdown()
  rmSync(tmp, { recursive: true, force: true })
})

let n = 0
const fakeSession = (): AgentSessionLike => ({ sessionId: `acp_nl_${n++}`, async *send(): AsyncIterable<AgentStreamEvent> {}, async cancel() {}, async close() {} })
const resolver: AgentAdapterResolver = async () => ({
  async startSession(o: Record<string, any>) { calls.push(o); return fakeSession() },
  commandPreview: "mock-adapter",
})
const deps = (): SpawnAgentSessionDeps => ({
  registry, resolveAgentAdapter: withNativeLines(resolver, line => logged.push(line)),
  resolveAgentsMd: async () => ({ mode: "absent", contractLine: cdContractLine }), resolveWorkspaceRules: async () => ({}),
  daemonMcpUrl: "http://127.0.0.1:18790/mcp", loadDefaultsConfig: async () => ({}) as never,
})
async function launch(input: Record<string, unknown>) {
  const out = await spawnAgentSession(deps(), { adapter: "claude-code", cwd: tmp, ...input } as never)
  if (!out.ok) throw new Error(`spawn failed: ${out.message}`)
  return out
}

describe("a fresh launch, before its descriptor exists", () => {
  it("(a) a rule of another agent sends nothing: no line, no look, the input is what it was", async () => {
    rules = sealed({ agents: { other: { rules: { [`${H}Bash(rm *)`]: RM } } } })
    await launch({ operator: "operator:drafter" })
    expect(calls[0]).not.toHaveProperty("nativeSettings")
    expect(calls[0]).not.toHaveProperty("rulesLook")
    expect(calls[0]).not.toHaveProperty("launchIdentity")
    expect(logged).toEqual([])
  })

  it("(b) the agent's own `Bash(rm *)` stays precise", async () => {
    rules = sealed({ agents: { drafter: { rules: { [`${H}Bash(rm *)`]: RM } }, other: { rules: { [`${H}Write`]: RM } } } })
    await launch({ operator: "operator:drafter" })
    expect(calls[0]?.nativeSettings).toEqual({ permissions: { ask: ["Bash(rm *)"] } })
    expect(calls[0]).not.toHaveProperty("launchIdentity")
  })

  it("(c) a rule written for the launcher applies to the child, and one for an unrelated agent does not", async () => {
    rules = sealed({ agents: { boss: { rules: { [`${H}Bash(rm *)`]: RM } }, other: { rules: { [`${H}Write`]: RM } } } })
    const parent = registry.spawnAgent({ workspaceSlug: "default", cwd: tmp, agentSession: fakeSession(), adapterSlug: "claude-code", operator: "operator:boss", operatorProved: true })
    await launch({ operator: "operator:drafter", parentSessionId: parent.id })
    expect(calls[0]?.nativeSettings).toEqual({ permissions: { ask: ["Bash(rm *)"] } })
  })

  it("(d) a restart of that session gets the same lines", async () => {
    rules = sealed({ agents: { drafter: { rules: { [`${H}Bash(rm *)`]: RM } }, other: { rules: { [`${H}Write`]: RM } } } })
    const first = await launch({ operator: "operator:drafter" })
    const restarted = await restartAgentSession(registry, withNativeLines(resolver, line => logged.push(line)), first.descriptor, { forceAgentResume: true })
    expect(calls[0]?.nativeSettings).toEqual({ permissions: { ask: ["Bash(rm *)"] } })
    expect(calls[1]?.nativeSettings).toEqual(calls[0]?.nativeSettings)
    expect(calls[1]).not.toHaveProperty("launchIdentity")
    expect(restarted.desc.id).not.toBe(first.descriptor.id)
  })

  it("the identity the lines are read under is the one the descriptor is written with", async () => {
    rules = sealed({ agents: { drafter: { rules: { [`${H}Bash(rm *)`]: RM } } } })
    const out = await launch({ operator: "operator:drafter" })
    expect(registry.get(out.descriptor.id)).toMatchObject({ operator: "operator:drafter" })
    expect(calls[0]?.nativeSettings).toBeDefined()
  })

  it("a start with no descriptor and no identity given is said, never silent", async () => {
    rules = sealed({ defaults: { rules: { [`${H}Bash(rm *)`]: RM } } })
    const a = await withNativeLines(resolver, line => logged.push(line))("claude-code")
    await a!.startSession({ cwd: tmp, env: { AGENTPROTO_SESSION_ID: "sess_unknown" } } as never)
    expect(logged.some(l => l.includes("no identity and no descriptor"))).toBe(true)
  })

  it("an adapter that is not Claude Code never receives the launch identity", async () => {
    const seen: Array<Record<string, any>> = []
    const other: AgentAdapterResolver = async () => ({ async startSession(o: Record<string, any>) { seen.push(o); return fakeSession() }, commandPreview: "x" })
    const a = await withNativeLines(other)("codex")
    await a!.startSession({ cwd: tmp, launchIdentity: { operator: "operator:x" } } as never)
    expect(seen[0]).not.toHaveProperty("launchIdentity")
  })
})
