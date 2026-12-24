import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

// A trace would be an audit line: the mock counts them, and the file system is compared before and after.
const audited = vi.hoisted(() => ({ n: 0 }))
vi.mock("@agentproto/governance-engine", () => ({ recordAuditEvent: async () => { audited.n += 1 } }))
// The seal is read through this wrapper: one read per answer is counted, the real one is used.
const sealReads = vi.hoisted(() => ({ n: 0 }))
vi.mock("../approvals/rules/seal.js", async importActual => {
  const actual = await importActual<typeof import("../approvals/rules/seal.js")>()
  return { ...actual, readRulesSeal: (...a: Parameters<typeof actual.readRulesSeal>) => { sealReads.n += 1; return actual.readRulesSeal(...a) } }
})
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"

import { registerPermissionsTools } from "../permissions/permissions-tools.js"
import { parseRulesBlock } from "../approvals/rules/parse.js"
import { agentChainOf } from "../approvals/rules/explain.js"
import { createCallGate } from "../approvals/call-gate/gate.js"
import { previewDecisionOf } from "../approvals/rules/view.js"
import { createDaemonCallGate } from "../approvals/call-gate/daemon.js"
import { hashRulesBlock } from "../approvals/rules/seal.js"
import type { RulesInput } from "../approvals/rules/types.js"
import type { SealRead } from "../approvals/rules/seal.js"
import { installCallGate } from "../approvals/call-gate/installed.js"
import type { SessionsRegistry } from "../sessions/sessions.js"

type Handler = (input: Record<string, unknown>) => Promise<{ content: Array<{ text: string }>; isError?: boolean }>
const RM = (who: string[]) => ({ decision: "deny", exception: who })

const block = {
  defaults: { "*": "ask", approver: ["owner"], rules: { "app:crm/read_*": "allow", "app:crm/wipe": { decision: "deny", exception: "none" }, "category:money": "ask" } },
  groups: { people: { extends: "defaults", rules: { "app:crm/send_mail": "ask" } } },
  agents: {
    lead: { extends: "group:people", rules: { "app:crm/send_mail": "deny", "app:crm/read_all": "allow", "agentproto/*": "ask" } },
    drafter: { rules: { "app:crm/send_mail": { decision: "deny", exception: ["owner"] }, "app:crm/*": "allow" } },
    closer: { "*": "deny", rules: { "app:crm/read_x": "allow" } },
  },
}
const sealed: RulesInput = { sealed: parseRulesBlock(block), unsealed: { state: "absent" } }
const seal: SealRead = { kind: "ok", seal: { block, hash: "h", author: "owner", channel: "web_click", sealedAt: "2026-12-20T10:00:00.000Z" } }

const rows: Record<string, unknown> = {
  lead: { id: "lead", operator: "operator:lead", operatorProved: true, cwd: "/x" },
  drafter: { id: "drafter", operator: "operator:drafter", operatorProved: true, cwd: "/x" },
  closer: { id: "closer", operator: "operator:closer", operatorProved: true, cwd: "/x" },
  nobody: { id: "nobody", operator: "operator:stranger", operatorProved: true, cwd: "/x" },
  kid: { id: "kid", operator: "operator:drafter", operatorProved: true, parentSessionId: "lead", cwd: "/x" },
}
const registry = { get: (id: string) => rows[id] } as unknown as SessionsRegistry

function tool(over: Record<string, unknown> = {}, rules: RulesInput = sealed): Handler {
  let handler: Handler | undefined
  const server = { tool: (name: string, _d: string, _s: unknown, h: Handler) => { if (name === "permissions_explain") handler = h } } as unknown as McpServer
  registerPermissionsTools(server, { registry, rulesInput: () => rules, rulesSeal: () => seal, ...over })
  return handler!
}
const call = async (h: Handler, input: Record<string, unknown>) => JSON.parse((await h(input)).content[0]!.text) as Record<string, any>

let home: string
const listing = (dir: string): string[] => (existsSync(dir) ? readdirSync(dir, { recursive: true }).map(String).sort() : [])
beforeEach(() => { home = mkdtempSync(join(tmpdir(), "rules-view-")); audited.n = 0 })
afterEach(() => { installCallGate(undefined); rmSync(home, { recursive: true, force: true }) })

describe("the rules view", () => {
  it("one row per sealed rule: layer, target, verdict, responders, exception; the seal's author and date; per rule 'unknown'", async () => {
    const body = await call(tool(), { rules: true })
    expect(body.ok).toBe(true)
    expect(body.provenance).toMatchObject({ state: "sealed", author: "owner", channel: "web_click", sealedAt: "2026-12-20T10:00:00.000Z", perRule: "unknown" })
    const send = body.rules.find((r: any) => r.id === "lead:app:crm/send_mail")
    expect(send).toMatchObject({ layer: { name: "lead", kind: "agent" }, target: "app:crm/send_mail", verdict: "deny", author: "unknown", writtenAt: "unknown", understood: true })
    expect(body.rules.find((r: any) => r.id === "defaults:app:crm/wipe")).toMatchObject({ verdict: "deny", exception: "none" })
    expect(body.rules.find((r: any) => r.id === "drafter:app:crm/send_mail").exception).toEqual([{ who: "owner" }])
    expect(body.layers.find((l: any) => l.name === "closer")).toMatchObject({ star: "deny" })
    expect(body.rules).toHaveLength(Object.values(block.agents).reduce((n, a) => n + Object.keys(a.rules).length, 0) + 3 + 1)
    expect(JSON.stringify(body)).not.toMatch(/token|secret/i)
  })
  it("a rule written by hand outside the seal is shown apart, with the effect it really has", async () => {
    const hand = { agents: { lead: { rules: { "app:crm/read_all": "allow", "app:crm/send_mail": "deny", "app:crm/list": "ask", "*": "deny" } } } }
    const body = await call(tool({}, { sealed: parseRulesBlock(block), unsealed: parseRulesBlock(hand), reports: [{ code: "unsealed_change", message: "differs" }] }), { rules: true })
    expect(body.handWritten.state).toBe("rules")
    const by = Object.fromEntries(body.handWritten.rules.map((r: any) => [r.id, r.effect]))
    expect(by["lead:app:crm/read_all"]).toMatch(/never lets a call through/)
    expect(by["lead:app:crm/send_mail"]).toMatch(/refuses/)
    expect(by["lead:app:crm/list"]).toMatch(/asks the owner/)
    expect(by["lead:*"]).toMatch(/not read/)
    expect(body.rules.some((r: any) => r.id === "lead:app:crm/list")).toBe(false)
    expect(body.reports).toEqual([{ code: "unsealed_change", message: "differs" }])
  })
  it("no seal and rules in the configuration: nothing sealed, the hand-written ones apart", async () => {
    const body = await call(tool({}, { sealed: { state: "absent" }, unsealed: parseRulesBlock(block) }), { rules: true })
    expect(body.rules).toEqual([])
  })
})

describe("who may read it", () => {
  it("a session may not read the rules of every agent", async () => {
    const body = await call(tool({ callerSessionId: "lead" }), { rules: true })
    expect(body).toMatchObject({ ok: false, error: "forbidden_rules_view" })
  })
  it("an app call (a token, no session) is not the operator: the view and the preview are refused", async () => {
    const h = tool({ appCallToken: "apct_x" })
    expect(await call(h, { rules: true })).toMatchObject({ ok: false, error: "forbidden_app_caller" })
    expect(await call(h, { target: "app:crm/read_all", agent: "lead" })).toMatchObject({ ok: false, error: "forbidden_app_caller" })
  })
  it("an app call that descends from a session keeps that session's limits: its own agent only, never the view", async () => {
    const h = tool({ appCallToken: "apct_x", callerSessionId: "lead" })
    expect(await call(h, { rules: true })).toMatchObject({ ok: false, error: "forbidden_rules_view" })
    expect(await call(h, { target: "app:crm/read_all", agent: "drafter" })).toMatchObject({ ok: false, error: "forbidden_agent" })
    expect((await call(h, { target: "app:crm/read_all", agent: "lead" })).ok).toBe(true)
  })
  it("a session that names another agent is refused; naming its own is served", async () => {
    const h = tool({ callerSessionId: "drafter" })
    expect(await call(h, { target: "app:crm/read_all", agent: "operator:lead" })).toMatchObject({ ok: false, error: "forbidden_agent" })
    expect((await call(h, { target: "app:crm/read_all", agent: "operator:drafter" })).ok).toBe(true)
  })
  it("`agent` needs a target, not an `asSessionId`, and a real agent name", async () => {
    const h = tool()
    expect(await call(h, { agent: "lead" })).toMatchObject({ error: "invalid_input" })
    expect(await call(h, { target: "x", agent: "lead", asSessionId: "lead" })).toMatchObject({ error: "invalid_input" })
    expect(await call(h, { target: "x", agent: "Not A Name!" })).toMatchObject({ error: "invalid_agent" })
  })
})

describe("the preview by agent name gives the verdict of the gate", () => {
  const agents = ["lead", "drafter", "closer", "stranger"]
  const tools: Array<{ target: string; extra?: Record<string, unknown> }> = [
    { target: "app:crm/read_all" }, { target: "app:crm/read_x" }, { target: "app:crm/send_mail" }, { target: "app:crm/wipe" },
    { target: "app:crm/other" }, { target: "agentproto/session_list" }, { target: "agentproto/agent_kill" },
    { target: "app:bank/pay", extra: { category: "money" } }, { target: "app:zzz/none" },
  ]
  it("same verdict as the gate for every agent x tool of the table (allow, ask, deny, prefix, `*`, exception, no rule)", async () => {
    const h = tool()
    const gate = createCallGate({
      loadRules: async () => ({ input: sealed, sealMissing: false }),
      chainOf: id => agentChainOf(id, i => rows[i] as never),
      attestedOperatorOf: () => undefined,
      findApprovalForCall: () => undefined,
    })
    const sessionOf = (agent: string) => (agent === "stranger" ? "nobody" : agent)
    const seen = new Set<string>()
    for (const agent of agents) {
      for (const t of tools) {
        const preview = await call(h, { target: t.target, agent, ...(t.extra ?? {}) })
        const real = await gate.check({ site: "daemon", target: t.target, payload: null, sessionId: sessionOf(agent), ...(t.extra?.category ? { category: String(t.extra.category), categoryVerified: false } : {}) })
        expect(preview.preview.decision, `${agent} ${t.target}`).toEqual(previewDecisionOf(real))
        seen.add(preview.preview.decision.kind + (preview.preview.decision.fromDefaults ? ":defaults" : ""))
      }
    }
    // the table really covers the outcomes, not only one
    expect([...seen].sort()).toEqual(expect.arrayContaining(["ask", "pass", "refuse"]))
  })
  it("an agent the rules do not know gets the common verdict, said to have no rule of its own", async () => {
    const body = await call(tool(), { target: "app:crm/read_all", agent: "ghost" })
    expect(body.preview).toMatchObject({ agent: "operator:ghost", noOwnRule: true, decision: { kind: "pass" } })
    expect(body.preview.note).toMatch(/no rule of its own/)
    const own = await call(tool(), { target: "app:crm/read_all", agent: "lead" })
    expect(own.preview.noOwnRule).toBe(false)
    expect(own.preview.note).toBeUndefined()
  })
  it("says in words that the agent is read as proved and what a real session decides", async () => {
    const body = await call(tool(), { target: "app:crm/read_all", agent: "drafter" })
    expect(body.preview.assumed.join(" ")).toMatch(/PROVED.*no effect/)
    expect(body.preview.notForeseen.join(" ")).toMatch(/launchers.*refusals.*scope/s)
  })
  it("agent name forms: `drafter`, `operator:drafter`, a workspace form", async () => {
    const a = await call(tool(), { target: "app:crm/send_mail", agent: "drafter" })
    const b = await call(tool(), { target: "app:crm/send_mail", agent: "operator:drafter" })
    expect(a.preview).toEqual(b.preview)
  })
})

/** Real files in a temp folder: the configuration, the seal, the journal, the way the daemon's gate reads them. */
function files(over: { config?: unknown | "garbage"; seal?: "ok" | "corrupt" | "absent"; journal?: boolean; marker?: boolean } = {}) {
  const state = join(home, "state"); const config = join(home, "config.json")
  mkdirSync(join(state, "audit"), { recursive: true })
  if (over.config === "garbage") writeFileSync(config, "{ not json")
  else if (over.config !== undefined) writeFileSync(config, JSON.stringify(over.config))
  const seal = over.seal ?? "ok"
  if (seal !== "absent") writeFileSync(join(state, "rules-seal.json"), JSON.stringify({ block, hash: seal === "ok" ? hashRulesBlock(block) : "deadbeef", author: "owner", channel: "web_click", sealedAt: "2026-12-20T10:00:00.000Z" }))
  if (over.journal) writeFileSync(join(state, "audit", "audit-log.jsonl"), JSON.stringify({ action: "approval.rule_changed" }) + "\n")
  if (over.marker) writeFileSync(join(state, "rules-apply.json"), JSON.stringify({ hash: hashRulesBlock(block), block, copyHash: "old" }))
  return { state, config }
}

describe("the preview reads the rules' state the way the daemon's gate does (real files)", () => {
  const cases: Array<[string, Parameters<typeof files>[0]]> = [
    ["sealed, configuration the same", { config: { approvals: { rules: block } }, seal: "ok" }],
    ["a corrupt seal", { config: { approvals: { rules: block } }, seal: "corrupt" }],
    ["no seal file but the journal keeps the trace of sealed rules", { config: { approvals: { rules: block } }, seal: "absent", journal: true }],
    ["an unreadable configuration", { config: "garbage", seal: "ok" }],
    ["no rules at all", { seal: "absent" }],
    ["rules in the configuration, never sealed", { config: { approvals: { rules: block } }, seal: "absent" }],
  ]
  const agents = ["lead", "drafter", "ghost"]
  const targets = ["app:crm/read_all", "app:crm/send_mail", "app:crm/wipe", "app:crm/other"]
  for (const [name, setup] of cases) {
    it(`${name}: the preview is the verdict of the gate for every agent x tool`, async () => {
      const { state, config } = files(setup)
      const gate = createDaemonCallGate({ registry: { get: id => rows[id] as never }, findApprovalForCall: () => undefined, stateDir: state, configPath: config, log: () => {} })
      const h = tool({ rulesInput: undefined, configPath: config, stateDir: state })
      for (const agent of agents) {
        for (const target of targets) {
          const preview = await call(h, { target, agent })
          const real = await gate.check({ site: "daemon", target, payload: null, sessionId: agent === "ghost" ? "nobody" : agent })
          expect(preview.preview.decision, `${agent} ${target}`).toEqual(previewDecisionOf(real))
        }
      }
    })
  }
  it("the cases above are not all `pass`: a corrupt seal, a vanished seal and an unreadable configuration ask the owner", async () => {
    for (const setup of [{ config: { approvals: { rules: block } }, seal: "corrupt" }, { seal: "absent", journal: true, config: { approvals: { rules: block } } }, { config: "garbage", seal: "ok" }] as const) {
      rmSync(home, { recursive: true, force: true }); mkdirSync(home, { recursive: true })
      const { state, config } = files(setup)
      const body = await call(tool({ rulesInput: undefined, configPath: config, stateDir: state }), { target: "app:crm/read_all", agent: "drafter" })
      expect(body.preview.decision.kind, JSON.stringify(setup)).toBe("ask")
    }
  })
  it("the rules view says it in words: unreadable configuration, vanished seal", async () => {
    const a = files({ config: "garbage" })
    const view = await call(tool({ rulesInput: undefined, configPath: a.config, stateDir: a.state, rulesSeal: undefined }), { rules: true })
    expect(view.state).toMatchObject({ configuration: "unreadable", sealMissing: false })
    expect(view.state.words.join(" ")).toMatch(/configuration cannot be read/)
    rmSync(home, { recursive: true, force: true }); mkdirSync(home, { recursive: true })
    const b = files({ config: { approvals: { rules: block } }, seal: "corrupt" })
    const view2 = await call(tool({ rulesInput: undefined, configPath: b.config, stateDir: b.state, rulesSeal: undefined }), { rules: true })
    expect(view2.state).toMatchObject({ configuration: "readable", sealMissing: true })
    expect(view2.state.words.join(" ")).toMatch(/seal is gone/)
    expect(view2.provenance.state).toBe("corrupt")
  })
})

describe("the preview and the view leave no trace", () => {
  it("nothing is written in the real folders, even with a rules write left half done; no audit line; the registry is untouched", async () => {
    const { state, config } = files({ config: { approvals: { rules: { defaults: { "*": "ask" } } } }, seal: "ok", journal: true, marker: true })
    const snapshot = (): Record<string, string> => Object.fromEntries(listing(home).map(f => { const p = join(home, f); try { return [f, readFileSync(p, "utf8")] } catch { return [f, "<dir>"] } }))
    const before = snapshot()
    expect(Object.keys(before)).toEqual(expect.arrayContaining(["config.json", "state/rules-apply.json", "state/rules-seal.json"]))
    const touched: string[] = []
    const watched = new Proxy(registry, { get: (t, k) => { touched.push(String(k)); return (t as never)[k] } }) as SessionsRegistry
    const h = tool({ registry: watched, rulesInput: undefined, configPath: config, stateDir: state, rulesSeal: undefined })
    for (const t of ["app:crm/send_mail", "app:crm/wipe", "app:crm/read_all", "app:crm/other"]) {
      for (const agent of ["lead", "drafter", "ghost"]) await call(h, { target: t, agent })
    }
    await call(h, { rules: true })
    expect(audited.n).toBe(0)
    expect(snapshot()).toEqual(before)
    expect(touched.filter(k => k !== "get")).toEqual([])
  })
  it("the daemon's gate, by contrast, does finish that half-done write when it reads: the preview is not that gate", async () => {
    const { state, config } = files({ config: { approvals: { rules: { defaults: { "*": "ask" } } } }, seal: "ok", marker: true })
    writeFileSync(config, JSON.stringify({ approvals: { rules: block } }))
    const gate = createDaemonCallGate({ registry: { get: id => rows[id] as never }, findApprovalForCall: () => undefined, stateDir: state, configPath: config, log: () => {} })
    await gate.check({ site: "daemon", target: "app:crm/read_all", payload: null, sessionId: "lead" })
    expect(existsSync(join(state, "rules-apply.json"))).toBe(false)
  })
  it("the daemon's own gate is never reached: no report to its journal, no approval looked for, none used, no refusal looked up", async () => {
    const seen = { report: 0, approval: 0, refusal: 0, consume: 0, load: 0 }
    installCallGate(createCallGate({
      loadRules: async () => { seen.load += 1; return { input: sealed, sealMissing: false } },
      chainOf: () => ({ agent: {}, launchers: [] }), attestedOperatorOf: () => undefined,
      findApprovalForCall: () => { seen.approval += 1; return undefined },
      findRefusal: () => { seen.refusal += 1; return undefined },
      consume: () => { seen.consume += 1 },
      onReport: () => { seen.report += 1 },
    }))
    const withReports: RulesInput = { ...sealed, reports: [{ code: "unsealed_change", message: "differs" }] }
    const h = tool({}, withReports)
    for (const t of ["app:crm/send_mail", "app:crm/read_all", "app:crm/other"]) await call(h, { target: t, agent: "drafter" })
    await call(h, { rules: true })
    expect(seen).toEqual({ report: 0, approval: 0, refusal: 0, consume: 0, load: 0 })
  })
  it("the gate it asks has no journal, no counter and no engine: a refusal is not remembered for an exception", async () => {
    // an exception can only be opened from a remembered refusal; the preview's gate never hands out an id
    const body = await call(tool(), { target: "app:crm/send_mail", agent: "drafter" })
    expect(body.preview.decision).toMatchObject({ kind: "refuse", code: "rule_denied" })
    expect(JSON.stringify(body)).not.toMatch(/ref_[0-9a-f]{8}|operationId|"request"/)
  })
})

describe("the notes of the session explanation are the ones of the preview", () => {
  it("an answer tool, a created tool and a given category carry their note, from the same code", async () => {
    const h = tool()
    for (const target of ["agentproto/approval_request", "agentproto/permissions_respond"]) {
      const viaAgent = await call(h, { target, agent: "lead" })
      const viaSession = await call(tool({ callerSessionId: "lead" }), { target })
      expect(viaAgent.answerToolNote).toBeDefined()
      expect(viaAgent.answerToolNote).toBe(viaSession.answerToolNote)
    }
    const created = await call(h, { target: "agentproto/created_tool_call", agent: "lead" })
    expect(created.createdToolNote).toBe((await call(tool({ callerSessionId: "lead" }), { target: "agentproto/created_tool_call" })).createdToolNote)
    const cat = await call(h, { target: "app:bank/pay", agent: "lead", category: "money" })
    expect(cat.categoryNote).toMatch(/declared only/)
    expect((await call(h, { target: "app:crm/read_all", agent: "lead" })).answerToolNote).toBeUndefined()
  })
})

describe("review: one reading, no silent extras, the real effect, the agent name forms", () => {
  it("`rules` with any other parameter, and `agent` with a parameter it ignores, are `invalid_input`, not silence", async () => {
    const h = tool()
    const withRules: Record<string, unknown> = { action: "session.message", target: "x", agent: "lead", matchString: "m", shell: true, category: "c", toolInput: {}, sessionId: "s", asSessionId: "lead", profile: "p", tool: "agent_prompt" }
    for (const [k, v] of Object.entries(withRules)) expect(await call(h, { rules: true, [k]: v }), k).toMatchObject({ ok: false, error: "invalid_input" })
    expect((await call(h, { rules: true })).ok).toBe(true)
    const withAgent: Record<string, unknown> = { rules: false, action: "session.message", sessionId: "s", asSessionId: "lead", profile: "p", tool: "agent_prompt" }
    for (const [k, v] of Object.entries(withAgent)) expect(await call(h, { target: "app:crm/read_all", agent: "lead", [k]: v }), k).toMatchObject({ ok: false, error: "invalid_input" })
    expect((await call(h, { target: "app:crm/read_all", agent: "lead", matchString: "m", shell: true })).ok).toBe(true)
  })

  it("a hand-written row announces only what the gate really does, and what it announces is what the gate decides", async () => {
    const hand = { agents: { drafter: { rules: { "app:crm/wipe": { decision: "deny", exception: ["owner"] }, "app:crm/list": "ask", "app:crm/read_all": "allow", "*": "deny" } } } }
    const loose: RulesInput = { sealed: parseRulesBlock({ defaults: { "*": "allow" } }), unsealed: parseRulesBlock(hand) }
    const body = await call(tool({}, loose), { rules: true })
    const rowsBy = Object.fromEntries(body.handWritten.rules.map((r: any) => [r.id, r]))
    for (const r of body.handWritten.rules) {
      expect(Object.keys(r).sort(), r.id).not.toEqual(expect.arrayContaining(["responders"]))
      expect(r.responders).toBeUndefined(); expect(r.exception).toBeUndefined(); expect(r.timeoutMs).toBeUndefined()
      expect(["none", "ask", "deny", "ignored"]).toContain(r.effectKind)
    }
    expect(rowsBy["drafter:app:crm/read_all"].effectKind).toBe("none")
    expect(rowsBy["drafter:*"].effectKind).toBe("none")
    for (const target of ["app:crm/wipe", "app:crm/list", "app:crm/read_all", "app:crm/other"]) {
      const kind = (await call(tool({}, loose), { target, agent: "drafter" })).preview.decision.kind
      const row = rowsBy[`drafter:${target}`]
      const announced = row === undefined ? "pass" : row.effectKind === "none" ? "pass" : row.effectKind === "ask" ? "ask" : "refuse"
      expect(kind, target).toBe(announced)
    }
  })

  it("`noOwnRule` counts the unsealed layer, and the common-answer note is said only when it is true", async () => {
    const hand = parseRulesBlock({ agents: { ghost: { rules: { "app:crm/read_all": "ask" } } } })
    const withHand = await call(tool({}, { sealed: parseRulesBlock(block), unsealed: hand }), { target: "app:crm/read_all", agent: "ghost" })
    expect(withHand.preview.noOwnRule).toBe(false)
    expect(withHand.preview.note).toBeUndefined()
    // nothing readable, or the seal gone: unknown, and no "common answer" is claimed
    const a = files({ config: "garbage" })
    const unreadable = await call(tool({ rulesInput: undefined, rulesSeal: undefined, configPath: a.config, stateDir: a.state }), { target: "app:crm/read_all", agent: "ghost" })
    expect(unreadable.preview.noOwnRule).toBe("unknown"); expect(unreadable.preview.note).toBeUndefined()
    rmSync(home, { recursive: true, force: true }); mkdirSync(home, { recursive: true })
    const b = files({ config: { approvals: { rules: block } }, seal: "corrupt" })
    const missing = await call(tool({ rulesInput: undefined, rulesSeal: undefined, configPath: b.config, stateDir: b.state }), { target: "app:crm/read_all", agent: "ghost" })
    expect(missing.preview.noOwnRule).toBe("unknown"); expect(missing.preview.note).toBeUndefined()
    expect(missing.preview.decision.kind).toBe("ask")
    // a decision that comes from the agent's own rule says so, never "common"
    const own = await call(tool(), { target: "app:crm/send_mail", agent: "drafter" })
    expect(own.preview.noOwnRule).toBe(false); expect(own.preview.note).toBeUndefined()
  })

  it("the seal is read once per answer: the provenance shown is the seal the rules were read with", async () => {
    const { state, config } = files({ config: { approvals: { rules: block } }, seal: "ok" })
    const h = tool({ rulesInput: undefined, rulesSeal: undefined, configPath: config, stateDir: state })
    sealReads.n = 0
    const view = await call(h, { rules: true })
    expect(sealReads.n).toBe(1)
    expect(view.provenance.state).toBe("sealed")
    sealReads.n = 0
    await call(h, { target: "app:crm/read_all", agent: "lead" })
    expect(sealReads.n).toBe(1)
  })

  it("the explanation by session answers as the gate does: unreadable configuration and vanished seal ask the owner", async () => {
    for (const setup of [{ config: "garbage", seal: "ok" }, { config: { approvals: { rules: block } }, seal: "corrupt" }, { config: { approvals: { rules: block } }, seal: "absent", journal: true }, { config: { approvals: { rules: block } }, seal: "ok" }] as const) {
      rmSync(home, { recursive: true, force: true }); mkdirSync(home, { recursive: true })
      const { state, config } = files(setup)
      const gate = createDaemonCallGate({ registry: { get: id => rows[id] as never }, findApprovalForCall: () => undefined, stateDir: state, configPath: config, log: () => {} })
      const h = tool({ rulesInput: undefined, rulesSeal: undefined, configPath: config, stateDir: state, callerSessionId: "drafter" })
      for (const target of ["app:crm/read_all", "app:crm/send_mail", "app:crm/other"]) {
        const real = await gate.check({ site: "daemon", target, payload: null, sessionId: "drafter", peek: true })
        const body = await call(h, { target })
        const explained = body.policy
        // the same answer: a refusal refuses, an ask asks, a pass passes
        const kind = real.kind === "refuse" ? "deny" : real.kind === "ask" ? "ask" : "allow"
        if (real.kind === "path") expect(["allow", "ask", "deny"].includes(explained.verdict) || explained.source === "current-path", JSON.stringify(setup)).toBe(true)
        else expect(explained.verdict, `${JSON.stringify(setup)} ${target}`).toBe(kind)
      }
    }
  })

  it("agent name forms: a workspace form and `ws://operators/<slug>` reach the layer written for that agent", async () => {
    const ws = parseRulesBlock({ defaults: { "*": "ask" }, agents: { "drafter@acme/ws": { rules: { "app:crm/read_all": "deny" } }, scribe: { rules: { "app:crm/read_all": "deny" } } } })
    const rulesWs: RulesInput = { sealed: ws, unsealed: { state: "absent" } }
    const named = await call(tool({}, rulesWs), { target: "app:crm/read_all", agent: "operator:drafter@acme/ws" })
    expect(named.preview).toMatchObject({ agent: "operator:drafter@acme/ws", noOwnRule: false, decision: { kind: "refuse" } })
    const bare = await call(tool({}, rulesWs), { target: "app:crm/read_all", agent: "drafter@acme/ws" })
    expect(bare.preview).toEqual(named.preview)
    const other = await call(tool({}, rulesWs), { target: "app:crm/read_all", agent: "operator:drafter@acme/other" })
    expect(other.preview.noOwnRule).toBe(true)
    const viaWs = await call(tool({}, rulesWs), { target: "app:crm/read_all", agent: "ws://operators/scribe" })
    const viaCompact = await call(tool({}, rulesWs), { target: "app:crm/read_all", agent: "operator:scribe" })
    expect(viaWs.preview).toEqual(viaCompact.preview)
    expect(viaWs.preview).toMatchObject({ agent: "operator:scribe", noOwnRule: false, decision: { kind: "refuse" } })
    // `ws://operators/<slug>` never gains a workspace suffix
    expect((await call(tool({}, rulesWs), { target: "x", agent: "ws://operators/drafter@acme/ws" })).error).toBe("invalid_agent")
  })
})

describe("who is the operator: a session token with no `callerSessionId` is a session", () => {
  it("the view is refused, another agent is refused, its own agent is served (proved identity first)", async () => {
    const h = tool({ credentialSessionId: "drafter" })
    expect(await call(h, { rules: true })).toMatchObject({ ok: false, error: "forbidden_rules_view" })
    expect(await call(h, { target: "app:crm/read_all", agent: "lead" })).toMatchObject({ ok: false, error: "forbidden_agent" })
    expect((await call(h, { target: "app:crm/read_all", agent: "drafter" })).ok).toBe(true)
  })
  it("the token wins over a different claimed session, and with an app token too it keeps the session's limits", async () => {
    const h = tool({ credentialSessionId: "drafter", callerSessionId: "lead", appCallToken: "apct_x" })
    expect(await call(h, { target: "app:crm/read_all", agent: "lead" })).toMatchObject({ error: "forbidden_agent" })
    expect((await call(h, { target: "app:crm/read_all", agent: "drafter" })).ok).toBe(true)
  })
  it("the explanation by session explains that session, not the operator", async () => {
    const body = await call(tool({ credentialSessionId: "drafter" }), { target: "app:crm/send_mail" })
    expect(body.identity).toMatchObject({ identified: true, operator: "operator:drafter" })
    expect(await call(tool({ credentialSessionId: "drafter" }), { target: "x", asSessionId: "lead" })).toMatchObject({ error: "forbidden_as_session" })
  })
  it("no token, no claim, no app token: the operator, served", async () => {
    expect((await call(tool(), { rules: true })).ok).toBe(true)
  })
})

describe("`noOwnRule` over the states of the rules (real files)", () => {
  const ask = (setup: Parameters<typeof files>[0], agent: string) => { const { state, config } = files(setup); return call(tool({ rulesInput: undefined, rulesSeal: undefined, configPath: config, stateDir: state }), { target: "app:crm/read_all", agent }) }
  const fresh = () => { rmSync(home, { recursive: true, force: true }); mkdirSync(home, { recursive: true }) }
  it("absent seal, no trace of one: the rules are the configuration's, and the common answer is true for an agent no layer names", async () => {
    const b = await ask({ config: { approvals: { rules: block } }, seal: "absent" }, "ghost")
    expect(b.preview.noOwnRule).toBe(true); expect(b.preview.note).toMatch(/no rule of its own/)
    fresh()
    expect((await ask({ config: { approvals: { rules: block } }, seal: "absent" }, "lead")).preview.noOwnRule).toBe(false)
  })
  it("absent seal with the journal's trace, corrupt seal, unreadable configuration: unknown, no note", async () => {
    for (const setup of [{ config: { approvals: { rules: block } }, seal: "absent", journal: true }, { config: { approvals: { rules: block } }, seal: "corrupt" }, { config: "garbage", seal: "ok" }] as const) {
      fresh()
      const b = await ask(setup, "ghost")
      expect(b.preview.noOwnRule, JSON.stringify(setup)).toBe("unknown"); expect(b.preview.note).toBeUndefined()
    }
  })
})

describe("the test seam of the rules does not read the real folder", () => {
  it("with the rules given by the seam, a preview or an explanation reads no seal; only the view does", async () => {
    sealReads.n = 0
    const h = tool()
    await call(h, { target: "app:crm/read_all", agent: "lead" })
    await call(h, { target: "app:crm/read_all" })
    expect(sealReads.n).toBe(0)
    await call(tool({ rulesSeal: undefined }), { rules: true })
    expect(sealReads.n).toBe(1)
  })
})
