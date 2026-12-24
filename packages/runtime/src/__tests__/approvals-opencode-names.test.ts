/**
 * A held OpenCode prompt is judged under the tool's own name (`name` of the announcement and of the request), never under its title.
 *
 * The frames are the ones OpenCode 2.6.7 really sends (`approvals/__tests__/fixtures/opencode-permission-frames.json`).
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
import { gateHarnessPrompt, promptName } from "../approvals/call-gate/harness.js"
import { installCallGate } from "../approvals/call-gate/installed.js"
import { installDaemonMounts } from "../approvals/call-gate/daemon-served.js"
import { parseRulesBlock } from "../approvals/rules/parse.js"
import type { RulesInput } from "../approvals/rules/types.js"
import { createHarnessRequests, type HarnessRequestsEngine } from "../approvals/harness-requests/requests.js"
import { installHarnessRequests } from "../approvals/harness-requests/installed.js"
import { watchResolutions } from "../approvals/harness-requests/wire.js"
import { createRefusalReminder, installRefusalReminder, watchForReminders } from "../approvals/refusal-reminder/index.js"
import { createSessionEventBus, type SessionEventBus } from "../sessions/event-bus.js"
import { createSessionsRegistry, type AgentSessionLike, type SessionsRegistry } from "../sessions/sessions.js"

type Frame = { announcement: Record<string, unknown>; request: Record<string, unknown> }
const FIXTURE = JSON.parse(readFileSync(new URL("../approvals/__tests__/fixtures/opencode-permission-frames.json", import.meta.url), "utf8")) as Record<string, unknown>
const FRAMES = FIXTURE as unknown as Record<string, Frame>
const OPTIONS = FIXTURE.options as unknown[]

const sealed = (block: unknown): RulesInput => ({ sealed: parseRulesBlock(block), unsealed: { state: "absent" } })
const rulesOf = (rules: Record<string, string>): RulesInput => sealed({ defaults: { rules } })

const S_ID = "sess_x"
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
interface Replay { answered: Promise<{ optionId?: string; cancelled?: boolean }>; sessionId: string; prompts: string[] }

/**
 * A scripted OpenCode: on `session/prompt` it announces the call, then asks the permission, and, like OpenCode, ends the turn `cancelled`
 * when the answer is a refusal. A second prompt (the reminder) is answered `end_turn` at once. Driven by the real arm over a pair of pipes.
 */
async function replay(name: string, over: { announce?: "same" | "absent" | "other"; servers?: string[]; requestName?: string } = {}): Promise<Replay> {
  const frame = FRAMES[name]!
  const announcement = JSON.parse(JSON.stringify(frame.announcement)) as { sessionId: string; update: Record<string, unknown> }
  announcement.sessionId = "sess-1"
  if (over.announce === "other") announcement.update.name = "write"
  const request = JSON.parse(JSON.stringify(frame.request)) as { sessionId: string; toolCall: Record<string, unknown> }
  request.sessionId = "sess-1"
  if (over.requestName !== undefined) request.toolCall.name = over.requestName
  const params = { ...request, options: OPTIONS }
  const toAgent = new PassThrough()
  const fromAgent = new PassThrough()
  const child = { stdin: toAgent, stdout: fromAgent } as unknown as ChildProcess
  let settle!: (o: { optionId?: string; cancelled?: boolean }) => void
  const answered = new Promise<{ optionId?: string; cancelled?: boolean }>(r => { settle = r })
  const write = (m: unknown): void => { fromAgent.write(JSON.stringify(m) + "\n") }
  const prompts: string[] = []
  let buf = ""
  let promptId: number | string | undefined
  let turns = 0
  toAgent.on("data", (chunk: Buffer) => {
    buf += chunk.toString("utf8")
    for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n")) {
      const line = buf.slice(0, nl)
      buf = buf.slice(nl + 1)
      if (!line.trim()) continue
      const m = JSON.parse(line) as { id?: number | string; method?: string; params?: { prompt?: Array<{ text?: string }> }; result?: { outcome?: { outcome?: string; optionId?: string } } }
      if (m.method === "initialize") write({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1, agentCapabilities: {} } })
      else if (m.method === "session/new") write({ jsonrpc: "2.0", id: m.id, result: { sessionId: "sess-1" } })
      else if (m.method === "session/prompt") {
        prompts.push((m.params?.prompt ?? []).map(b => b.text ?? "").join(""))
        turns += 1
        if (turns > 1) return void write({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } })
        if (over.announce !== "absent") write({ jsonrpc: "2.0", method: "session/update", params: announcement })
        write({ jsonrpc: "2.0", id: "perm-1", method: "session/request_permission", params })
        promptId = m.id
      } else if (m.id === "perm-1" && m.result) {
        const o = m.result.outcome
        settle(o?.outcome === "selected" ? { optionId: o.optionId! } : { cancelled: true })
        write({ jsonrpc: "2.0", id: promptId, result: { stopReason: o?.optionId === "reject" || o?.outcome === "cancelled" ? "cancelled" : "end_turn" } })
      }
    }
  })
  const arm = createAcpProtocolArm({ child, cwd: tmp, clientInfo: { name: "opencode" }, permissionHold: true })
  await arm.connect({ cwd: tmp, env: {}, abortSignal: new AbortController().signal, mcpServers: (over.servers ?? []).map(name => ({ name, transport: "stdio", ref: "x" })) } as never)
  const session: AgentSessionLike = {
    sessionId: "sess-1",
    pid: 4242,
    async *send(message: unknown) {
      await arm.send(`t${turns + 1}`, { type: "text", text: typeof message === "string" ? message : JSON.stringify(message) })
      yield* (arm.events() as AsyncIterable<never>)
    },
    respondPermission: (id: string, resolution: Parameters<NonNullable<typeof arm.respondPermission>>[1]) => arm.respondPermission?.(id, resolution) ?? false,
    async cancel() {},
    async close() { await arm.close() },
  } as never
  const desc = registry.spawnAgent({ workspaceSlug: "default", cwd: tmp, agentSession: session, adapterSlug: "opencode", harness: "opencode", permissionHold: true })
  void registry.sendPrompt(desc.id, "go").catch(() => {})
  return { answered, sessionId: desc.id, prompts }
}

const pendingOf = (sessionId: string) => registry.listPendingPermissions({ sessionId })
const cards = () => engine.list().filter(r => (r.target ?? "").startsWith("harness:opencode/"))
const stays = async (r: Replay): Promise<boolean> => {
  let settled = false
  void r.answered.then(() => { settled = true })
  await new Promise(res => setTimeout(res, 60))
  return !settled
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "opencode-names-"))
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
  const reminder = createRefusalReminder({ registry, log: () => {} })
  installRefusalReminder(reminder)
  watchForReminders(bus, reminder)
  installDaemonMounts(undefined)
})
afterEach(() => {
  installCallGate(undefined)
  installHarnessRequests(undefined)
  installRefusalReminder(undefined)
  installDaemonMounts(undefined)
  registry.shutdown()
  engine.dispose()
  rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
})

describe("a real OpenCode prompt is read by the rules under the tool's own declared name, and is granted nothing", () => {
  const TOOLS = [["shell", "shell"], ["write", "write"], ["edit", "edit"], ["webfetch", "webfetch"], ["srv_ok", "srv_ok"]] as const
  it.each(TOOLS)("`deny %s` refuses the call (its title is a command, a path, a URL or a name)", async (frame, tool) => {
    rules = rulesOf({ [`harness:opencode/${tool}`]: "deny" })
    await expect((await replay(frame)).answered).resolves.toEqual({ optionId: "reject" })
  })

  it.each(TOOLS)("`ask %s` opens the request and leaves the prompt held", async (frame, tool) => {
    rules = rulesOf({ [`harness:opencode/${tool}`]: "ask" })
    const r = await replay(frame)
    await until(() => cards().length === 1, "the request")
    expect(cards()[0]).toMatchObject({ status: "pending", target: `harness:opencode/${tool}` })
    expect(pendingOf(r.sessionId)).toHaveLength(1)
    expect(await stays(r)).toBe(true)
  })

  it.each(TOOLS)("`allow %s` grants nothing: OpenCode's own question stays held", async (frame, tool) => {
    rules = rulesOf({ [`harness:opencode/${tool}`]: "allow" })
    const r = await replay(frame)
    await until(() => pendingOf(r.sessionId).length === 1, "the prompt parked")
    expect(await stays(r)).toBe(true)
    expect(cards()).toHaveLength(0)
  })

  it("the command of `shell` is read by the rules: `deny shell(echo *)` refuses `echo hi`, `ask shell(echo *)` asks, a command it does not name is left alone", async () => {
    rules = rulesOf({ "harness:opencode/shell(echo *)": "deny" })
    await expect((await replay("shell")).answered).resolves.toEqual({ optionId: "reject" })
    rules = rulesOf({ "harness:opencode/shell(rm *)": "deny" })
    const other = await replay("shell")
    await until(() => pendingOf(other.sessionId).length === 1, "the prompt parked")
    expect(await stays(other)).toBe(true)
  })

  it("the address of `webfetch` is read by the rules (`[url=...]`): deny refuses it, ask asks", async () => {
    rules = rulesOf({ "harness:opencode/webfetch[url=http://127.0.0.1:23456/ping]": "deny" })
    await expect((await replay("webfetch")).answered).resolves.toEqual({ optionId: "reject" })
    rules = rulesOf({ "harness:opencode/webfetch[url=http://127.0.0.1:23456/ping]": "ask" })
    const r = await replay("webfetch")
    await until(() => cards().length === 1, "the request")
    expect(await stays(r)).toBe(true)
  })

  it("a yes on the card of an `ask` is handed to OpenCode for this call, the plain allow-once option, and used up once", async () => {
    rules = rulesOf({ "harness:opencode/shell": "ask" })
    const r = await replay("shell")
    await until(() => cards().length === 1, "the request")
    const card = cards()[0]!
    await engine.decideByChannel(card.id, "approve", WEB_CLICK_CHANNEL, { ipAddress: "1.2.3.4", userAgent: "test" })
    await expect(r.answered).resolves.toEqual({ optionId: "once" })
    await until(() => engine.get(card.id)?.applied === "transmitted", "the answer recorded as delivered")
    expect(engine.get(card.id)).toMatchObject({ status: "consumed", applied: "transmitted" })
    // used up once: a second use of the same yes fails, and the turn that ended normally reminded of nothing
    expect(() => engine.consume(card.id, { sessionId: r.sessionId }, { harness: "opencode", tool: "shell", command: "echo hi" })).toThrow()
    await new Promise(res => setTimeout(res, 80))
    expect(r.prompts).toHaveLength(1)
  })
})

describe("a name that is only declared gives no right, whatever the rules say", () => {
  const prompt = { sessionId: S_ID, harness: "opencode", toolName: "shell", toolCallId: "c1", nameProved: false, command: "echo hi", rawInput: { command: "echo hi" }, options: [{ optionId: "once", kind: "allow_once" }, { optionId: "reject", kind: "reject_once" }], held: true, hookDeny: undefined }
  const io = (answers: unknown[]) => ({ parked: () => true, park: () => {}, answer: (...a: unknown[]) => { answers.push(a); return { ok: true } as never }, say: () => {} })
  it.each([
    ["an allow", { kind: "pass", ruleIds: ["r"] }],
    ["an exception that applies", { kind: "approved", id: "ap1" }],
  ])("%s answers nothing and uses nothing up", async (_label, decision) => {
    const answers: unknown[] = []
    const consumed: unknown[] = []
    const gate = { check: async () => decision, consume: (...a: unknown[]) => consumed.push(a) } as never
    await gateHarnessPrompt(gate, prompt, io(answers))
    expect(answers).toEqual([])
    expect(consumed).toEqual([])
  })
  it("a daemon tool is not answered for the daemon when it is only declared", async () => {
    installDaemonMounts(() => ["agentproto"])
    const answers: unknown[] = []
    const gate = { check: async () => ({ kind: "path" }), consume: () => {} } as never
    await gateHarnessPrompt(gate, { ...prompt, toolName: "agentproto_session_list", rawInput: {} }, io(answers))
    expect(answers).toEqual([])
  })
  it("promptName: the proved name, else the declared one (not proved), else the title", () => {
    expect(promptName({ toolName: "echo hi", resolvedToolName: "shell", declaredToolName: "bash" })).toEqual({ toolName: "shell", nameProved: true })
    expect(promptName({ toolName: "echo hi", declaredToolName: "shell" })).toEqual({ toolName: "shell", nameProved: false })
    expect(promptName({ toolName: "echo hi", declaredToolName: "" })).toEqual({ toolName: "echo hi", nameProved: false })
    expect(promptName({ toolName: "echo hi" })).toEqual({ toolName: "echo hi", nameProved: false })
  })
})

describe("the reason of a refusal reaches the agent whose turn it ended", () => {
  it("a refused call ends the OpenCode turn `cancelled`, and the next message tells the agent why, once", async () => {
    rules = rulesOf({ "harness:opencode/shell": "deny" })
    const r = await replay("shell")
    await expect(r.answered).resolves.toEqual({ optionId: "reject" })
    await until(() => r.prompts.length === 2, "the reminder")
    expect(r.prompts[1]).toContain("refused")
    expect(r.prompts[1]).toContain("Nothing was run")
    await new Promise(res => setTimeout(res, 60))
    expect(r.prompts).toHaveLength(2)
  })
})
