/**
 * The `notify` verdict (AIP-7 §The `notify` verdict): the call goes through and a
 * notice is written for the person, or it is asked. Driven through the real gate,
 * notice store, approvals engine and harness prompt path, on invented rules.
 */

import { buildReadableCard } from "../../readable-card.js"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { authorizeAppTool } from "../../../apps/tool-approval.js"
import { registerPermissionsTools } from "../../../permissions/permissions-tools.js"
import { createSessionEventBus } from "../../../sessions/event-bus.js"
import type { SessionsRegistry } from "../../../sessions/sessions.js"
import { answerCallProof } from "../../app-calls/proof.js"
import { clearCallTokens, mintCallToken } from "../../app-calls/tokens.js"
import { installDaemonMounts } from "../../call-gate/daemon-served.js"
import { createCallGate, type CallGate, type CallGateDeps } from "../../call-gate/gate.js"
import { gateHarnessPrompt, type HarnessPrompt } from "../../call-gate/harness.js"
import { expectHookGate, settleHookGate } from "../../call-gate/hook-gate.js"
import { ruledPermissionOf } from "../../call-gate/ruled-permissions.js"
import type { GateCall } from "../../call-gate/types.js"
import { createApprovalsEngine, type ApprovalsEngine } from "../../engine.js"
import { translateRules, withoutAsk } from "../../harness-translate/index.js"
import { createNoticeStore, NOTICE_PREVIEW_MAX, NOTICES_FILE, NOTICES_MAX, type NoticeInput, type NoticeStore } from "../../notices.js"
import { WEB_CLICK_CHANNEL } from "../../registry.js"
import { diffRules } from "../../rules-change/diff.js"
import { rulingOf } from "../../workflow-requests/ruling.js"
import { explainPolicy } from "../explain.js"
import { parseRulesBlock } from "../parse.js"
import { resolvePolicy } from "../resolve.js"
import { loadRulesInput } from "../source.js"
import type { AgentIdentity, PolicyCall, RulesInput, Verdict } from "../types.js"
import { previewDecisionOf, rulesView } from "../view.js"

const SEND = "app:crm/send_mail"
const sealed = (block: unknown): RulesInput => ({ sealed: parseRulesBlock(block), unsealed: { state: "absent" } })
const both = (block: unknown, loose: unknown): RulesInput => ({ sealed: parseRulesBlock(block), unsealed: parseRulesBlock(loose) })
const rule = (target: string, verdict: unknown) => ({ defaults: { rules: { [target]: verdict } } })
const drafter: AgentIdentity = { operator: "operator:drafter" }
const unproved: AgentIdentity = { operator: "operator:drafter", unproved: true }
const boss: AgentIdentity = { operator: "operator:boss" }
const run = (rules: RulesInput, call: Partial<PolicyCall> = {}, agent: AgentIdentity = drafter, launchers: AgentIdentity[] = []) =>
  resolvePolicy({ agent, launchers, rules, call: { target: SEND, ...call } })

describe("rank: deny > ask > notify > allow", () => {
  const pair = (a: Verdict, b: Verdict) => run(sealed({ defaults: { rules: { [SEND]: a, "app:crm/send_mail(x)": b } } }), { matchString: "x" }).verdict

  it("is taken wherever the strictest wins", () => {
    // Sub-agents, both directions.
    const launched = (own: Verdict, parent: Verdict) => run(sealed({ agents: { drafter: { rules: { [SEND]: own } }, boss: { rules: { [SEND]: parent } } } }), {}, drafter, [boss]).verdict
    expect([launched("notify", "ask"), launched("notify", "deny"), launched("allow", "notify"), launched("notify", "allow")]).toEqual(["ask", "deny", "notify", "notify"])
    // Subjects.
    const subjects = (other: Verdict) => run(sealed({ defaults: { rules: { [SEND]: "notify", "app:crm/other": other } } }), { subjects: [{ target: "app:crm/other" }] }).verdict
    expect([subjects("allow"), subjects("ask"), subjects("deny")]).toEqual(["notify", "ask", "deny"])
    // Parts of a compound command.
    const shell = (command: string) => run(sealed({ defaults: { "*": "allow", rules: { "agentproto/shell(git push*)": "notify", "agentproto/shell(rm *)": "deny" } } }), { target: "agentproto/shell", matchString: command, shell: true }).verdict
    expect([shell("git status"), shell("git status && git push"), shell("git push && rm x")]).toEqual(["allow", "notify", "deny"])
    expect(pair("allow", "notify")).toBe("notify")
  })

  it("a notify names no responder, and keeps its rule", () => {
    const r = run(sealed({ defaults: { rules: { [SEND]: { decision: "notify", approver: ["owner"], exception: ["owner"] }, "app:crm/other": { decision: "notify", approver: ["delegate"] } } } }), { subjects: [{ target: "app:crm/other" }] })
    expect(r).toMatchObject({ verdict: "notify", responders: [], delegable: true, ruleIds: ["defaults:app:crm/send_mail", "defaults:app:crm/other"] })
    expect(r.exception).toBeUndefined()
  })

  it("a deny with no exception is not softened", () => {
    const r = run(sealed({ agents: { drafter: { rules: { [SEND]: "notify" } }, boss: { rules: { [SEND]: { decision: "deny", exception: "none" } } } } }), {}, drafter, [boss])
    expect(r).toMatchObject({ verdict: "deny", exception: "none" })
  })

  it("a wrapper does not hide a command from a notify", () => {
    const r = run(sealed({ defaults: { "*": "allow", rules: { "agentproto/shell(git push*)": "notify" } } }), { target: "agentproto/shell", matchString: "timeout 5 git push", shell: true })
    expect(r.verdict).toBe("notify")
  })

  it("explain names the rule and says a notice is written", () => {
    const { policy, source } = explainPolicy({ agent: drafter, rules: sealed(rule(SEND, "notify")), call: { target: SEND } })
    expect(policy).toMatchObject({ verdict: "notify", rule: "defaults:app:crm/send_mail" })
    expect(source).toContain("a notice is written")
  })
})

describe("the rules are read twice only when the sealed copy holds a `notify`", () => {
  // The declared default asks the host once per reading.
  const passes = (rules: RulesInput) => {
    const policyVerdict = vi.fn((): Verdict => "allow")
    const { verdict } = resolvePolicy({ agent: drafter, launchers: [], rules, call: { target: SEND, declaredDefault: "policy:mail" }, deps: { policyVerdict } })
    return [verdict, policyVerdict.mock.calls.length]
  }
  const other = rule("app:crm/other", "ask")
  it.each([
    ["no notify", sealed(other), ["allow", 1]],
    ["a notify only in the unsealed copy", both(other, rule("app:crm/third", "notify")), ["allow", 1]],
    ["a notify rule", sealed(rule("app:crm/other", "notify")), ["allow", 2]],
    ["a notify star", sealed({ groups: { mail: { rules: { "*": "notify" } } } }), ["allow", 2]],
  ] as const)("%s", (_, rules, expected) => {
    expect(passes(rules)).toEqual(expected)
  })
})

describe("where `allow` is barred, a `notify` only ever makes the result stricter", () => {
  const category = { category: "money", categoryVerified: false }

  it("a category that is only declared", () => {
    const block = (star?: Verdict) => sealed({ defaults: { ...(star ? { "*": star } : {}), rules: { "category:money": "notify" } } })
    // Looser than without it: not applied.
    expect(run(block(), category).verdict).toBe("ask")
    // Stricter than without it: applied.
    expect(run(block("allow"), category).verdict).toBe("notify")
    expect(run(block(), { ...category, declaredDefault: "auto" }).verdict).toBe("notify")
  })

  it("a part of a command that could not be read with certainty", () => {
    const rules = sealed({ defaults: { "*": "ask", rules: { "agentproto/shell(git push*)": "notify" } } })
    expect(run(rules, { target: "agentproto/shell", matchString: "git push $(cat x)", shell: true }).verdict).toBe("ask")
  })

  it("the own layer of an operator that was not proved", () => {
    const own = (decision: unknown, base: Verdict) => run(sealed({ defaults: { "*": base }, agents: { drafter: decision as object } }), {}, unproved)
    for (const layer of [{ rules: { [SEND]: "notify" } }, { "*": "notify" }]) {
      expect(own(layer, "ask").verdict).toBe("ask")
      expect(own(layer, "ask").ignoredOwnAllow).toHaveLength(1)
      // Ignoring it here would let the farther `allow` through with no notice.
      expect(own(layer, "allow").verdict).toBe("notify")
    }
  })

  it("an input that cannot be read never turns the implied ask into a notify", () => {
    const rules = sealed(rule("app:crm/send_mail[audience=internal]", "notify"))
    expect(run(rules, { inputUnknown: true }).verdict).toBe("ask")
  })

  it("an unsealed notify is ignored, over a sealed allow and alone, and reported", () => {
    const loose = rule(SEND, "notify")
    expect(run(both(rule(SEND, "allow"), loose)).verdict).toBe("allow")
    expect(run(both(rule(SEND, "ask"), loose)).verdict).toBe("ask")
    expect(run({ sealed: { state: "absent" }, unsealed: parseRulesBlock(loose) })).toMatchObject({ source: "current-path" })
    const dir = mkdtempSync(join(tmpdir(), "notify-seal-"))
    const input = loadRulesInput({ approvals: { rules: { defaults: { "*": "notify", rules: { [SEND]: "notify" } } } } }, dir)
    expect(input.reports?.find(r => r.code === "unsealed_notify_ignored")?.message).toContain("defaults:app:crm/send_mail, defaults:*")
    const view = rulesView({ loaded: { input, sealMissing: false }, seal: { kind: "absent" } })
    expect(view.handWritten).toMatchObject({ state: "rules", rules: [{ verdict: "notify", effectKind: "none" }] })
    rmSync(dir, { recursive: true, force: true })
  })
})

describe("the notice store", () => {
  let dir: string
  let store: NoticeStore
  let tick = 0
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "notify-store-"))
    store = createNoticeStore(dir, () => new Date(Date.UTC(2030, 0, 1) + (tick += 1000)))
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  let op = 0
  const input = (extra: Partial<NoticeInput> = {}): NoticeInput => ({
    agent: "operator:drafter", target: SEND, policyRuleIds: ["defaults:app:crm/send_mail"], payload: { to: "a@example.org" }, shown: { to: "a@example.org" }, operationId: `op_${(op += 1)}`, ...extra,
  })

  it("groups identical calls only, and keeps a bounded list of them", () => {
    for (let i = 0; i < 100; i += 1) store.record(input())
    expect(store.list()).toHaveLength(1)
    expect(store.list()[0]).toMatchObject({ count: 100, missing: 50 })
    expect(store.list()[0]!.operationIds).toHaveLength(50)
    expect(store.list()[0]).not.toHaveProperty("groupKey")
    for (const other of [{ payload: { to: "b@example.org" } }, { agent: "operator:mailer" }, { target: "app:crm/other" }, { policyRuleIds: ["defaults:*"] }]) store.record(input(other))
    expect(store.list()).toHaveLength(5)
  })

  it("groups on the whole rule list, target and agent, and says what it shows cut", () => {
    const ids = Array.from({ length: 20 }, (_, i) => `defaults:app:crm/rule_${i}`)
    const long = "n".repeat(600)
    // Each pair differs only past what is kept.
    for (const extra of [
      { policyRuleIds: ids }, { policyRuleIds: [...ids.slice(0, 19), "defaults:app:crm/other"] },
      { policyRuleIds: [`${long}a`] }, { policyRuleIds: [`${long}b`] },
      { target: `${long}a` }, { target: `${long}b` },
      { agent: `${long}a` }, { agent: `${long}b` },
    ]) store.record(input(extra))
    const notices = store.list()
    expect(notices.map(n => n.count)).toEqual([1, 1, 1, 1, 1, 1, 1, 1])
    expect(notices.map(n => n.shortened)).toEqual([["policyRuleIds"], ["policyRuleIds"], ["policyRuleIds"], ["policyRuleIds"], ["target"], ["target"], ["agent"], ["agent"]])
    expect(notices[0]).toMatchObject({ policyRuleIds: ids.slice(0, 16), ruleIdsLeftOut: 4 })
    store.record(input({ policyRuleIds: ids }))
    expect(store.list()[0]!.count).toBe(2)
    store.record(input({ payload: { to: "c@example.org" } }))
    expect(store.list().at(-1)).not.toHaveProperty("shortened")
  })

  it("compares facts by their digest, and never groups what cannot be compared", () => {
    const facts = { "git.branch": "topic" }
    store.record(input({ facts, factsDigest: "d1" }))
    store.record(input({ facts, factsDigest: "d1" }))
    store.record(input({ facts, factsDigest: "d2" }))
    store.record(input({ facts }))
    store.record(input({ facts }))
    store.record(input({ incomparable: true }))
    store.record(input({ incomparable: true }))
    expect(store.list().map(n => n.count)).toEqual([2, 1, 1, 1, 1, 1])
  })

  it("counts one operation once, and only within the same content", () => {
    store.record(input({ operationId: "op_same" }))
    store.record(input({ operationId: "op_same" }))
    store.record(input({ operationId: "op_same", payload: { to: "b@example.org" } }))
    expect(store.list().map(n => n.count)).toEqual([1, 1])
  })

  it("marking read reaches what was seen; a later identical call is a new notice", () => {
    for (let i = 0; i < 3; i += 1) store.record(input())
    const seen = store.list()[0]!
    // One more arrives between the view and the mark.
    store.record(input({ operationId: "op_late" }))
    store.markRead(seen.id, seen.count)
    const [read, unread] = store.list()
    expect([read!.count, read!.readAt !== undefined]).toEqual([3, true])
    expect(unread).toMatchObject({ count: 1, operationIds: ["op_late"], missing: 0 })
    expect(unread!.readAt).toBeUndefined()
    store.record(input())
    expect(store.list().map(n => n.count)).toEqual([3, 2])
    store.markRead(unread!.id, 2)
    store.record(input())
    expect(store.list().map(n => n.count)).toEqual([3, 2, 1])
  })

  it("keeps 500 notices, counts the unread ones it drops until they are acknowledged", { timeout: 30_000 }, () => {
    store.record(input({ payload: { n: -1 } }))
    store.markRead(store.list()[0]!.id, 1)
    for (let n = 0; n < NOTICES_MAX; n += 1) store.record(input({ payload: { n } }))
    // The read one left first and is not counted.
    expect([store.list().length, store.dropped()]).toEqual([NOTICES_MAX, 0])
    store.record(input({ payload: { n: 500 } }))
    store.record(input({ payload: { n: 501 } }))
    expect([store.list().length, store.dropped()]).toEqual([NOTICES_MAX, 2])
    const seen = store.dropped()
    store.record(input({ payload: { n: 502 } }))
    store.acknowledgeDropped(seen)
    expect(store.dropped()).toBe(1)
  })

  it("masks credentials before cutting, bounds the preview and digests the content as it was", () => {
    const token = "sk-live-0123456789abcdefghij"
    store.record(input({ payload: { command: `push ${token}` }, shown: { command: `curl -H 'Authorization: Bearer ${token}'`, password: "hunter2", big: "x".repeat(20_000) } }))
    store.record(input({ payload: { command: "push sk-live-zzzzzzzzzzzzzzzzzzzz" }, shown: { note: `${"a".repeat(490)} ${token}` } }))
    const raw = readFileSync(join(dir, NOTICES_FILE), "utf8")
    expect(raw).not.toContain("sk-live-0123")
    expect(raw).not.toContain("hunter2")
    const [first, second] = store.list()
    expect(JSON.stringify(first!.preview).length).toBeLessThanOrEqual(NOTICE_PREVIEW_MAX + 2)
    expect(first!.inputHash).not.toBe(second!.inputHash)
  })

  it("is durable, and a file it cannot read is never overwritten", () => {
    store.record(input())
    expect(createNoticeStore(dir).list()).toHaveLength(1)
    writeFileSync(join(dir, NOTICES_FILE), "{ secret-ish junk")
    expect(() => store.record(input())).toThrow("the notices file cannot be read")
    expect(readFileSync(join(dir, NOTICES_FILE), "utf8")).toBe("{ secret-ish junk")
  })
})

describe("at the gate", () => {
  let home: string
  let engine: ApprovalsEngine
  let store: NoticeStore
  let rules: RulesInput
  let reports: string[]
  let refused: boolean

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "notify-gate-"))
    store = createNoticeStore(home)
    reports = []
    refused = false
    rules = sealed(rule(SEND, "notify"))
    engine = createApprovalsEngine({ homeDir: home, sessionEvents: createSessionEventBus(), channels: [WEB_CLICK_CHANNEL] })
  })
  afterEach(() => {
    engine.dispose()
    clearCallTokens()
    rmSync(home, { recursive: true, force: true })
  })

  const gate = (extra: Partial<CallGateDeps> = {}): CallGate =>
    createCallGate({
      loadRules: async () => ({ input: rules, sealMissing: false }),
      chainOf: () => ({ agent: drafter, launchers: [] }),
      attestedOperatorOf: () => "operator:drafter",
      findApprovalForCall: () => undefined,
      findRefusal: () => (refused ? { id: "apr_no" } : undefined),
      writeNotice: n => void store.record(n),
      onReport: r => reports.push(r.code),
      ...extra,
    })
  const call = (extra: Partial<GateCall> = {}): GateCall => ({ site: "daemon", target: SEND, payload: { n: 1 }, sessionId: "sess_a", ...extra })

  it("100 identical calls: no card, one notice counting 100, even when they run together", async () => {
    const g = gate()
    const answers = await Promise.all(Array.from({ length: 100 }, () => g.check(call())))
    expect(new Set(answers.map(a => `${a.kind}:${a.kind === "pass" ? a.verdict : ""}`))).toEqual(new Set(["pass:notify"]))
    expect(engine.list()).toHaveLength(0)
    expect(store.list().map(n => n.count)).toEqual([100])
    await g.check(call({ payload: { n: 2 } }))
    expect(store.list().map(n => n.count)).toEqual([100, 1])
  })

  it("an allow writes no notice", async () => {
    rules = sealed(rule(SEND, "allow"))
    expect(await gate().check(call())).toMatchObject({ kind: "pass", verdict: "allow" })
    expect(existsSync(join(home, NOTICES_FILE))).toBe(false)
  })

  it("a look or a peek writes nothing and never answers `pass`", async () => {
    for (const extra of [{ peek: true as const }, { look: true as const }]) {
      expect(await gate().check({ ...call(), ...extra })).toMatchObject({ kind: "would-pass", verdict: "notify" })
    }
    expect(store.list()).toHaveLength(0)
  })

  it("no notice, no passage: a write that fails, or nothing to write with, asks", async () => {
    writeFileSync(join(home, NOTICES_FILE), "junk")
    const g = gate()
    for (let i = 0; i < 3; i += 1) {
      expect(await g.check(call())).toMatchObject({ kind: "ask", open: { facts: { responders: [{ who: "owner" }] } }, reports: [{ code: "notice_unwritable" }] })
    }
    // Said once, not once per call.
    expect(reports).toEqual(["notice_unwritable"])
    expect(await gate({ writeNotice: undefined }).check(call())).toMatchObject({ kind: "ask" })
  })

  it("a failed notice gives its own reason, never that no rule covers the call", async () => {
    rules = sealed({ defaults: { "*": "notify" } })
    const failed = await gate({ writeNotice: undefined }).check(call())
    expect(failed).toMatchObject({ kind: "ask", open: { facts: { reason: "unknown", noticeUnwritable: true } } })
    const card = buildReadableCard({ title: "t", category: "other", categoryVerified: false, requester: { sessionId: "s" }, reason: "unknown", noticeUnwritable: true })
    const text = JSON.stringify(card)
    expect(text).toContain("the notice could not be written")
    expect(text).not.toContain("No rule covers this call")
  })

  it("a question raised by a failed notice is not one from the defaults; a written default `ask` still is", async () => {
    rules = sealed({ defaults: { "*": "notify" } })
    const failed = await gate({ writeNotice: undefined }).check(call())
    expect(failed).toMatchObject({ kind: "ask" })
    expect(failed).not.toHaveProperty("fromDefaults")
    rules = sealed({ defaults: { "*": "ask" } })
    expect(await gate().check(call())).toMatchObject({ kind: "ask", fromDefaults: true })
  })

  it("a failed write reports on its own call only: the rules kept between calls are not changed", async () => {
    const loaded = { input: { ...rules, reports: [] }, sealMissing: false }
    let broken = true
    const g = gate({ loadRules: async () => loaded, writeNotice: n => { if (broken) throw new Error("disk full"); store.record(n) } })
    for (let i = 0; i < 3; i += 1) expect((await g.check(call())).reports).toHaveLength(1)
    broken = false
    expect(await g.check(call())).toMatchObject({ kind: "pass", verdict: "notify", reports: [] })
    expect(loaded.input.reports).toEqual([])
  })

  it("a refused content stays refused, with no notice", async () => {
    refused = true
    expect(await gate().check(call())).toMatchObject({ kind: "refuse", refusal: { code: "refused_content" } })
    expect(store.list()).toHaveLength(0)
  })

  it("a tool declared to ask every time still asks", async () => {
    expect(await gate().check(call({ alwaysAsk: true }))).toMatchObject({ kind: "ask" })
    expect(store.list()).toHaveLength(0)
  })

  it("an app tool runs with one notice, and a notice is nothing a consume accepts", async () => {
    const tool = { id: "send_mail", name: "Send", version: "1.0.0", approval: "always", mutates: ["data:write"] } as never
    await authorizeAppTool(tool, "crm", { to: "a@example.org" }, { callGate: gate(), callerSessionId: "sess_a", approvals: engine as never, log: () => {} })
    expect(engine.list()).toHaveLength(0)
    expect(store.list()).toMatchObject([{ target: SEND, count: 1, preview: { to: "a@example.org" } }])
    expect(() => engine.consume(store.list()[0]!.id, { sessionId: "sess_a" }, {})).toThrow()
  })

  it("is never a proof for a service, and never approves a workflow step", async () => {
    const { token } = mintCallToken({ appId: "crm", toolId: "send_mail", sessionProved: true, sessionId: "sess_a", gateCall: call({ site: "app" }) })
    expect(await answerCallProof(token, {}, gate())).toMatchObject({ status: 403, body: { error: "no_rule_proof" } })
    rules = sealed(rule("workflow:release/publish", "notify"))
    expect(await rulingOf(gate(), { workflowId: "release", stepId: "publish", runId: "run_1", sessionId: "sess_a" })).toEqual({ kind: "none" })
    expect(store.list()).toHaveLength(0)
  })

  it("previews as a pass that writes a notice", async () => {
    expect(previewDecisionOf(await gate().check({ ...call(), peek: true }))).toEqual({ kind: "pass", ruleIds: ["defaults:app:crm/send_mail"], notice: true })
  })

  it("permissions_explain names the rule", async () => {
    let handler: ((input: Record<string, unknown>) => Promise<{ content: Array<{ text: string }> }>) | undefined
    const server = { tool: (name: string, _d: string, _s: unknown, h: typeof handler) => { if (name === "permissions_explain") handler = h } } as unknown as McpServer
    registerPermissionsTools(server, { registry: { get: () => undefined } as unknown as SessionsRegistry, rulesInput: () => sealed({ defaults: { "*": "notify" } }) })
    const body = JSON.parse((await handler!({ target: SEND })).content[0]!.text)
    expect(body.policy).toMatchObject({ verdict: "notify", rule: "defaults:*" })
  })

  describe("a harness prompt", () => {
    const BASH = "harness:claude-code/Bash"
    const once = [{ optionId: "always", kind: "allow_always" }, { optionId: "once", kind: "allow_once" }]
    let nth = 0
    const prompt = (extra: Partial<HarnessPrompt> = {}): HarnessPrompt => ({
      sessionId: "sess_a", harness: "claude-code", toolName: "Bash", toolCallId: `call_${(nth += 1)}`, nameProved: true,
      command: "git push", rawInput: { command: "git push" }, held: true, hookDeny: undefined, options: once, ...extra,
    })
    function io() {
      const seen = { answers: [] as Array<{ option: string | undefined; noticed: number }>, said: [] as string[] }
      let parked = true
      return {
        seen,
        parked: () => parked,
        park: () => {},
        answer: (_d: "approve" | "deny", _f?: string, option?: string) => { parked = false; seen.answers.push({ option, noticed: store.list().length }) },
        say: (line: string) => void seen.said.push(line),
      }
    }
    beforeEach(() => { rules = sealed(rule(BASH, "notify")) })

    it.each([
      ["a notice that cannot be written leaves a daemon tool's prompt held", "notify", []],
      ["a default `ask` is left to the daemon's own door", "ask", [{ option: "once", noticed: 0 }]],
    ] as const)("%s", async (_, star, answers) => {
      installDaemonMounts(() => ["agentproto"])
      try {
        // The daemon tool needs a rule of its own name for the daemon to be in control: its declared default comes before `"*"`.
        rules = sealed({ defaults: { "*": star, rules: { "agentproto/agent_sessions_list": "allow" } } })
        const port = io()
        await gateHarnessPrompt(gate({ writeNotice: undefined }), prompt({ toolName: "mcp__agentproto__agent_sessions_list", command: undefined, rawInput: {} }), port)
        expect(port.seen.answers).toEqual(answers)
      } finally {
        installDaemonMounts(undefined)
      }
    })

    it("is answered `allow once`, after the notice is written", async () => {
      const port = io()
      await gateHarnessPrompt(gate(), prompt(), port)
      expect(port.seen.answers).toEqual([{ option: "once", noticed: 1 }])
      expect(store.list()).toMatchObject([{ target: BASH, count: 1, preview: { command: "git push" } }])
    })

    it("stays held, with no notice and for the owner alone, when it cannot be answered for the rule", async () => {
      for (const extra of [{ nameProved: false }, { options: [{ optionId: "always", kind: "allow_always" }] }]) {
        const port = io()
        const p = prompt(extra)
        await gateHarnessPrompt(gate(), p, port)
        expect(port.seen.answers).toEqual([])
        expect(ruledPermissionOf(p.toolCallId!)).toEqual({ state: "unknown" })
      }
      expect(store.list()).toHaveLength(0)
    })

    it("stays held when the notice cannot be written", async () => {
      writeFileSync(join(home, NOTICES_FILE), "junk")
      const port = io()
      await gateHarnessPrompt(gate(), prompt(), port)
      expect(port.seen.answers).toEqual([])
    })

    it("with a hooks.json gate: one notice once the command passed, none when it failed", async () => {
      for (const passed of [true, false]) {
        const port = io()
        const p = prompt()
        expectHookGate(p.toolCallId, 1_000)
        const pending = gateHarnessPrompt(gate(), { ...p, hookGate: true }, port)
        await vi.waitFor(() => expect(ruledPermissionOf(p.toolCallId!)).toEqual({ state: "checking" }))
        await settleHookGate(pending, p.toolCallId!, passed, { parked: port.parked, answer: async d => port.answer(d), say: port.say })
      }
      expect(store.list().map(n => n.count)).toEqual([1])
    })

    it("in a session that does not hold its requests, says the rule could not apply", async () => {
      const port = io()
      await gateHarnessPrompt(gate(), prompt({ held: false }), port)
      expect(port.seen.said.join("\n")).toContain("defaults:harness:claude-code/Bash could not apply")
      expect(store.list()).toHaveLength(0)
    })
  })
})

describe("in a harness's own settings", () => {
  const translate = (block: unknown, harness = "claude-code", rules = sealed(block)) => translateRules({ harness, agent: drafter, rules })

  it.each([["claude-code", "Bash"], ["opencode", "shell"]])("%s: a notify is asked, never allowed", (harness, tool) => {
    const t = translate(rule(`harness:${harness}/${tool}`, "notify"), harness)
    expect(t.entries.map(e => [e.text, e.verdict, e.from])).toEqual([[tool, "ask", "notify"]])
    expect(t.retainByRules).toBe(true)
    expect(translate({ defaults: { "*": "notify" } }, harness).entries.map(e => e.text)).toEqual(["*"])
    const lost = withoutAsk(t)
    expect(lost.untranslatable).toEqual([{ ruleId: `defaults:harness:${harness}/${tool}`, pattern: tool, reason: "notify_not_applied", onlyIfAsked: true, notify: true }])
  })

  it("an unsealed notify asks nothing", () => {
    const block = rule("harness:claude-code/Bash", "notify")
    const t = translate(undefined, "claude-code", { sealed: { state: "absent" }, unsealed: parseRulesBlock(block) })
    expect([t.entries, t.retainByRules]).toEqual([[], false])
  })
})

describe("a change of rules reads both ways", () => {
  const ORDER: Verdict[] = ["allow", "notify", "ask", "deny"]
  it.each(ORDER.flatMap(from => ORDER.map(to => [from, to] as const)))("%s -> %s", (from, to) => {
    const d = diffRules(rule(SEND, from), rule(SEND, to))
    const step = Math.sign(ORDER.indexOf(to) - ORDER.indexOf(from))
    expect([d.tightens.length, d.loosens.length]).toEqual(step > 0 ? [1, 0] : step < 0 ? [0, 1] : [0, 0])
  })

  it("an added or removed notify is never read as a tightening", () => {
    const empty = { defaults: {} }
    expect(diffRules(empty, rule(SEND, "notify"))).toMatchObject({ loosens: [expect.any(String)], tightens: [] })
    expect(diffRules(rule(SEND, "notify"), empty)).toMatchObject({ loosens: [expect.any(String)], tightens: [] })
  })
})
