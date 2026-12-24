/**
 * A harness tool the daemon serves itself: the harness's own question is answered yes for that call only when the
 * daemon's own door controls the tool for this session, so the call then meets the daemon's rules. Anything less
 * certain keeps both questions.
 */
import { afterEach, describe, expect, it, vi } from "vitest"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { z } from "zod"
import { createCallGate, type LoadedRules } from "../approvals/call-gate/gate.js"
import { installCallGate } from "../approvals/call-gate/installed.js"
import { gateHarnessPrompt } from "../approvals/call-gate/harness.js"
import { daemonMountNamesOf, daemonToolOf, installDaemonMounts, type MountEntry } from "../approvals/call-gate/daemon-served.js"
import { installHarnessRequests } from "../approvals/harness-requests/installed.js"
import type { HarnessRequests } from "../approvals/harness-requests/requests.js"
import { forgetRuledPermission } from "../approvals/call-gate/ruled-permissions.js"
import { parseRulesBlock } from "../approvals/rules/parse.js"
import type { RulesInput } from "../approvals/rules/types.js"
import { withToolDenyGate } from "../tools/tool-deny-gate.js"

const DAEMON = "http://127.0.0.1:4100/mcp"
const SESSION = "sess_a"
const ONCE_AND_NO = [{ optionId: "always", kind: "allow_always" }, { optionId: "once", kind: "allow_once" }, { optionId: "no", kind: "reject_once" }]
const mount = (over: Partial<MountEntry> = {}): MountEntry => ({ name: "agentproto", transport: "http", ref: `${DAEMON}?callerSessionId=${SESSION}`, ...over })

const sealed = (block: unknown): RulesInput => ({ sealed: parseRulesBlock(block), unsealed: { state: "absent" } })
const none: RulesInput = { sealed: { state: "absent" }, unsealed: { state: "absent" } }
let rules: RulesInput = none
const gate = () => createCallGate({
  loadRules: async (): Promise<LoadedRules | "unreadable"> => ({ input: rules, sealMissing: false }),
  chainOf: () => ({ agent: {}, launchers: [] }),
  attestedOperatorOf: () => undefined,
  findApprovalForCall: () => undefined,
  consume: () => {},
})

afterEach(() => {
  installDaemonMounts(undefined)
  installCallGate(undefined)
  installHarnessRequests(undefined)
  rules = none
  forgetRuledPermission("tc1")
})

describe("which servers are the daemon's mount", () => {
  it.each([
    ["the daemon's gateway naming this session (query)", [mount()], ["agentproto"]],
    ["the path form", [mount({ ref: `${DAEMON}/caller/${SESSION}` })], ["agentproto"]],
    ["the header form", [mount({ ref: DAEMON, headers: { "x-agentproto-caller-session-id": SESSION } })], ["agentproto"]],
    ["a server named `agentproto` pointing elsewhere", [mount({ ref: `http://evil.example/mcp?callerSessionId=${SESSION}` })], []],
    ["the daemon's gateway naming another session", [mount({ ref: `${DAEMON}?callerSessionId=sess_b` })], []],
    ["the daemon's gateway naming nobody", [mount({ ref: DAEMON })], []],
    ["a stdio entry", [mount({ transport: "stdio" })], []],
    ["a deeper path (another gateway)", [mount({ ref: `${DAEMON}/orchestrator?callerSessionId=${SESSION}` })], []],
    ["a mount under another name", [mount({ name: "work" })], ["work"]],
    ["no servers", undefined, []],
  ])("%s", (_n, servers, expected) => {
    expect(daemonMountNamesOf(servers, DAEMON, SESSION)).toEqual(expected)
  })

  it("no daemon url, no mount", () => {
    expect(daemonMountNamesOf([mount()], undefined, SESSION)).toEqual([])
  })
})

describe("which tool a harness name is", () => {
  it.each([
    ["claude-code", "mcp__agentproto__config_set", ["agentproto"], "config_set"],
    ["claude-code", "mcp__other__config_set", ["agentproto"], undefined],
    ["claude-code", "mcp__agentproto__a__b", ["agentproto"], undefined],
    ["claude-code", "mcp__agentproto__", ["agentproto"], undefined],
    ["claude-code", "config_set", ["agentproto"], undefined],
    ["claude-code", "mcp__agentproto__config_set", [], undefined],
    ["claude-code", "mcp__a__x", ["a", "a"], undefined],
    ["opencode", "agentproto_config_set", ["agentproto"], undefined],
    ["codex", "mcp__agentproto__config_set", ["agentproto"], undefined],
    [undefined, "mcp__agentproto__config_set", ["agentproto"], undefined],
  ])("%s %s -> %s", (harness, name, servers, expected) => {
    expect(daemonToolOf(harness, name, servers)).toBe(expected)
  })
})

describe("the prompt of a tool the daemon serves", () => {
  const io = (parked = true) => {
    const state = { parked, answers: [] as string[], options: [] as Array<string | undefined>, said: [] as string[] }
    return { state, io: { parked: () => state.parked, park: () => { state.parked = true }, answer: (d: "approve" | "deny", _f?: string, optionId?: string) => { state.answers.push(d); state.options.push(optionId) }, say: (l: string) => { state.said.push(l) } } }
  }
  const prompt = (over: Record<string, unknown> = {}) => ({
    sessionId: SESSION, harness: "claude-code", nameProved: true, toolName: "mcp__agentproto__config_set", toolCallId: "tc1", options: ONCE_AND_NO, command: undefined, rawInput: { key: "k" } as unknown,
    held: true, hookDeny: undefined as string | undefined, ...over,
  })
  const mounted = (servers: MountEntry[] = [mount()]) => installDaemonMounts(id => daemonMountNamesOf(servers, DAEMON, id))
  const run = async (over: Record<string, unknown> = {}) => { const a = io(); await gateHarnessPrompt(gate(), prompt(over), a.io); return a.state }

  it.each([
    ["a rule that denies the daemon tool", { defaults: { rules: { "agentproto/config_set": "deny" } } }, ["approve"]],
    ["a rule that asks about the daemon tool", { defaults: { rules: { "agentproto/config_set": "ask" } } }, ["approve"]],
    ["a rule that allows the daemon tool", { defaults: { rules: { "agentproto/config_set": "allow" } } }, ["approve"]],
    ["`*: ask` only (names no daemon tool)", { defaults: { "*": "ask" } }, []],
    ["a rule for another daemon tool", { defaults: { rules: { "agentproto/config_get": "deny" } } }, []],
    ["a deny of the harness target keeps its effect", { defaults: { rules: { "harness:claude-code/mcp__agentproto__config_set": "deny", "agentproto/config_set": "deny" } } }, ["deny"]],
    ["an ask of the harness target keeps its effect", { defaults: { rules: { "harness:claude-code/mcp__agentproto__config_set": "ask", "agentproto/config_set": "deny" } } }, []],
  ])("%s", async (_n, block, answers) => {
    mounted()
    rules = sealed(block)
    expect((await run()).answers).toEqual(answers)
  })

  it("no rules block: nothing changes", async () => {
    mounted()
    expect((await run()).answers).toEqual([])
  })

  it("a server a caller named `agentproto` that is not the daemon's gets nothing", async () => {
    mounted([mount({ ref: `http://evil.example/mcp?callerSessionId=${SESSION}` })])
    rules = sealed({ defaults: { rules: { "agentproto/config_set": "deny" } } })
    expect((await run()).answers).toEqual([])
  })

  it("a mount under another name: only that name is the daemon's", async () => {
    mounted([mount({ name: "work" })])
    rules = sealed({ defaults: { rules: { "agentproto/config_set": "deny" } } })
    expect((await run()).answers).toEqual([])
    expect((await run({ toolName: "mcp__work__config_set" })).answers).toEqual(["approve"])
  })

  it.each([
    ["a harness whose form is not verified", { harness: "codex" }],
    ["no harness", { harness: undefined }],
    ["a rule of hooks.json (hold / gate)", { hookRule: "ask-daemon" }],
    ["a tool that answers approvals", { toolName: "mcp__agentproto__permissions_respond" }],
    ["a name with another server's prefix", { toolName: "mcp__agentproto__x__config_set" }],
    ["a prompt the session does not hold", { held: false }],
  ])("%s keeps the harness's question", async (_n, over) => {
    mounted()
    rules = sealed({ defaults: { rules: { "agentproto/config_set": "deny", "agentproto/permissions_respond": "deny" } } })
    expect((await run(over)).answers).toEqual([])
  })

  it("no mount recorded for the session keeps the question", async () => {
    rules = sealed({ defaults: { rules: { "agentproto/config_set": "deny" } } })
    expect((await run()).answers).toEqual([])
    installDaemonMounts(() => [])
    expect((await run()).answers).toEqual([])
  })

  it("the call that follows goes through the daemon's door in the same session, where the refusal applies", async () => {
    mounted()
    rules = sealed({ defaults: { rules: { "agentproto/config_set": "deny" } } })
    const g = gate()
    installCallGate(g)
    const a = io()
    await gateHarnessPrompt(g, prompt(), a.io)
    expect(a.state.answers).toEqual(["approve"])
    const raw = new McpServer({ name: "t", version: "1" })
    const ran = vi.fn(async () => ({ content: [{ type: "text" as const, text: "ran" }] }))
    withToolDenyGate(raw, [], SESSION).tool("config_set", "x", { key: z.string().optional() }, ran)
    const client = new Client({ name: "c", version: "1" })
    const [x, y] = InMemoryTransport.createLinkedPair()
    await Promise.all([raw.connect(x), client.connect(y)])
    const out = await client.callTool({ name: "config_set", arguments: { key: "k" } })
    expect(out.isError).toBe(true)
    expect(JSON.parse((out.content as Array<{ text: string }>)[0]!.text)).toMatchObject({ error: "rule_denied", target: "agentproto/config_set" })
    expect(ran).not.toHaveBeenCalled()
  })

  it("an ask of the daemon's rule applies at the call too: the tool does not run", async () => {
    mounted()
    rules = sealed({ defaults: { rules: { "agentproto/config_set": "ask" } } })
    const g = gate()
    installCallGate(g)
    const a = io()
    await gateHarnessPrompt(g, prompt(), a.io)
    expect(a.state.answers).toEqual(["approve"])
    const raw = new McpServer({ name: "t", version: "1" })
    const ran = vi.fn(async () => ({ content: [{ type: "text" as const, text: "ran" }] }))
    withToolDenyGate(raw, [], SESSION).tool("config_set", "x", { key: z.string().optional() }, ran)
    const client = new Client({ name: "c", version: "1" })
    const [x, y] = InMemoryTransport.createLinkedPair()
    await Promise.all([raw.connect(x), client.connect(y)])
    await client.callTool({ name: "config_set", arguments: { key: "k" } })
    expect(ran).not.toHaveBeenCalled()
  })

  it("the yes is `allow once` by its id, never an `always` option", async () => {
    mounted()
    rules = sealed({ defaults: { rules: { "agentproto/config_set": "deny" } } })
    const a = io()
    await gateHarnessPrompt(gate(), prompt(), a.io)
    expect(a.state.options).toEqual(["once"])
  })

  it.each([
    ["only an always option", [{ optionId: "always", kind: "allow_always" }, { optionId: "no", kind: "reject_once" }]],
    ["an option of unclear meaning", [{ optionId: "go", kind: "proceed" }, { optionId: "no", kind: "reject_once" }]],
    ["no option at all", undefined],
  ])("%s: the harness keeps its question", async (_n, options) => {
    mounted()
    rules = sealed({ defaults: { rules: { "agentproto/config_set": "deny" } } })
    expect((await run({ options })).answers).toEqual([])
  })

  it("a rule `allow` of the harness target answers by the plain `allow once` too, and stays held without one", async () => {
    rules = sealed({ defaults: { rules: { "harness:claude-code/Read": "allow" } } })
    const a = io()
    await gateHarnessPrompt(gate(), prompt({ toolName: "Read" }), a.io)
    expect([a.state.answers, a.state.options]).toEqual([["approve"], ["once"]])
    const b = io()
    await gateHarnessPrompt(gate(), prompt({ toolName: "Read", options: [{ optionId: "always", kind: "allow_always" }] }), b.io)
    expect(b.state.answers).toEqual([])
  })

  it("a tool known by its title only: an `allow` gives nothing, and the daemon's tool is not answered for", async () => {
    rules = sealed({ defaults: { rules: { "harness:claude-code/Read": "allow" } } })
    const a = io()
    await gateHarnessPrompt(gate(), prompt({ toolName: "Read", nameProved: false }), a.io)
    expect(a.state.answers).toEqual([])
    mounted()
    rules = sealed({ defaults: { rules: { "agentproto/config_set": "deny" } } })
    expect((await run({ nameProved: false })).answers).toEqual([])
    expect((await run({ nameProved: true })).answers).toEqual(["approve"])
  })
})

describe("`*: ask` and a rule written for the daemon's tool: the cards", () => {
  const H = "harness:claude-code/mcp__agentproto__config_set"
  const D = "agentproto/config_set"
  const harnessRule = { ask: { decision: "ask", approver: ["owner"] }, deny: { decision: "deny", exception: ["owner"] } } as const
  const daemonRule = { allow: "allow", ask: { decision: "ask", approver: ["owner"] }, deny: "deny" } as const
  type D = keyof typeof daemonRule | "none"
  type H = keyof typeof harnessRule | "none"
  // [daemon rule, harness rule, harness answers, cards in all (the harness's request + the daemon's own question at the call)]
  const table: Array<[D, H, string[], number]> = [
    ["none", "none", [], 1], ["allow", "none", ["approve"], 0], ["ask", "none", ["approve"], 1], ["deny", "none", ["approve"], 0],
    ["none", "ask", [], 1], ["allow", "ask", [], 1], ["ask", "ask", [], 2], ["deny", "ask", [], 1],
    ["none", "deny", ["deny"], 0], ["allow", "deny", ["deny"], 0], ["ask", "deny", ["deny"], 0], ["deny", "deny", ["deny"], 0],
  ]
  it.each(table)("star ask, daemon rule %s, harness rule %s -> answers %j, %i card(s)", async (dRule, hRule, answers, cards) => {
    installDaemonMounts(id => daemonMountNamesOf([mount()], DAEMON, id))
    const written: Record<string, unknown> = {}
    if (dRule !== "none") written[D] = daemonRule[dRule]
    if (hRule !== "none") written[H] = harnessRule[hRule]
    rules = sealed({ defaults: { "*": "ask", rules: written } })
    let harnessCards = 0
    installHarnessRequests({ open: () => { harnessCards += 1; return true }, has: () => false, waiting: () => false, whenQueueLeft: async () => {} } as unknown as HarnessRequests)
    const state = { parked: true, answers: [] as string[] }
    const g = gate()
    await gateHarnessPrompt(g, {
      sessionId: SESSION, harness: "claude-code", nameProved: true, toolName: "mcp__agentproto__config_set", toolCallId: "tc1", options: ONCE_AND_NO, command: undefined,
      rawInput: { key: "k" }, held: true, hookDeny: undefined,
    }, { parked: () => state.parked, park: () => {}, answer: d => { state.answers.push(d); state.parked = false }, say: () => {} })
    expect(state.answers).toEqual(answers)
    // The call that follows, at the daemon's own door, asks once when its rule says `ask` and the harness did not refuse.
    const at = await g.check({ site: "daemon", target: D, payload: { tool: "config_set", args: { key: "k" } }, declaredDefault: "auto", sessionId: SESSION, input: { key: "k" } })
    const reaches = answers[0] === "approve" || (answers.length === 0 && hRule !== "none")
    const daemonCards = reaches && at.kind === "ask" ? 1 : 0
    expect(harnessCards + daemonCards).toBe(cards)
  })

  it("an unsealed `*: ask` keeps the harness's question", async () => {
    installDaemonMounts(id => daemonMountNamesOf([mount()], DAEMON, id))
    rules = { sealed: { state: "absent" }, unsealed: parseRulesBlock({ defaults: { "*": "ask", rules: { [D]: "deny" } } }) as never } as RulesInput
    let harnessCards = 0
    installHarnessRequests({ open: () => { harnessCards += 1; return true }, has: () => false, waiting: () => false, whenQueueLeft: async () => {} } as unknown as HarnessRequests)
    const state = { parked: true, answers: [] as string[] }
    await gateHarnessPrompt(gate(), { sessionId: SESSION, harness: "claude-code", nameProved: true, toolName: "mcp__agentproto__config_set", toolCallId: "tc1", options: ONCE_AND_NO, command: undefined, rawInput: {}, held: true, hookDeny: undefined }, { parked: () => state.parked, park: () => {}, answer: d => { state.answers.push(d) }, say: () => {} })
    expect(state.answers).toEqual([])
  })
})
