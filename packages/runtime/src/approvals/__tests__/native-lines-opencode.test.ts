/**
 * The identity a launch computes its native lines under: the descriptor does not exist yet when the adapter starts, so the
 * launch gives it (`launchIdentity`, built once from the same fields the descriptor is written with). Real sessions registry
 * and the real reader of its rows, real `spawnAgentSession` / `restartAgentSession`; only the rules are given as sealed input.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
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
import { nativeLinesView } from "../native-lines/view.js"
import { releaseFor } from "../native-lines/calc.js"
import { installedCallGate } from "../call-gate/installed.js"

const sealed = (block: unknown): RulesInput => ({ sealed: parseRulesBlock(block), unsealed: { state: "absent" } })
const RM = { decision: "deny", exception: "none" }
const H = "harness:opencode/"

let tmp: string
let registry: SessionsRegistry
let rules: RulesInput
let logged: string[]
let calls: Array<Record<string, any>>

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "native-lines-opencode-"))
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
let report: Record<string, unknown> | undefined
const resolver: AgentAdapterResolver = async () => ({
  async startSession(o: Record<string, any>) { calls.push(o); return Object.assign(fakeSession(), report ? { nativeLinesReport: report } : {}) },
  commandPreview: "mock-adapter",
})
const deps = (): SpawnAgentSessionDeps => ({
  registry, resolveAgentAdapter: withNativeLines(resolver, line => logged.push(line)),
  resolveAgentsMd: async () => ({ mode: "absent", contractLine: cdContractLine }), resolveWorkspaceRules: async () => ({}),
  daemonMcpUrl: "http://127.0.0.1:18790/mcp", loadDefaultsConfig: async () => ({}) as never,
})
async function launch(input: Record<string, unknown>) {
  const out = await spawnAgentSession(deps(), { adapter: "opencode", cwd: tmp, ...input } as never)
  if (!out.ok) throw new Error(`spawn failed: ${out.message}`)
  return out
}


describe("an OpenCode launch with ask lines", () => {
  beforeEach(() => { report = undefined })

  it("a rule on a command asks the whole shell tool, and the lines go to the adapter in the neutral form", async () => {
    rules = sealed({ agents: { drafter: { rules: { [`${H}shell(rm *)`]: RM, [`${H}webfetch`]: RM } } } })
    report = { written: ["shell", "webfetch"], keptDeny: [], unknownKeys: [], agents: [] }
    const out = await launch({ operator: "operator:drafter" })
    expect(calls[0]?.nativeSettings).toEqual({ permissions: { ask: ["shell", "webfetch"] } })
    expect(calls[0]).toHaveProperty("rulesLook")
    const view = (await nativeLinesView(out.descriptor.id)).nativeLines!
    expect(view.lines).toEqual(["shell", "webfetch"])
    expect(view.onlyIfAsked).toEqual([])
    expect(view.adapter?.keptByOperatorDeny).toEqual([])
    expect(view.adapter?.limit).toBeUndefined()
    expect(view.adapter?.notRead).toContain("agents defined as markdown files")
    expect(view.linesStale).toBe(false)
  })

  it("a tool name that is not verified asks every tool, and says so", async () => {
    rules = sealed({ agents: { drafter: { rules: { [`${H}skill`]: RM } } } })
    report = { written: ["*"], keptDeny: [], unknownKeys: [], agents: [] }
    await launch({ operator: "operator:drafter" })
    expect(calls[0]?.nativeSettings).toEqual({ permissions: { ask: ["*"] } })
  })

  it("a config the adapter could not read: the fiche names the limit and the rules that now apply only when OpenCode asks", async () => {
    rules = sealed({ agents: { drafter: { rules: { [`${H}shell`]: RM } } } })
    report = { written: [], keptDeny: [], unknownKeys: [], agents: [], limit: { kind: "config-unreadable", files: ["opencode.jsonc"] } }
    const out = await launch({ operator: "operator:drafter" })
    const view = (await nativeLinesView(out.descriptor.id)).nativeLines!
    expect(view.lines).toEqual([])
    expect(view.adapter?.limit).toContain("opencode.jsonc")
    expect(view.adapter?.limit).toContain("strict JSON")
    expect(view.onlyIfAsked.map(r => r.reason)).toEqual(["config_unreadable"])
    // What the rules ask for is not what was written, yet the session is not reported stale for it.
    expect(view.linesStale).toBe(false)
  })

  it("a key the operator's own deny keeps out is not an unapplied rule", async () => {
    rules = sealed({ agents: { drafter: { rules: { [`${H}shell`]: RM } } } })
    report = { written: [], keptDeny: ["shell"], unknownKeys: [], agents: [] }
    const out = await launch({ operator: "operator:drafter" })
    const view = (await nativeLinesView(out.descriptor.id)).nativeLines!
    expect(view.onlyIfAsked).toEqual([])
    expect(view.adapter?.keptByOperatorDeny).toEqual(["shell"])
  })

  it("a line written only in an agent's own block is a line of the fiche, said to be there alone", async () => {
    rules = sealed({ agents: { drafter: { rules: { [`${H}shell`]: RM } } } })
    report = { written: [], agentLines: { build: ["shell"] }, keptDeny: ["shell"], unknownKeys: [], agents: ["build"] }
    const out = await launch({ operator: "operator:drafter" })
    const view = (await nativeLinesView(out.descriptor.id)).nativeLines!
    expect(view.lines).toEqual(["shell"])
    expect(view.onlyIfAsked).toEqual([])
    expect(view.adapter).toMatchObject({ agentsTouched: ["build"], onlyInAgentBlocks: ["shell"], keptByOperatorDeny: ["shell"] })
  })

  it("under the operator's permissionHold the adapter block is kept, with no line written and nothing else to say", async () => {
    rules = sealed({ agents: { drafter: { rules: { [`${H}shell`]: RM } } } })
    report = { written: [], keptDeny: ["shell"], unknownKeys: [], agents: [] }
    const out = await launch({ operator: "operator:drafter", permissionHold: true })
    const view = (await nativeLinesView(out.descriptor.id)).nativeLines!
    expect(view.heldBy).toBe("operator")
    expect(view.lines).toEqual([])
    expect(view.adapter?.keptByOperatorDeny).toEqual(["shell"])
  })

  it("an unknown list of built-in agents: no line, the limit named with the version, the rule applies only when OpenCode asks", async () => {
    rules = sealed({ agents: { drafter: { rules: { [`${H}shell`]: RM } } } })
    report = { written: [], keptDeny: [], unknownKeys: [], agents: [], limit: { kind: "builtin-agents-unknown", reason: "version", version: "2.7.0" } }
    const out = await launch({ operator: "operator:drafter" })
    const view = (await nativeLinesView(out.descriptor.id)).nativeLines!
    expect(view.lines).toEqual([])
    expect(view.adapter?.limit).toContain("2.7.0")
    expect(view.onlyIfAsked.map(r => r.reason)).toEqual(["builtin_agents_unknown"])
  })

  it("a markdown agent file present: the fiche says that nothing is released", async () => {
    rules = sealed({ agents: { drafter: { rules: { [`${H}shell`]: RM } } } })
    report = { written: ["shell"], releasable: [], releaseHeldBy: "markdown-agents", keptDeny: [], unknownKeys: [], agents: [] }
    const out = await launch({ operator: "operator:drafter" })
    const view = (await nativeLinesView(out.descriptor.id)).nativeLines!
    expect(view.adapter?.releaseHeldByMarkdownAgents).toBe(true)
  })

  it("a markdown file named like a built-in agent: no line, the limit names the agent and the file", async () => {
    rules = sealed({ agents: { drafter: { rules: { [`${H}shell`]: RM } } } })
    report = { written: [], keptDeny: [], unknownKeys: [], agents: [], limit: { kind: "builtin-agent-overridden", agents: ["explore"], files: ["/p/.opencode/agents/explore.md"] } }
    const out = await launch({ operator: "operator:drafter" })
    const view = (await nativeLinesView(out.descriptor.id)).nativeLines!
    expect(view.lines).toEqual([])
    expect(view.adapter?.limit).toContain("explore.md")
    expect(view.onlyIfAsked.map(r => r.reason)).toEqual(["builtin_agent_overridden"])
  })

  it("what was put back in an agent's block, and the agents a markdown file defines, are said", async () => {
    rules = sealed({ agents: { drafter: { rules: { [`${H}shell`]: RM } } } })
    report = { written: ["shell"], keptDeny: [], unknownKeys: [], agents: ["explore"], restoredDeny: { explore: ["shell"] }, agentsNotWritten: ["plan"] }
    const out = await launch({ operator: "operator:drafter" })
    const view = (await nativeLinesView(out.descriptor.id)).nativeLines!
    expect(view.adapter).toMatchObject({ restoredInAgents: { explore: ["shell"] }, agentsNotWritten: ["plan"] })
  })

  it("a key with no line because a layer denies it and a stronger one does not: said to be not asked, never as a deny that refuses", async () => {
    rules = sealed({ agents: { drafter: { rules: { [`${H}shell`]: RM } } } })
    report = { written: [], keptDeny: [], coveredDeny: ["shell"], unknownKeys: [], agents: [] }
    const out = await launch({ operator: "operator:drafter" })
    const view = (await nativeLinesView(out.descriptor.id)).nativeLines!
    expect(view.adapter?.notAskedLayerDeny).toEqual(["shell"])
    expect(view.adapter?.keptByOperatorDeny).toEqual([])
    expect(view.onlyIfAsked.map(r => r.reason)).toEqual(["layer_deny_covered"])
  })

  it("a rule of another agent sends nothing, and the input is what it was", async () => {
    rules = sealed({ agents: { other: { rules: { [`${H}shell`]: RM } } } })
    await launch({ operator: "operator:drafter" })
    expect(calls[0]).not.toHaveProperty("nativeSettings")
    expect(calls[0]).not.toHaveProperty("rulesLook")
  })
})

describe("an OpenCode session the operator holds entirely (permissionHold)", () => {
  const frame = (name: string, rawInput: unknown) => ({ toolName: name, declaredToolName: name, toolCallId: "tc", rawInput })
  type Release = (r: ReturnType<typeof frame>) => Promise<boolean>
  const start = async (releasable: string[] | undefined): Promise<Release> => {
    rules = sealed({ agents: { drafter: { rules: { [`${H}shell(zzcible *)`]: RM, [`${H}webfetch`]: RM } } } })
    report = { written: ["shell", "webfetch"], releasable, keptDeny: [], unknownKeys: [], agents: [] }
    await launch({ operator: "operator:drafter", permissionHold: true })
    expect(calls[0]).not.toHaveProperty("rulesLook")
    expect(calls[0]?.nativeSettings).toEqual({ permissions: { ask: ["shell", "webfetch"] } })
    return calls[0]!.holdRelease as Release
  }
  beforeEach(() => { report = undefined })

  it("a question only our line raised, that no rule speaks about, is released", async () => {
    const release = await start(["shell", "webfetch"])
    expect(await release(frame("shell", { command: "ls -la" }))).toBe(true)
    expect(await release(frame("bash", { command: "ls -la" }))).toBe(true)
  })

  it("a call a rule speaks about stays held", async () => {
    const release = await start(["shell", "webfetch"])
    expect(await release(frame("shell", { command: "zzcible x" }))).toBe(false)
    expect(await release(frame("webfetch", { url: "http://x.test/" }))).toBe(false)
  })

  it("a key the harness may have asked before our line, or a doubt about it, stays held", async () => {
    const some = await start(["webfetch"])
    expect(await some(frame("shell", { command: "ls" }))).toBe(false)
    calls.length = 0
    const unknown = await start(undefined)
    expect(await unknown(frame("shell", { command: "ls" }))).toBe(false)
    calls.length = 0
    const none = await start([])
    expect(await none(frame("shell", { command: "ls" }))).toBe(false)
  })

  it("a name that is not there, an execute, and a tool of no written key stay held", async () => {
    const release = await start(["shell", "webfetch"])
    expect(await release({ toolCallId: "tc", rawInput: {} } as never)).toBe(false)
    expect(await release({ toolName: "execute", declaredToolName: "execute", toolCallId: "tc", rawInput: { code: "fetch('http://x.test/')" } })).toBe(false)
    expect(await release(frame("write", { filePath: "/tmp/a" }))).toBe(false)
  })

  const hooks = (rulesList: unknown[]): void => {
    mkdirSync(join(tmp, ".agentproto"), { recursive: true })
    writeFileSync(join(tmp, ".agentproto", "hooks.json"), JSON.stringify({ version: 1, rules: rulesList }))
  }
  const rule = (id: string, match: Record<string, unknown>, action: string, extra: Record<string, unknown> = {}) => ({ id, plane: "semantic", match, action, ...extra })

  it("a hooks.json rule that speaks about the call keeps the question, whatever its action", async () => {
    const release = await start(["shell", "webfetch"])
    for (const [action, extra] of [["deny", {}], ["gate", { gate: { command: "true" } }], ["hold", {}], ["approve", {}], ["allow", {}], ["log", {}]] as const) {
      hooks([rule(`r-${action}`, { tool: "shell", command: "ls*" }, action, extra)])
      expect(await release(frame("shell", { command: "ls -la" })), action).toBe(false)
    }
  })

  it("a general `*` rule keeps the question too", async () => {
    const release = await start(["shell", "webfetch"])
    hooks([rule("all", { tool: "*" }, "log")])
    expect(await release(frame("shell", { command: "ls" }))).toBe(false)
  })

  it("a rule on another command, or on another tool, releases", async () => {
    const release = await start(["shell", "webfetch"])
    hooks([rule("other", { tool: "shell", command: "rm*" }, "deny"), rule("fetch", { tool: "webfetch" }, "deny")])
    expect(await release(frame("shell", { command: "ls -la" }))).toBe(true)
  })

  it("no hooks.json releases; one that cannot be read holds; the file is read at each request", async () => {
    const release = await start(["shell", "webfetch"])
    expect(await release(frame("shell", { command: "ls" }))).toBe(true)
    mkdirSync(join(tmp, ".agentproto"), { recursive: true })
    writeFileSync(join(tmp, ".agentproto", "hooks.json"), "{ not json")
    expect(await release(frame("shell", { command: "ls" }))).toBe(false)
    hooks([rule("other", { tool: "shell", command: "rm*" }, "deny")])
    expect(await release(frame("shell", { command: "ls" }))).toBe(true)
    hooks([rule("now", { tool: "shell", command: "ls*" }, "deny")])
    expect(await release(frame("shell", { command: "ls" }))).toBe(false)
  })

  it("a rule the release cannot read for this call keeps the question: path glob, argv, another spelling of the name", async () => {
    const release = await start(["shell", "write", "edit"])
    const write = frame("write", { filePath: "/tmp/a" })
    const patch = frame("apply_patch", { patchText: "*** Begin Patch" })
    const ls = frame("shell", { command: "ls -la" })
    const held = async (r: Record<string, unknown>, f: Parameters<Release>[0]) => { hooks([r]); return release(f) }
    expect(await held(rule("w-glob", { tool: "write", pathGlob: "**/.env" }, "deny"), write)).toBe(false)
    expect(await held(rule("s-argv", { tool: "shell", argv: ["^rm$"] }, "deny"), ls)).toBe(false)
    expect(await held(rule("s-glob", { tool: "shell", pathGlob: "**/.env" }, "deny"), ls)).toBe(false)
    expect(await held(rule("Bash", { tool: "Bash" }, "deny"), ls)).toBe(false)
    expect(await held(rule("bash", { tool: "bash" }, "deny"), ls)).toBe(false)
    expect(await held(rule("e-write", { tool: "edit" }, "deny"), write)).toBe(false)
    expect(await held(rule("e-patch", { tool: "edit" }, "deny"), patch)).toBe(false)
    expect(await held(rule("bad-re", { tool: "shell", command: "(" }, "deny"), ls)).toBe(false)
    expect(await held(rule("empty", {}, "deny"), ls)).toBe(false)
  })

  it("a rule surely beside the point leaves the call released: another tool, a command that is read and does not match", async () => {
    const release = await start(["shell", "write", "edit"])
    hooks([rule("fetch", { tool: "WebFetch" }, "deny"), rule("rm", { tool: "Bash", command: "^rm " }, "deny"), rule("sed", { tool: "shell", command: "^sed" }, "deny")])
    expect(await release(frame("shell", { command: "ls -la" }))).toBe(true)
    expect(await release(frame("write", { filePath: "/tmp/a" }))).toBe(true)
  })

  it("a hooks.json that is a folder (EISDIR), or sits under a file (ENOTDIR), cannot be read: the question is kept", async () => {
    const release = await start(["shell", "webfetch"])
    mkdirSync(join(tmp, ".agentproto", "hooks.json"), { recursive: true })
    expect(await release(frame("shell", { command: "ls" }))).toBe(false)
    rmSync(join(tmp, ".agentproto"), { recursive: true, force: true })
    writeFileSync(join(tmp, ".agentproto"), "x")
    expect(await release(frame("shell", { command: "ls" }))).toBe(false)
  })

  it("a session folder that is not known holds", async () => {
    await start(["shell", "webfetch"])
    const reader = daemonRulesReader({ registry, findApprovalForCall: () => undefined, stateDir: join(tmp, "state"), configPath: join(tmp, "none.json"), log: () => {} })
    const noFolder = releaseFor(installedCallGate()!, "acp_nl_x", "opencode", reader, () => ["shell"], () => undefined)
    expect(await noFolder(frame("shell", { command: "ls" }))).toBe(false)
    const empty = releaseFor(installedCallGate()!, "acp_nl_x", "opencode", reader, () => ["shell"], () => "")
    expect(await empty(frame("shell", { command: "ls" }))).toBe(false)
  })

  it("`apply_patch` is the family of the `write` and `edit` lines, read from the same table", async () => {
    const edit = await start(["edit"])
    expect(await edit(frame("apply_patch", { patchText: "*** Begin Patch" }))).toBe(true)
    calls.length = 0
    const shellOnly = await start(["shell"])
    expect(await shellOnly(frame("apply_patch", { patchText: "*** Begin Patch" }))).toBe(false)
    hooks([rule("no-patch", { tool: "apply_patch" }, "deny")])
    expect(await edit(frame("apply_patch", { patchText: "*** Begin Patch" }))).toBe(false)
  })

  it("a session not held gets no release", async () => {
    rules = sealed({ agents: { drafter: { rules: { [`${H}shell`]: RM } } } })
    report = { written: ["shell"], releasable: ["shell"], keptDeny: [], unknownKeys: [], agents: [] }
    await launch({ operator: "operator:drafter" })
    expect(calls[0]).not.toHaveProperty("holdRelease")
  })
})
