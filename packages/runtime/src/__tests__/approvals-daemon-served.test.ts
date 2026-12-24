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
import { forgetRuledPermission } from "../approvals/call-gate/ruled-permissions.js"
import { parseRulesBlock } from "../approvals/rules/parse.js"
import type { RulesInput } from "../approvals/rules/types.js"
import { withToolDenyGate } from "../tools/tool-deny-gate.js"

const DAEMON = "http://127.0.0.1:4100/mcp"
const SESSION = "sess_a"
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
    const state = { parked, answers: [] as string[], said: [] as string[] }
    return { state, io: { parked: () => state.parked, park: () => { state.parked = true }, answer: (d: "approve" | "deny") => { state.answers.push(d) }, say: (l: string) => { state.said.push(l) } } }
  }
  const prompt = (over: Record<string, unknown> = {}) => ({
    sessionId: SESSION, harness: "claude-code", toolName: "mcp__agentproto__config_set", toolCallId: "tc1", command: undefined, rawInput: { key: "k" } as unknown,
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
})
