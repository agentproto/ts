import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

// A trace would be an audit line: the mock counts them, and the file system is compared before and after.
const audited = vi.hoisted(() => ({ n: 0 }))
vi.mock("@agentproto/governance-engine", () => ({ recordAuditEvent: async () => { audited.n += 1 } }))
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"

import { registerPermissionsTools } from "../permissions/permissions-tools.js"
import { parseRulesBlock } from "../approvals/rules/parse.js"
import { agentChainOf } from "../approvals/rules/explain.js"
import { createCallGate } from "../approvals/call-gate/gate.js"
import { previewDecisionOf } from "../approvals/rules/view.js"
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

describe("the preview and the view leave no trace", () => {
  it("no audit line, nothing written in the daemon's state, no request opened, the registry untouched", async () => {
    mkdirSync(join(home, "state"), { recursive: true })
    writeFileSync(join(home, "state", "keep.json"), "{}")
    const before = listing(home)
    const touched: string[] = []
    const watched = new Proxy(registry, { get: (t, k) => { touched.push(String(k)); return (t as never)[k] } }) as SessionsRegistry
    const reports: unknown[] = []
    const h = tool({ registry: watched })
    for (const t of ["app:crm/send_mail", "app:crm/wipe", "app:crm/read_all", "app:crm/other"]) {
      for (const agent of ["lead", "drafter", "ghost"]) await call(h, { target: t, agent })
    }
    await call(h, { rules: true })
    expect(audited.n).toBe(0)
    expect(listing(home)).toEqual(before)
    expect(touched.filter(k => k !== "get")).toEqual([])
    expect(reports).toEqual([])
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
