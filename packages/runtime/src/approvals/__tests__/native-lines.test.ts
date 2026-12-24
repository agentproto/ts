/**
 * The native lines of a Claude Code session: what is computed from the rules read now, which requests the look sends to the daemon,
 * and that the one wrapper around the adapter resolver hands them to a spawn and a restart alike. Real call gate,
 * real `spawnAgentSession` / `restartAgentSession`, a stub adapter that records what `startSession` receives.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { createCallGate, type CallGate, type LoadedRules } from "../call-gate/gate.js"
import { installCallGate } from "../call-gate/installed.js"
import { installNativeLines } from "../native-lines/installed.js"
import { nativeLinesFor, rulesLookFor } from "../native-lines/calc.js"
import { withNativeLines } from "../native-lines/wrap.js"
import { parseRulesBlock } from "../rules/parse.js"
import type { RulesInput } from "../rules/types.js"
import { isHeld } from "../../sessions/held-by-rules.js"
import { createSessionsRegistry, SESSION_ID_ENV, type AgentSessionLike, type AgentStreamEvent } from "../../sessions/sessions.js"
import { spawnAgentSession, type SpawnAgentSessionDeps } from "../../spawn/session-spawn.js"
import { restartAgentSession } from "../../lifecycle/restart-core.js"
import type { AgentAdapterResolver } from "../../http/http-adapter-types.js"
import { cdContractLine } from "../../agents-md.js"
import { daemonRulesReader } from "../call-gate/daemon.js"


const sealed = (block: unknown): RulesInput => ({ sealed: parseRulesBlock(block), unsealed: { state: "absent" } })
const none: RulesInput = { sealed: { state: "absent" }, unsealed: { state: "absent" } }
const ASK_RM = sealed({ defaults: { rules: { "harness:claude-code/Bash(rm *)": { decision: "deny", exception: "none" } } } })
const ASK_STAR = sealed({ defaults: { rules: { "harness:claude-code/*": "ask" } } })

let rules: RulesInput | "unreadable"
let tmp: string
let gate: CallGate
const reader = {
  loadRules: async (): Promise<LoadedRules | "unreadable"> => (rules === "unreadable" ? "unreadable" : { input: rules, sealMissing: false }),
  chainOf: () => ({ agent: { operator: "operator:drafter" }, launchers: [] }),
  knows: () => true,
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "native-lines-"))
  rules = ASK_RM
  gate = createCallGate({ ...reader, attestedOperatorOf: () => undefined, findApprovalForCall: () => undefined, consume: () => {} })
  installCallGate(gate)
  installNativeLines(reader)
})
afterEach(() => {
  installCallGate(undefined)
  installNativeLines(undefined)
  rmSync(tmp, { recursive: true, force: true })
})

describe("the lines of a session", () => {
  it("a written rule on Bash gives its ask line; nothing written gives no settings at all", async () => {
    expect((await nativeLinesFor(reader, "sess_a")).settings).toEqual({ permissions: { ask: ["Bash(rm *)"] } })
    rules = none
    expect((await nativeLinesFor(reader, "sess_a")).settings).toBeUndefined()
  })

  it("rules that cannot be read make the harness ask about everything, and the gate then asks the owner for every call: the same answer", async () => {
    rules = "unreadable"
    const lines = await nativeLinesFor(reader, "sess_a")
    expect(lines.settings).toEqual({ permissions: { ask: ["*"] } })
    expect(lines.note).toBe("the rules could not be read")
    for (const tool of ["Bash", "Read", "mcp__srv__t"]) {
      expect(await rulesLookFor(gate, "sess_a")({ toolName: tool, rawInput: {} })).toBe(true)
      const seen = await gate.check({ site: "harness", target: `harness:claude-code/${tool}`, sessionId: "sess_a", pathWithoutRule: true, peek: true, payload: {} })
      expect(seen.kind).toBe("ask")
    }
  })

  it("a start under rules that cannot be read says so in one line", async () => {
    rules = "unreadable"
    const rec = recording()
    const logged: string[] = []
    const a = await withNativeLines(rec.resolver, line => logged.push(line))("claude-code")
    await a!.startSession({ cwd: tmp, env: { [SESSION_ID_ENV]: "sess_a" } } as never)
    expect(rec.calls[0]?.nativeSettings).toEqual({ permissions: { ask: ["*"] } })
    expect(logged).toHaveLength(1)
    expect(logged[0]).toContain("could not be read")
  })
})

describe("a rule that no line can spell", () => {
  const CATEGORY = sealed({ defaults: { rules: { "category:money": "deny" } } })

  it("sends no line, but keeps the look and the hold, and says so in one log line", async () => {
    rules = CATEGORY
    const lines = await nativeLinesFor(reader, "sess_a")
    expect([lines.settings, lines.retained]).toEqual([undefined, true])
    const rec = recording()
    const logged: string[] = []
    const a = await withNativeLines(rec.resolver, line => logged.push(line))("claude-code")
    const session = await a!.startSession({ cwd: tmp, env: { [SESSION_ID_ENV]: "sess_a" } } as never)
    expect(rec.calls[0]).not.toHaveProperty("nativeSettings")
    expect(typeof rec.calls[0]?.rulesLook).toBe("function")
    expect((session as { heldByRules?: boolean }).heldByRules).toBe(true)
    expect(logged).toHaveLength(1)
    expect(logged[0]).toContain("only when the harness asks the question")
  })

  it("an operator's permissionHold keeps priority: no look, no flag, no line", async () => {
    rules = CATEGORY
    const rec = recording()
    const logged: string[] = []
    const a = await withNativeLines(rec.resolver, line => logged.push(line))("claude-code")
    const session = await a!.startSession({ cwd: tmp, permissionHold: true, env: { [SESSION_ID_ENV]: "sess_a" } } as never)
    expect(logged).toHaveLength(1)
    expect(logged[0]).toContain("already held by the operator")
    expect(rec.calls[0]).not.toHaveProperty("rulesLook")
    expect((session as { heldByRules?: boolean }).heldByRules).toBeUndefined()
  })
})

describe("the look", () => {
  const look = (tool: string, input?: unknown) => rulesLookFor(gate, "sess_a")({ toolName: tool, rawInput: input })

  it("is true for a request a written rule speaks about, false for the rest", async () => {
    expect(await look("Bash", { command: "rm -rf x" })).toBe(true)
    expect(await look("Read", { file_path: "a" })).toBe(false)
  })

  it("the implicit star is not targeting; a written `*: ask` is", async () => {
    expect(await look("Write", { file_path: "a" })).toBe(false)
    rules = ASK_STAR
    expect(await look("Write", { file_path: "a" })).toBe(true)
  })

  it("a request whose name was not established is held: the title is never read to decide it is none of the rules' business", async () => {
    expect(await look(undefined as unknown as string, { command: "rm -rf x" })).toBe(true)
    expect(await look("", { file_path: "a" })).toBe(true)
  })

  it("an error of the gate is the caller's: it rejects, it never answers false", async () => {
    const broken = rulesLookFor({ ...gate, check: async () => { throw new Error("boom") } } as CallGate, "sess_a")
    await expect(broken({ toolName: "Bash" })).rejects.toThrow("boom")
  })
})

// ── the wrapper, through the real paths that start a session ──────────────────────────────────────────

let counter = 0
const fakeSession = (): AgentSessionLike => ({
  sessionId: `acp_nl_${counter++}`,
  async *send(): AsyncIterable<AgentStreamEvent> {},
  async cancel() {},
  async close() {},
})

function recording(): { resolver: AgentAdapterResolver; calls: Array<Record<string, any>>; sessions: AgentSessionLike[] } {
  const calls: Array<Record<string, any>> = []
  const sessions: AgentSessionLike[] = []
  const resolver: AgentAdapterResolver = async () => ({
    async startSession(o: Record<string, any>) {
      calls.push(o)
      const s = fakeSession()
      sessions.push(s)
      return s
    },
    commandPreview: "mock-adapter",
  })
  return { resolver, calls, sessions }
}

const depsOf = (resolveAgentAdapter: AgentAdapterResolver): SpawnAgentSessionDeps => ({
  registry: createSessionsRegistry({ persist: false }),
  resolveAgentAdapter,
  resolveAgentsMd: async () => ({ mode: "absent", contractLine: cdContractLine }),
  resolveWorkspaceRules: async () => ({}),
  daemonMcpUrl: "http://127.0.0.1:18790/mcp",
  loadDefaultsConfig: async () => ({}) as never,
})

describe("the wrapper hands the lines to every path that starts a session", () => {
  const LINES = { permissions: { ask: ["Bash(rm *)"] } }

  it("a spawn and a restart get the lines and the look; the session is held by the rules", async () => {
    const rec = recording()
    const deps = depsOf(withNativeLines(rec.resolver))
    const spawned = await spawnAgentSession(deps, { adapter: "claude-code", cwd: tmp })
    if (!spawned.ok) throw new Error(`spawn failed: ${spawned.message}`)
    expect(rec.calls[0]?.nativeSettings).toEqual(LINES)
    expect(typeof rec.calls[0]?.rulesLook).toBe("function")
    expect(rec.calls[0]?.env?.[SESSION_ID_ENV]).toBe(spawned.descriptor.id)
    expect(isHeld({ agentSession: rec.sessions[0] } as never)).toBe(true)

    const restarted = await restartAgentSession(deps.registry, withNativeLines(rec.resolver), spawned.descriptor, { forceAgentResume: true })
    expect(rec.calls[1]?.nativeSettings).toEqual(LINES)
    expect(rec.calls[1]?.env?.[SESSION_ID_ENV]).toBe(restarted.desc.id)
    // The gate reads `desc.harness`, the look targets `claude-code`: both must be the same name for a Claude Code session.
    expect(spawned.descriptor.harness).toBe("claude-code")
    expect(restarted.desc.harness).toBe("claude-code")
    deps.registry.shutdown()
  })

  it("the lines are read at each start: a rule written after the spawn reaches the restart", async () => {
    rules = none
    const rec = recording()
    const deps = depsOf(withNativeLines(rec.resolver))
    const spawned = await spawnAgentSession(deps, { adapter: "claude-code", cwd: tmp })
    if (!spawned.ok) throw new Error(`spawn failed: ${spawned.message}`)
    expect(rec.calls[0]).not.toHaveProperty("nativeSettings")
    expect(rec.calls[0]).not.toHaveProperty("rulesLook")
    expect(isHeld({ agentSession: rec.sessions[0] } as never)).toBe(false)
    rules = ASK_RM
    await restartAgentSession(deps.registry, withNativeLines(rec.resolver), spawned.descriptor, { forceAgentResume: true })
    expect(rec.calls[1]?.nativeSettings).toEqual(LINES)
    deps.registry.shutdown()
  })

  it("an adapter that is not Claude Code is untouched", async () => {
    const rec = recording()
    const deps = depsOf(withNativeLines(rec.resolver))
    const spawned = await spawnAgentSession(deps, { adapter: "codex", cwd: tmp })
    if (!spawned.ok) throw new Error(`spawn failed: ${spawned.message}`)
    expect(rec.calls[0]).not.toHaveProperty("nativeSettings")
    expect(rec.calls[0]).not.toHaveProperty("rulesLook")
    deps.registry.shutdown()
  })

  it("an operator's permissionHold keeps priority: the lines are added, the look is not, the flag is not set", async () => {
    const rec = recording()
    const session = await withNativeLines(rec.resolver)("claude-code").then(a => a!.startSession({ cwd: tmp, permissionHold: true, env: { [SESSION_ID_ENV]: "sess_a" } } as never))
    expect(rec.calls[0]?.nativeSettings).toEqual(LINES)
    expect(rec.calls[0]).not.toHaveProperty("rulesLook")
    expect((session as { heldByRules?: boolean }).heldByRules).toBeUndefined()
  })

  it("a start without the gate, the reader or a session id passes its input on as it is", async () => {
    const rec = recording()
    installCallGate(undefined)
    const a = await withNativeLines(rec.resolver)("claude-code")
    const opts = { cwd: tmp, env: { [SESSION_ID_ENV]: "sess_a" } }
    await a!.startSession(opts as never)
    expect(rec.calls[0]).toBe(opts)
    installCallGate(gate)
    await a!.startSession({ cwd: tmp } as never)
    expect(rec.calls[1]).not.toHaveProperty("nativeSettings")
  })

  it("rules that cannot be turned into lines: the session starts as it did before, and the log says why", async () => {
    const rec = recording()
    const logged: string[] = []
    const broken = { ...reader, loadRules: async () => { throw new Error("disk gone") } }
    installNativeLines(broken)
    const a = await withNativeLines(rec.resolver, line => logged.push(line))("claude-code")
    await a!.startSession({ cwd: tmp, env: { [SESSION_ID_ENV]: "sess_a" } } as never)
    expect(rec.calls[0]).not.toHaveProperty("nativeSettings")
    expect(logged.join("\n")).toContain("disk gone")
  })
})

describe("a machine with no rule at all (the real reader on an empty state)", () => {
  it("computes no line and hands the start input on as it is", async () => {
    const real = daemonRulesReader({ registry: { get: () => undefined }, findApprovalForCall: () => undefined, stateDir: join(tmp, "state"), configPath: join(tmp, "no-config.json"), log: () => {} })
    expect((await nativeLinesFor(real, "sess_a")).settings).toBeUndefined()
    installNativeLines(real)
    const rec = recording()
    const a = await withNativeLines(rec.resolver)("claude-code")
    const opts = { cwd: tmp, env: { [SESSION_ID_ENV]: "sess_a" } }
    await a!.startSession(opts as never)
    expect(rec.calls[0]).toBe(opts)
  })

  it("a configuration that cannot be parsed is not 'no rules': the lines ask about everything", async () => {
    mkdirSync(join(tmp, "state"), { recursive: true })
    writeFileSync(join(tmp, "broken.json"), "{ not json")
    const real = daemonRulesReader({ registry: { get: () => undefined }, findApprovalForCall: () => undefined, stateDir: join(tmp, "state"), configPath: join(tmp, "broken.json"), log: () => {} })
    expect((await nativeLinesFor(real, "sess_a")).settings).toEqual({ permissions: { ask: ["*"] } })
  })
})
