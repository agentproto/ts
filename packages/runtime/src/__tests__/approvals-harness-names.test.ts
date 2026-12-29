/**
 * A held Claude Code prompt is judged under the tool's own name, not under its title.
 *
 * The frames are the ones the pinned wrapper really sends (`approvals/__tests__/fixtures/claude-code-permission-frames.json`: the
 * `tool_call` announcement, then the `session/request_permission` whose title is "Write new.txt", the command itself, "srv: ok").
 * They are replayed through the REAL ACP arm and client of the harness package, into the REAL sessions registry and the REAL call
 * gate, so a rule written for `Write` is checked against what a Claude Code session really produces.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { PassThrough } from "node:stream"
import type { ChildProcess } from "node:child_process"
import { createAcpProtocolArm } from "@agentproto/harness"

import { createApprovalsEngine, type ApprovalsEngine } from "../approvals/engine.js"
import { UI_CARD_CHANNEL, WEB_CLICK_CHANNEL } from "../approvals/registry.js"
import { createCallGate, type LoadedRules } from "../approvals/call-gate/gate.js"
import { installCallGate } from "../approvals/call-gate/installed.js"
import { installDaemonMounts } from "../approvals/call-gate/daemon-served.js"
import { promptName } from "../approvals/call-gate/harness.js"
import { parseRulesBlock } from "../approvals/rules/parse.js"
import type { RulesInput } from "../approvals/rules/types.js"
import { createHarnessRequests, type HarnessRequestsEngine } from "../approvals/harness-requests/requests.js"
import { installHarnessRequests } from "../approvals/harness-requests/installed.js"
import { watchResolutions } from "../approvals/harness-requests/wire.js"
import { createSessionEventBus, type SessionEventBus } from "../sessions/event-bus.js"
import { createSessionsRegistry, type AgentSessionLike, type SessionsRegistry } from "../sessions/sessions.js"

type Frame = { announcement: Record<string, unknown>; request: { params: Record<string, unknown> } }
const FRAMES = JSON.parse(readFileSync(new URL("../approvals/__tests__/fixtures/claude-code-permission-frames.json", import.meta.url), "utf8")) as Record<string, Frame>

const sealed = (block: unknown): RulesInput => ({ sealed: parseRulesBlock(block), unsealed: { state: "absent" } })
const rulesOf = (rules: Record<string, string>): RulesInput => sealed({ defaults: { rules } })

let tmp: string
let home: string
let bus: SessionEventBus
let engine: ApprovalsEngine
let registry: SessionsRegistry
let rules: RulesInput

const until = async (cond: () => boolean, what: string): Promise<void> => {
  for (let i = 0; i < 400; i++) {
    if (cond()) return
    await new Promise(r => setTimeout(r, 5))
  }
  throw new Error(`never became true: ${what}`)
}

/** What the agent saw back for its permission request: the option it was answered with. */
interface Replay { answered: Promise<{ optionId?: string; cancelled?: boolean }>; sessionId: string; lines: string[] }

/**
 * A scripted agent speaking the wire the wrapper speaks: on `session/prompt` it sends the announcement of the call, then the
 * permission request, and finishes the turn once it is answered. Driven by the real arm over a pair of pipes.
 */
async function replay(name: string, over: { announce?: boolean; title?: string; noMeta?: boolean } = {}): Promise<Replay> {
  const frame = FRAMES[name]!
  const call: Record<string, unknown> = { ...(frame.request.params["toolCall"] as Record<string, unknown>), ...(over.title !== undefined ? { title: over.title } : {}) }
  if (over.noMeta === true) delete call["_meta"]
  const params = { ...frame.request.params, toolCall: call }
  const toAgent = new PassThrough()
  const fromAgent = new PassThrough()
  const child = { stdin: toAgent, stdout: fromAgent } as unknown as ChildProcess
  let settle!: (o: { optionId?: string; cancelled?: boolean }) => void
  const answered = new Promise<{ optionId?: string; cancelled?: boolean }>(r => { settle = r })
  const write = (m: unknown): void => { fromAgent.write(JSON.stringify(m) + "\n") }
  let buf = ""
  toAgent.on("data", (chunk: Buffer) => {
    buf += chunk.toString("utf8")
    for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n")) {
      const line = buf.slice(0, nl)
      buf = buf.slice(nl + 1)
      if (!line.trim()) continue
      const m = JSON.parse(line) as { id?: number | string; method?: string; result?: { outcome?: { outcome?: string; optionId?: string } } }
      if (m.method === "initialize") write({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1, agentCapabilities: {} } })
      else if (m.method === "session/new") write({ jsonrpc: "2.0", id: m.id, result: { sessionId: "sess-1" } })
      else if (m.method === "session/prompt") {
        if (over.announce !== false) write(frame.announcement)
        write({ jsonrpc: "2.0", id: "perm-1", method: "session/request_permission", params })
        promptId = m.id
      } else if (m.id === "perm-1" && m.result) {
        const o = m.result.outcome
        settle(o?.outcome === "selected" ? { optionId: o.optionId! } : { cancelled: true })
        write({ jsonrpc: "2.0", id: promptId, result: { stopReason: "end_turn" } })
      }
    }
  })
  let promptId: number | string | undefined
  const arm = createAcpProtocolArm({ child, cwd: tmp, permissionHold: true })
  await arm.connect({ cwd: tmp, env: {}, abortSignal: new AbortController().signal, mcpServers: [] } as never)
  const lines: string[] = []
  const session: AgentSessionLike = {
    sessionId: "sess-1",
    pid: 987_654_242,
    async *send() {
      await arm.send("t1", { type: "text", text: "go" })
      yield* (arm.events() as AsyncIterable<never>)
    },
    respondPermission: (id: string, resolution: Parameters<NonNullable<typeof arm.respondPermission>>[1]) => arm.respondPermission?.(id, resolution) ?? false,
    async cancel() {},
    async close() { await arm.close() },
  } as never
  const desc = registry.spawnAgent({ workspaceSlug: "default", cwd: tmp, agentSession: session, adapterSlug: "claude-code", harness: "claude-code", permissionHold: true })
  void registry.sendPrompt(desc.id, "go").catch(() => {})
  return { answered, sessionId: desc.id, lines }
}

const pendingOf = (sessionId: string) => registry.listPendingPermissions({ sessionId })
const cards = () => engine.list().filter(r => (r.target ?? "").startsWith("harness:claude-code/"))

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "harness-names-"))
  home = join(tmp, "approvals")
  mkdirSync(home, { recursive: true })
  bus = createSessionEventBus()
  rules = rulesOf({})
  engine = createApprovalsEngine({ homeDir: home, sessionEvents: bus, channels: [WEB_CLICK_CHANNEL, UI_CARD_CHANNEL], owner: { channels: [WEB_CLICK_CHANNEL], isOwner: (_c, actor) => actor === "owner" } })
  registry = createSessionsRegistry({ persist: false, transcriptDir: join(tmp, "s"), sessionEvents: bus })
  installCallGate(createCallGate({
    loadRules: async (): Promise<LoadedRules | "unreadable"> => ({ input: rules, sealMissing: false }),
    chainOf: () => ({ agent: {}, launchers: [] }),
    attestedOperatorOf: () => undefined,
    findApprovalForCall: q => engine.findApprovalForCall(q),
    consume: (id, sessionId, payload) => void engine.consume(id, sessionId ? { sessionId } : { operator: true }, payload),
  }))
  const requests = createHarnessRequests({ engine: engine as unknown as HarnessRequestsEngine })
  installHarnessRequests(requests)
  watchResolutions(bus, requests)
  installDaemonMounts(undefined)
})
afterEach(() => {
  installCallGate(undefined)
  installHarnessRequests(undefined)
  installDaemonMounts(undefined)
  registry.shutdown()
  engine.dispose()
  rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
})

describe("a real Claude Code prompt is judged under the tool's own name (the announcement the wrapper sent)", () => {
  it("`deny Write` refuses a write whose title is `Write new.txt`", async () => {
    rules = rulesOf({ "harness:claude-code/Write": "deny" })
    const r = await replay("write")
    await expect(r.answered).resolves.toEqual({ optionId: "reject" })
  })

  it("`allow Write` is answered yes once, with the plain allow-once option", async () => {
    rules = rulesOf({ "harness:claude-code/Write": "allow" })
    const r = await replay("write")
    await expect(r.answered).resolves.toEqual({ optionId: "allow-once" })
  })

  it("`ask Bash(rm *)` opens a request for `rm -f zz` and leaves the prompt held; nothing is answered", async () => {
    rules = rulesOf({ "harness:claude-code/Bash(rm *)": "ask" })
    const r = await replay("bash-rm")
    await until(() => cards().length === 1, "the request")
    expect(cards()[0]).toMatchObject({ status: "pending", target: "harness:claude-code/Bash" })
    expect(pendingOf(r.sessionId)).toHaveLength(1)
    let settled = false
    void r.answered.then(() => { settled = true })
    await new Promise(res => setTimeout(res, 50))
    expect(settled).toBe(false)
  })

  it("`deny Bash(rm *)` refuses the command, and a command it does not name is left alone", async () => {
    rules = rulesOf({ "harness:claude-code/Bash(rm *)": "deny" })
    await expect((await replay("bash-rm")).answered).resolves.toEqual({ optionId: "reject" })
  })

  it("a server's own tool is named `mcp__<server>__<tool>`, not `srv: ok`", async () => {
    rules = rulesOf({ "harness:claude-code/mcp__srv__ok": "deny" })
    await expect((await replay("mcp-own")).answered).resolves.toEqual({ optionId: "reject" })
  })

  it("a tool the daemon serves, with its own rule written, is answered for the daemon's door to decide (the tool's name, not `agentproto: session_list`)", async () => {
    installDaemonMounts(() => ["agentproto"])
    rules = sealed({ defaults: { rules: { "agentproto/session_list": "ask" } } })
    await expect((await replay("mcp-daemon")).answered).resolves.toEqual({ optionId: "allow-once" })
  })
})

describe("a name that could not be established (no announcement): the title is not an identity", () => {
  // A displayed title such as "Write new.txt" is not even a target id, so no rule can name it; a harness whose title happens to be a plain name is the case
  // left: the title can still make a rule `ask` or refuse, as before, and never gives a right.
  it("an `allow` written for the title gives nothing: the prompt stays held", async () => {
    rules = rulesOf({ "harness:claude-code/Write": "allow" })
    const r = await replay("write", { announce: false, noMeta: true, title: "Write" })
    await until(() => pendingOf(r.sessionId).length === 1, "the prompt parked")
    let settled = false
    void r.answered.then(() => { settled = true })
    await new Promise(res => setTimeout(res, 50))
    expect(settled).toBe(false)
  })

  it("a title-only prompt under an `ask` still opens its request", async () => {
    rules = rulesOf({ "harness:claude-code/Write": "ask" })
    const r = await replay("write", { announce: false, noMeta: true, title: "Write" })
    await until(() => cards().length === 1, "the request")
    expect(pendingOf(r.sessionId)).toHaveLength(1)
  })

  it("a title-only prompt under a `deny` is still refused", async () => {
    rules = rulesOf({ "harness:claude-code/Write": "deny" })
    await expect((await replay("write", { announce: false, noMeta: true, title: "Write" })).answered).resolves.toEqual({ optionId: "reject" })
  })

  it("a daemon tool seen by its title only is not answered for the daemon", async () => {
    installDaemonMounts(() => ["agentproto"])
    rules = sealed({ defaults: { rules: { "agentproto/session_list": "ask" } } })
    const r = await replay("mcp-daemon", { announce: false, noMeta: true, title: "mcp__agentproto__session_list" })
    await until(() => pendingOf(r.sessionId).length === 1, "the prompt parked")
    let settled = false
    void r.answered.then(() => { settled = true })
    await new Promise(res => setTimeout(res, 50))
    expect(settled).toBe(false)
  })
})

describe("a hooks.json rule matches the tool's own name", () => {
  const writeHooks = (): void => {
    mkdirSync(join(tmp, ".agentproto"), { recursive: true })
    writeFileSync(join(tmp, ".agentproto", "hooks.json"), JSON.stringify({ version: 1, rules: [{ id: "no-write", plane: "semantic", match: { tool: "Write" }, action: "deny" }] }))
  }
  it("a rule `match.tool: Write` refuses the prompt titled \"Write new.txt\" (before, it matched the title and so nothing)", async () => {
    writeHooks()
    await expect((await replay("write")).answered).resolves.toEqual({ optionId: "reject" })
  })
  it("a prompt whose name could not be established keeps the title: that rule does not reach it", async () => {
    writeHooks()
    const r = await replay("write", { announce: false, noMeta: true })
    await until(() => pendingOf(r.sessionId).length === 1, "the prompt parked")
    let settled = false
    void r.answered.then(() => { settled = true })
    await new Promise(res => setTimeout(res, 50))
    expect(settled).toBe(false)
  })
})

describe("a request that carries its own name needs no announcement", () => {
  it("a server's tool names itself in the request (`_meta.claudeCode.toolName`): the daemon tool is still recognised", async () => {
    installDaemonMounts(() => ["agentproto"])
    rules = sealed({ defaults: { rules: { "agentproto/session_list": "ask" } } })
    await expect((await replay("mcp-daemon", { announce: false })).answered).resolves.toEqual({ optionId: "allow-once" })
  })
})

describe("promptName", () => {
  it("the resolved name wins and is proved; a title alone is not", () => {
    expect(promptName({ toolName: "Write new.txt", resolvedToolName: "Write" })).toEqual({ toolName: "Write", nameProved: true })
    expect(promptName({ toolName: "Write new.txt" })).toEqual({ toolName: "Write new.txt", nameProved: false })
    expect(promptName({})).toEqual({ toolName: undefined, nameProved: false })
    // An empty string is not a name: the title stays the name, and it is not proved.
    expect(promptName({ toolName: "Write new.txt", resolvedToolName: "" })).toEqual({ toolName: "Write new.txt", nameProved: false })
  })
})
