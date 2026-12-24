/**
 * The fiche of the native lines in `session_capabilities`, and the one sentence a session says when it starts: what the harness was
 * told, which rules apply only when it asks, and `linesStale` read from the rules as they are now. Real wrapper, real reader of the
 * registry's rows, real `spawnAgentSession` / `restartAgentSession`; only the rules are given as input.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { installCallGate } from "../call-gate/installed.js"
import { createCallGate, type LoadedRules } from "../call-gate/gate.js"
import { daemonRulesReader } from "../call-gate/daemon.js"
import { installNativeLines, installedNativeLines } from "../native-lines/installed.js"
import { appliedLinesOf, recordAppliedLines, resetAppliedLines, appliedWithoutLines } from "../native-lines/applied.js"
import { nativeLinesView } from "../native-lines/view.js"
import { nativeLinesNotes } from "../native-lines/notes.js"
import { sessionCapabilitiesBody } from "../../sessions/capabilities-lines.js"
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
const NONE: RulesInput = { sealed: { state: "absent" }, unsealed: { state: "absent" } }
const H = "harness:claude-code/"

let tmp: string
let registry: SessionsRegistry
let rules: RulesInput | "unreadable"
let sealMissing = false
let logged: string[]
let calls: Array<Record<string, any>>

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "native-lines-launch-"))
  registry = createSessionsRegistry({ persist: false })
  logged = []
  calls = []
  sealMissing = false
  resetAppliedLines()
  const real = daemonRulesReader({ registry, findApprovalForCall: () => undefined, stateDir: join(tmp, "state"), configPath: join(tmp, "none.json"), log: () => {} })
  const reader = { ...real, loadRules: async (): Promise<LoadedRules | "unreadable"> => (rules === "unreadable" ? "unreadable" : { input: rules, sealMissing }) }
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

const installedReader = () => installedNativeLines()!

const SAYS = "native lines: "
const NOT_COMPUTED = "it started without its rules: they could not be turned into lines, so the harness applies none of them and the daemon judges nothing through them; a restart computes them again"
const NOT_COMPUTED_HELD = "it started without its rules turned into lines: the harness applies none of them, only the operator's permissionHold holds what it asks; a restart computes them again"
const asked = (warnings: string[] | undefined): string[] => (warnings ?? []).filter(w => w.startsWith(SAYS))
const view = async (id: string) => (await nativeLinesView(id)).nativeLines

describe("a session started with no rule, then a rule written", () => {
  it("a rule with a line is a tightening the harness does not apply yet", async () => {
    rules = NONE
    const out = await launch({ operator: "operator:drafter" })
    expect(await view(out.descriptor.id)).toBeUndefined()
    rules = sealed({ agents: { drafter: { rules: { [`${H}Bash(rm *)`]: RM } } } })
    expect(await view(out.descriptor.id)).toMatchObject({ linesStale: true, lines: [], heldBy: "none", notYetApplied: ["Bash(rm *)"], retentionNotYetApplied: true })
  })

  it("a rule no line can spell, written after the start, says the hold is not applied yet; removed again, nothing is said", async () => {
    rules = NONE
    const out = await launch({ operator: "operator:drafter" })
    rules = sealed({ agents: { drafter: { rules: { "category:money": RM } } } })
    const then = await view(out.descriptor.id)
    expect(then).toMatchObject({ linesStale: true, retentionNotYetApplied: true })
    expect(then?.notYetApplied).toBeUndefined()
    rules = NONE
    expect(await view(out.descriptor.id)).toBeUndefined()
  })

  it("the opposite: a session that holds for a rule later removed has a look nothing needs, said as harmless", async () => {
    rules = sealed({ agents: { drafter: { rules: { "category:money": RM } } } })
    const out = await launch({ operator: "operator:drafter" })
    expect(await view(out.descriptor.id)).toMatchObject({ heldBy: "rules", linesStale: false, lines: [] })
    rules = NONE
    expect(await view(out.descriptor.id)).toMatchObject({ linesStale: true, retentionNoLongerNeeded: true })
  })
})

describe("the lines a session started with", () => {
  it("shows the lines and the rules that apply only when the harness asks", async () => {
    rules = sealed({ agents: { drafter: { rules: { [`${H}Write`]: RM, "category:money": RM } } } })
    const out = await launch({ operator: "operator:drafter" })
    const v = await view(out.descriptor.id)
    expect(v).toMatchObject({ lines: ["Write"], heldBy: "rules", linesStale: false })
    expect(v?.onlyIfAsked.map(o => o.reason)).toEqual(["category_pattern"])
  })

  it("two computations with nothing changed are never stale: the launch's identity at the first, the row at the second, in any order of lines", async () => {
    rules = sealed({ agents: { boss: { rules: { [`${H}Write`]: RM, [`${H}Bash(rm *)`]: RM, [`${H}Edit`]: RM } }, drafter: { rules: { [`${H}Read`]: RM } } } })
    const parent = registry.spawnAgent({ workspaceSlug: "default", cwd: tmp, agentSession: fakeSession(), adapterSlug: "claude-code", operator: "operator:boss", operatorProved: true })
    const out = await launch({ operator: "operator:drafter", parentSessionId: parent.id })
    const v = await view(out.descriptor.id)
    expect(v?.lines.length).toBeGreaterThan(1)
    expect(v).toMatchObject({ linesStale: false })
    expect(v?.notYetApplied).toBeUndefined()
    expect(v?.noLongerNeeded).toBeUndefined()
    // The same lines in another order are the same lines.
    const was = appliedLinesOf(out.descriptor.id)!
    recordAppliedLines(out.descriptor.id, { ...was, lines: [...was.lines].reverse() })
    expect(await view(out.descriptor.id)).toMatchObject({ linesStale: false })
  })

  it("a rule removed after the start is a loosening: stale, harmless, the line named", async () => {
    rules = sealed({ agents: { drafter: { rules: { [`${H}Write`]: RM, [`${H}Bash(rm *)`]: RM } } } })
    const out = await launch({ operator: "operator:drafter" })
    rules = sealed({ agents: { drafter: { rules: { [`${H}Write`]: RM } } } })
    const v = await view(out.descriptor.id)
    expect(v).toMatchObject({ linesStale: true, noLongerNeeded: ["Bash(rm *)"] })
    expect(v?.notYetApplied).toBeUndefined()
  })

  it("under the operator's permissionHold it says who holds, and a later rule is not called a missing look", async () => {
    rules = NONE
    const out = await launch({ operator: "operator:drafter", permissionHold: true })
    rules = sealed({ agents: { drafter: { rules: { "category:money": RM } } } })
    expect(await view(out.descriptor.id)).toBeUndefined()
  })
})

describe("rules that cannot be read", () => {
  it("unreadable now: no claim about staleness, and a note says why, never `*` as a tightening", async () => {
    rules = sealed({ agents: { drafter: { rules: { [`${H}Write`]: RM } } } })
    const out = await launch({ operator: "operator:drafter" })
    rules = "unreadable"
    const v = await view(out.descriptor.id)
    expect(v).toMatchObject({ linesStale: false, lines: ["Write"] })
    expect(v?.notYetApplied).toBeUndefined()
    expect(v?.note).toMatch(/could not be read now/)
  })

  it("rules read at the start but nothing to read them now: the same note, nothing claimed", async () => {
    rules = sealed({ agents: { drafter: { rules: { [`${H}Write`]: RM } } } })
    const out = await launch({ operator: "operator:drafter" })
    installNativeLines(undefined)
    const v = await view(out.descriptor.id)
    expect(v).toMatchObject({ linesStale: false, lines: ["Write"] })
    expect(v?.note).toBe("the rules cannot be read now: nothing is said about whether its lines are current")
  })

  it("the seal missing now: the same", async () => {
    rules = sealed({ agents: { drafter: { rules: { [`${H}Write`]: RM } } } })
    const out = await launch({ operator: "operator:drafter" })
    sealMissing = true
    const v = await view(out.descriptor.id)
    expect(v).toMatchObject({ linesStale: false })
    expect(v?.note).toMatch(/seal of the rules is missing now/)
  })

  it("started unreadable: the fiche has its note and makes no claim either", async () => {
    rules = "unreadable"
    const out = await launch({ operator: "operator:drafter" })
    rules = sealed({ agents: { drafter: { rules: { [`${H}Write`]: RM } } } })
    const v = await view(out.descriptor.id)
    expect(v).toMatchObject({ lines: ["*"], linesStale: false })
    expect(v).toMatchObject({ rulesAtStart: "unreadable" })
    expect(v?.note).toBe("its rules could not be read at the start: the harness asks about every tool call and the daemon judges each question; nothing is said about whether its lines are current")
  })
})

describe("what a start records", () => {
  it("a failed start leaves the previous fiche as it was", async () => {
    rules = sealed({ agents: { drafter: { rules: { [`${H}Write`]: RM } } } })
    const out = await launch({ operator: "operator:drafter" })
    const before = appliedLinesOf(out.descriptor.id)
    const failing: AgentAdapterResolver = async () => ({ async startSession() { throw new Error("no start") }, commandPreview: "x" })
    const a = await withNativeLines(failing, () => {})("claude-code")
    await expect(a!.startSession({ cwd: tmp, env: { AGENTPROTO_SESSION_ID: out.descriptor.id } } as never)).rejects.toThrow("no start")
    expect(appliedLinesOf(out.descriptor.id)).toBe(before)
  })

  it("a start whose lines could not be computed is recorded with its note", async () => {
    rules = sealed({ agents: { drafter: { rules: { [`${H}Write`]: RM } } } })
    const real = installedReader()
    installNativeLines({ ...real, loadRules: async () => { throw new Error("boom") } })
    const a = await withNativeLines(resolver, line => logged.push(line))("claude-code")
    await a!.startSession({ cwd: tmp, launchIdentity: {}, env: { AGENTPROTO_SESSION_ID: "sess_calc" } } as never)
    expect(appliedLinesOf("sess_calc")).toMatchObject({ lines: [], rules: "not-computed", heldBy: "none" })
    const v = await view("sess_calc")
    expect(v).toMatchObject({ rulesAtStart: "not-computed", heldBy: "none", linesStale: false })
    expect(v?.note).toBe(`${NOT_COMPUTED}; nothing is said about whether its lines are current`)
  })
})

describe("the sentence a session says when it starts", () => {
  it("nothing to say for a session no rule touches, nor for one whose rules are all lines", async () => {
    rules = NONE
    const a = await launch({ operator: "operator:drafter" })
    expect((a.warnings ?? []).filter(w => w.startsWith("native lines"))).toEqual([])
    rules = sealed({ agents: { drafter: { rules: { [`${H}Write`]: RM } } } })
    const b = await launch({ operator: "operator:drafter" })
    expect((b.warnings ?? []).filter(w => w.startsWith("native lines"))).toEqual([])
  })

  it("a rule no line can spell is named in one sentence, with its reason, in the launch's warnings and on the session's events", async () => {
    rules = sealed({ agents: { drafter: { rules: { "category:money": RM } } } })
    const emit = vi.spyOn(registry, "emitHarnessWarning")
    const out = await launch({ operator: "operator:drafter" })
    const said = (out.warnings ?? []).filter(w => w.startsWith("native lines"))
    expect(said).toHaveLength(1)
    expect(said[0]).toMatch(/category_pattern/)
    expect(said[0]).toMatch(/a deny among them is not applied when it does not ask/)
    expect(said[0]!.length).toBeLessThan(400)
    expect(emit).toHaveBeenCalledWith(out.descriptor.id, said, undefined)
  })

  it("a restart says it again for the new session", async () => {
    rules = sealed({ agents: { drafter: { rules: { "category:money": RM } } } })
    const first = await launch({ operator: "operator:drafter" })
    const emit = vi.spyOn(registry, "emitHarnessWarning")
    const restarted = await restartAgentSession(registry, withNativeLines(resolver, line => logged.push(line)), first.descriptor, { forceAgentResume: true })
    expect(emit.mock.calls.some(([id, ws]) => id === restarted.desc.id && ws.some(w => w.startsWith("native lines")))).toBe(true)
  })

  it("the reason deny_not_applied is in the sentence, and the names are capped", () => {
    const u = (n: number, reason: string) => ({ ruleId: `r${n}`, pattern: "p", reason: reason as never, onlyIfAsked: true })
    recordAppliedLines("sess_many", { lines: [], heldBy: "none", unspelled: [u(1, "deny_not_applied"), u(2, "category_pattern"), u(3, "ask_not_applied"), u(4, "category_pattern"), u(5, "category_pattern")], rules: "read", at: "now" })
    const [sentence] = nativeLinesNotes("sess_many")
    expect(sentence).toMatch(/deny_not_applied/)
    expect(sentence).toMatch(/r1, r2, r3, \+2 more/)
    recordAppliedLines("sess_calc", appliedWithoutLines(false))
    expect(nativeLinesNotes("sess_calc")).toEqual([`${SAYS}${NOT_COMPUTED}.`])
  })
})

describe("what a start says of how its rules were known, in the exact words", () => {
  const failingReader = () => installNativeLines({ ...installedReader(), loadRules: async () => { throw new Error("boom") } })

  it("rules that could not be read: the harness asks about everything and the daemon judges each question", async () => {
    rules = "unreadable"
    const out = await launch({ operator: "operator:drafter" })
    expect(asked(out.warnings)).toEqual([`${SAYS}its rules could not be read at the start: the harness asks about every tool call and the daemon judges each question.`])
  })

  it("the seal missing: the same, said with its own cause", async () => {
    rules = sealed({ agents: { drafter: { rules: { [`${H}Write`]: RM } } } })
    sealMissing = true
    const out = await launch({ operator: "operator:drafter" })
    expect(asked(out.warnings)).toEqual([`${SAYS}the seal of its rules was missing at the start: the harness asks about every tool call and the daemon judges each question.`])
  })

  it("rules that could not be read, under the operator's permissionHold: the hold is said", async () => {
    rules = "unreadable"
    const out = await launch({ operator: "operator:drafter", permissionHold: true })
    expect(asked(out.warnings)).toEqual([`${SAYS}its rules could not be read at the start: the harness asks about every tool call and the daemon judges each question (the operator's permissionHold holds them all).`])
  })

  it("a computation that threw: the session started WITHOUT its rules, nothing of them reaches the harness, a restart computes them again", async () => {
    failingReader()
    const out = await launch({ operator: "operator:drafter" })
    expect(asked(out.warnings)).toEqual([`${SAYS}${NOT_COMPUTED}.`])
    expect(asked(out.warnings)[0]).not.toMatch(/asks the daemon about every tool call|asks about every tool call/)
    expect(await view(out.descriptor.id)).toMatchObject({ rulesAtStart: "not-computed", heldBy: "none" })
  })

  it("a computation that threw, under the operator's permissionHold: only the hold holds, and it is said", async () => {
    failingReader()
    const out = await launch({ operator: "operator:drafter", permissionHold: true })
    expect(asked(out.warnings)).toEqual([`${SAYS}${NOT_COMPUTED_HELD}.`])
    expect(await view(out.descriptor.id)).toMatchObject({ rulesAtStart: "not-computed", heldBy: "operator" })
  })

  it("the fiche tells the two apart: `unreadable` has its lines, `not-computed` has none", async () => {
    rules = "unreadable"
    const a = await launch({ operator: "operator:drafter" })
    expect(await view(a.descriptor.id)).toMatchObject({ rulesAtStart: "unreadable", lines: ["*"] })
    failingReader()
    const b = await launch({ operator: "operator:drafter" })
    expect(await view(b.descriptor.id)).toMatchObject({ rulesAtStart: "not-computed", lines: [] })
  })
})

describe("the capabilities body", () => {
  it("carries the fiche, and nothing for a session without one", async () => {
    rules = sealed({ agents: { drafter: { rules: { [`${H}Write`]: RM } } } })
    const out = await launch({ operator: "operator:drafter" })
    const body = await sessionCapabilitiesBody(registry.get(out.descriptor.id)!, 0)
    expect(body.nativeLines?.lines).toEqual(["Write"])
    const bare = await sessionCapabilitiesBody({ ...out.descriptor, id: "sess_never_started" }, 0)
    expect(bare.nativeLines).toBeUndefined()
  })
})
