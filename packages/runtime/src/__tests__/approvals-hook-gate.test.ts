/**
 * A `gate` of hooks.json may refuse, never approve: after a passing command only a rule of `approvals.rules` that allows
 * (or a granted exception) approves, any other prompt stays held. Real registry, real shell command.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"

const configOverride = vi.hoisted(() => ({ value: undefined as Record<string, unknown> | undefined }))
vi.mock("../config/config.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../config/config.js")>()
  return { ...actual, loadConfig: vi.fn(async (...a: Parameters<typeof actual.loadConfig>) => configOverride.value ?? actual.loadConfig(...a)) }
})
import { createOrchestratorMcpServerFactory, createScopeTokenRegistry } from "../orchestration/orchestrator-gateway.js"
import { createSessionEventBus } from "../sessions/event-bus.js"
import { createEventRing } from "../event-ring.js"
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { createSessionsRegistry, type AgentSessionLike } from "../sessions/sessions.js"
import { createCallGate, type LoadedRules } from "../approvals/call-gate/gate.js"
import { delegateMayApprove, ruledPermissionOf } from "../approvals/call-gate/ruled-permissions.js"
import { expectHookGate, awaitHookGate, settleHookGate } from "../approvals/call-gate/hook-gate.js"
import { installCallGate } from "../approvals/call-gate/installed.js"
import { parseRulesBlock } from "../approvals/rules/parse.js"
import type { RulesInput } from "../approvals/rules/types.js"

const OPTIONS = [
  { optionId: "opt-once", name: "Allow once", kind: "allow_once" },
  { optionId: "opt-reject", name: "Reject", kind: "reject_once" },
]
let tmp: string
let workspace: string
let rules: RulesInput | "unreadable" | undefined
let loads = 0
let consumed: string[] = []
let consumeFails = false
let approvalFound: { record: { id: string } ; class: "exception" | "ordinary" } | undefined

const none: RulesInput = { sealed: { state: "absent" }, unsealed: { state: "absent" } }
const sealed = (block: unknown): RulesInput => ({ sealed: parseRulesBlock(block), unsealed: { state: "absent" } })

/** A command that ends when the test says so: it exits with `exitCode` once the file `release` exists. */
function writeControlledGate(exitCode: number): { release: string; done: string } {
  const release = join(tmp, "release")
  const done = join(tmp, "done")
  // It ends on its own: when the test releases it, when the folder is gone (the test is over), or after 30 s at the latest, so a test that fails early leaves no process behind.
  writeGate(exitCode, 0, `const f=require("fs");const dir=${JSON.stringify(tmp)};setTimeout(()=>process.exit(3),30000).unref();const t=setInterval(()=>{if(!f.existsSync(dir))process.exit(3);if(f.existsSync(${JSON.stringify(release)})){clearInterval(t);f.writeFileSync(${JSON.stringify(done)},"");process.exit(${exitCode})}},10)`)
  return { release, done }
}

/** What `permissions_respond` asks of a delegate that is not the requester, for the mark this prompt carries now. */
const delegateVerdict = async (id: string) => {
  const info = ruledPermissionOf(id)
  if (info === undefined) return { ok: true as const }
  return delegateMayApprove(info, { operator: "operator:other", requesterOperator: "operator:writer", parentOperator: undefined, resolveDelegation: undefined, nowMs: Date.now() })
}

function writeGate(exitCode: number, delayMs = 0, script?: string): void {
  mkdirSync(join(workspace, ".agentproto"), { recursive: true })
  writeFileSync(join(workspace, ".agentproto", "hooks.json"), JSON.stringify({ version: 1, rules: [{ id: "push-gate", plane: "semantic", match: { tool: "Bash", command: "^git push" }, action: "gate", gate: { command: "node", args: ["-e", script ?? (delayMs > 0 ? `setTimeout(() => process.exit(${exitCode}), ${delayMs})` : `process.exit(${exitCode})`)] } }] }))
  writeFileSync(join(workspace, ".agentproto", "allowed-commands.json"), JSON.stringify({ version: 1, commands: ["node"] }))
}

const until = async (what: string, ok: () => boolean): Promise<void> => {
  for (let i = 0; i < 1500 && !ok(); i++) await new Promise(r => setTimeout(r, 20))
  if (!ok()) throw new Error(`timed out waiting for ${what}`)
}

/** Starts the prompt and returns at once: `ended()` waits for what the session shows, never for a fixed delay. */
function start(id: string, parentId?: string) {
  const responded: Array<{ requestId: string; resolution: unknown }> = []
  let release: (() => void) | null = null
  const session: AgentSessionLike = {
    sessionId: id,
    pid: 987_654_242,
    async *send() {
      yield { kind: "agent-prompt", toolCallId: id, toolName: "Bash", resolvedToolName: "Bash", text: 'Allow "Bash"?', options: OPTIONS, rawInput: { command: "git push origin main" } }
      await new Promise<void>(r => { release = r })
      yield { kind: "turn-end", reason: "completed" }
    },
    respondPermission(rid, resolution) { responded.push({ requestId: rid, resolution }); release?.(); return true },
    async cancel() {},
    async close() { release?.() },
  }
  const registry = createSessionsRegistry({ persist: false, transcriptDir: join(tmp, "sessions") })
  const parent = parentId === undefined ? undefined : registry.spawnAgent({ workspaceSlug: "default", cwd: workspace, agentSession: { sessionId: "lead", async *send() { return }, async cancel() {}, async close() {} }, adapterSlug: "mock", depth: 0, operator: "operator:lead", operatorProved: true })
  const desc = registry.spawnAgent({ workspaceSlug: "default", cwd: workspace, agentSession: session, adapterSlug: "claude-code", permissionHold: true, label: "held", ...(parent !== undefined ? { parentSessionId: parent.id, depth: 1, operator: "operator:worker", operatorProved: true } : {}) })
  void registry.sendPrompt(desc.id, "go").catch(() => {})
  const tail = (): string[] => registry.readOutputTail(desc.id, 80)
  return {
    registry, responded, tail, sessionId: desc.id, parentId: parent?.id ?? "",
    /** An answer reached the driver, or the prompt said it stays held (a held prompt says so). */
    ended: () => until("an answer or a held prompt", () => responded.length > 0 || tail().some(l => /stays held/.test(l))),
  }
}

/** The one held prompt, by the id the daemon gave it; empty when none is held. */
const heldId = (registry: ReturnType<typeof createSessionsRegistry>): string => registry.listPendingPermissions()[0]?.id ?? ""

async function run(id: string) {
  const s = start(id)
  await s.ended()
  return { registry: s.registry, responded: s.responded }
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "hook-gate-"))
  workspace = join(tmp, "ws")
  mkdirSync(workspace, { recursive: true })
  rules = undefined
  loads = 0
  consumed = []
  consumeFails = false
  configOverride.value = undefined
  approvalFound = undefined
  installCallGate(createCallGate({
    loadRules: async (): Promise<LoadedRules | "unreadable"> => (loads++, rules === "unreadable" ? "unreadable" : { input: rules ?? none, sealMissing: false }),
    chainOf: () => ({ agent: { operator: "operator:writer" }, launchers: [] }),
    attestedOperatorOf: () => "operator:writer",
    findApprovalForCall: () => approvalFound,
    consume: id => { if (consumeFails) throw new Error("approval already used"); consumed.push(id) },
  }))
})
afterEach(() => {
  installCallGate(undefined)
  // Let a command still waiting for its signal end now: it would otherwise wait for the folder to go.
  try { writeFileSync(join(tmp, "release"), "") } catch { /* the folder is already gone */ }
  rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
})

describe("a hooks.json gate never lifts a rule, and a failing one refuses even where a rule allows", () => {
  it("a rule `ask` for the owner: the prompt stays held, nothing is approved", async () => {
    rules = sealed({ defaults: { "*": "ask", approver: ["owner"] } })
    writeGate(0)
    const { registry, responded } = await run("tc-ask")
    expect(responded).toEqual([])
    expect(registry.listPendingPermissions()).toHaveLength(1)
    registry.shutdown()
  })

  it("a rule `deny`: refused, with a passing gate", async () => {
    rules = sealed({ defaults: { "*": "deny" } })
    writeGate(0)
    const { registry, responded } = await run("tc-deny")
    expect(responded).toHaveLength(1)
    expect(responded[0]).toMatchObject({ requestId: "tc-deny", resolution: { optionId: "opt-reject" } })
    registry.shutdown()
  })

  it("rules that cannot be read: the prompt stays held, with a passing gate", async () => {
    rules = "unreadable"
    writeGate(0)
    const { registry, responded } = await run("tc-unreadable")
    expect(responded).toEqual([])
    expect(registry.listPendingPermissions()).toHaveLength(1)
    registry.shutdown()
  })

  it("a rule `allow` does not outrun a failing command: refused", async () => {
    rules = sealed({ defaults: { "*": "allow" } })
    writeGate(1)
    const { registry, responded } = await run("tc-allow-fail")
    expect(responded).toHaveLength(1)
    expect(responded[0]).toMatchObject({ requestId: "tc-allow-fail", resolution: { optionId: "opt-reject" } })
    registry.shutdown()
  })

  it("a rule `allow` with a passing command: approved, once", async () => {
    rules = sealed({ defaults: { "*": "allow" } })
    writeGate(0)
    const { registry, responded } = await run("tc-allow-pass")
    expect(responded).toEqual([{ requestId: "tc-allow-pass", resolution: { optionId: "opt-once" } }])
    registry.shutdown()
  })

  it("a rule `deny` answers at once: the refusal comes before the command ends, and the command is let finish before the folder goes", async () => {
    rules = sealed({ defaults: { "*": "deny" } })
    const { release, done } = writeControlledGate(0)
    const s = start("tc-slow")
    await until("the refusal", () => s.responded.length > 0)
    expect(s.responded[0]).toMatchObject({ resolution: { optionId: "opt-reject" } })
    expect(existsSync(release)).toBe(false)
    writeFileSync(release, "")
    await until("the command to end", () => existsSync(done))
    s.registry.shutdown()
  })

  it("no written rule: a passing gate approves nothing, the prompt stays held", async () => {
    rules = undefined
    writeGate(0)
    const { registry, responded } = await run("tc-none")
    expect(responded).toEqual([])
    expect(registry.listPendingPermissions().map(p => p.id)).toEqual(["tc-none"])
    registry.shutdown()
  })

  it("a failing gate refuses, whatever the rule says", async () => {
    rules = sealed({ defaults: { "*": "ask", approver: ["owner"] } })
    writeGate(1)
    const { registry, responded } = await run("tc-fail")
    expect(responded).toHaveLength(1)
    expect(responded[0]).toMatchObject({ requestId: "tc-fail", resolution: { optionId: "opt-reject" } })
    registry.shutdown()
  })
})

describe("the rules are read again after the command, and the answer of that second reading is the one applied", () => {
  it("while the command runs a delegate is told to retry; allow, then ask for the owner, command passes: no answer, a delegate that is not named is refused", async () => {
    rules = sealed({ defaults: { "*": "allow" } })
    const { release, done } = writeControlledGate(0)
    const s = start("tc-allow-then-ask")
    await until("the first reading of the rules", () => loads > 0)
    await until("the prompt to be marked while the command runs", () => ruledPermissionOf(heldId(s.registry))?.state === "checking")
    expect(await delegateVerdict(heldId(s.registry))).toMatchObject({ ok: false, code: "retry" })
    rules = sealed({ defaults: { "*": "ask", approver: ["owner"] } })
    writeFileSync(release, "")
    await s.ended()
    await until("the command to end", () => existsSync(done))
    expect(s.responded).toEqual([])
    expect(s.registry.listPendingPermissions()).toHaveLength(1)
    expect(ruledPermissionOf(heldId(s.registry))?.state).toBe("ruled")
    expect(await delegateVerdict(heldId(s.registry))).toMatchObject({ ok: false, code: "not_a_responder" })
    s.registry.shutdown()
  })

  it("allow, then deny during the command: refused, and nothing is left for anyone to approve", async () => {
    rules = sealed({ defaults: { "*": "allow" } })
    const { release, done } = writeControlledGate(0)
    const s = start("tc-allow-then-deny")
    await until("the first reading of the rules", () => loads > 0)
    rules = sealed({ defaults: { "*": "deny" } })
    writeFileSync(release, "")
    await until("a refusal", () => s.responded.length > 0)
    await until("the command to end", () => existsSync(done))
    expect(s.responded[0]).toMatchObject({ requestId: "tc-allow-then-deny", resolution: { optionId: "opt-reject" } })
    expect(s.responded).toHaveLength(1)
    expect(s.registry.listPendingPermissions()).toEqual([])
    s.registry.shutdown()
  })

  it("an `ask` for a delegate: the delegate is told to retry while the command runs, and a failing command refuses", async () => {
    rules = sealed({ defaults: { "*": "ask", approver: ["delegate"] } })
    const { release, done } = writeControlledGate(1)
    const s = start("tc-ask-delegate-fail")
    await until("the prompt to be marked while the command runs", () => ruledPermissionOf(heldId(s.registry))?.state === "checking")
    expect(await delegateVerdict(heldId(s.registry))).toMatchObject({ ok: false, code: "retry" })
    writeFileSync(release, "")
    await until("a refusal", () => s.responded.length > 0)
    await until("the command to end", () => existsSync(done))
    expect(s.responded).toHaveLength(1)
    expect(s.responded[0]).toMatchObject({ requestId: "tc-ask-delegate-fail", resolution: { optionId: "opt-reject" } })
    s.registry.shutdown()
  })

  it("an `ask` for a delegate, command passes: the mark names the delegate once the command is over, and nothing is answered", async () => {
    rules = sealed({ defaults: { "*": "ask", approver: ["delegate"] } })
    const { release, done } = writeControlledGate(0)
    const s = start("tc-ask-delegate-pass")
    await until("the prompt to be marked while the command runs", () => ruledPermissionOf(heldId(s.registry))?.state === "checking")
    writeFileSync(release, "")
    await s.ended()
    await until("the command to end", () => existsSync(done))
    expect(s.responded).toEqual([])
    expect(ruledPermissionOf(heldId(s.registry))?.state).toBe("ruled")
    s.registry.shutdown()
  })

  it("an exception that cannot be used, command passes: the prompt stays held, nothing is approved", async () => {
    rules = sealed({ defaults: { "*": "ask", approver: ["owner"] } })
    approvalFound = { record: { id: "exc-1" }, class: "ordinary" }
    consumeFails = true
    writeGate(0)
    const { registry, responded } = await run("tc-consume-fails")
    expect(responded).toEqual([])
    expect(registry.listPendingPermissions()).toHaveLength(1)
    registry.shutdown()
  })
})

describe("how long a command is waited for", () => {
  afterEach(() => { vi.useRealTimers() })

  it("the wait follows the `timeoutMs` of the gate, with a margin: a command longer than two minutes is still waited for", async () => {
    vi.useFakeTimers()
    expectHookGate("tc-long", 300_000)
    let outcome: boolean | undefined
    const waited = awaitHookGate("tc-long").then(v => { outcome = v })
    await vi.advanceTimersByTimeAsync(200_000)
    expect(outcome).toBeUndefined()
    await settleHookGate(Promise.resolve(), "tc-long", true, { parked: () => false, answer: async () => undefined, say: () => {} })
    await waited
    expect(outcome).toBe(true)
    // With no limit of its own, the default (60 s) plus the margin applies, and silence is a failure.
    expectHookGate("tc-silent")
    const silent = awaitHookGate("tc-silent")
    await vi.advanceTimersByTimeAsync(100_000)
    expect(await silent).toBe(false)
  })
})

/** The real `permissions_respond`, called from the session that launched the held one, with a delegation that covers the target. */
async function respondAs(registry: ReturnType<typeof createSessionsRegistry>, parentId: string, id: string): Promise<Record<string, unknown>> {
  const factory = createOrchestratorMcpServerFactory({ workspace: process.cwd(), registry, sessionEvents: createSessionEventBus(), eventRing: createEventRing(), approvals: {} as never })
  const scopes = createScopeTokenRegistry()
  const scope = scopes.mint()
  scopes.bindOwner(scope.token, parentId)
  const server = await factory(scope)
  const [a, b] = InMemoryTransport.createLinkedPair()
  await server.connect(b)
  const client = new Client({ name: "t", version: "1" })
  await client.connect(a)
  const out = await client.callTool({ name: "permissions_respond", arguments: { id, decision: "approve" } })
  await client.close()
  return JSON.parse((out.content as Array<{ text: string }>)[0]!.text) as Record<string, unknown>
}

const grantAll = (scope = "harness:*/*") => ({ approvals: { grants: [{ principal: "operator://lead", actions: [{ action: "approval:decide", scope }], ttl_seconds: 3600, granted_at: new Date().toISOString() }] } })

describe("every reading of the rules, with the command of a gate that passes or fails: nobody but the owner answers before the command is over", () => {
  type Row = { name: string; setup: () => void; refusedAtOnce?: boolean; passes: "approved" | "held"; delegateAfterPass?: "approves" | "refused"; exception?: boolean }
  const rows: Row[] = [
    { name: "no rule", setup: () => { rules = undefined }, passes: "held", delegateAfterPass: "approves" },
    { name: "allow", setup: () => { rules = sealed({ defaults: { "*": "allow" } }) }, passes: "approved" },
    { name: "ask the owner", setup: () => { rules = sealed({ defaults: { "*": "ask", approver: ["owner"] } }) }, passes: "held", delegateAfterPass: "refused" },
    { name: "ask a delegate", setup: () => { rules = sealed({ defaults: { "*": "ask", approver: ["delegate"] } }) }, passes: "held", delegateAfterPass: "approves" },
    { name: "an exception granted", setup: () => { rules = sealed({ defaults: { "*": "ask", approver: ["owner"] } }); approvalFound = { record: { id: "exc-1" }, class: "ordinary" } }, passes: "approved", exception: true },
    { name: "deny", setup: () => { rules = sealed({ defaults: { "*": "deny" } }) }, refusedAtOnce: true, passes: "held" },
    { name: "rules that cannot be read", setup: () => { rules = "unreadable" }, passes: "held", delegateAfterPass: "refused" },
  ]

  for (const row of rows) {
    for (const exit of [0, 1] as const) {
      it(`${row.name}, command ${exit === 0 ? "passes" : "fails"}`, async () => {
        row.setup()
        configOverride.value = grantAll()
        const { release, done } = writeControlledGate(exit)
        const id = `tc-${row.name.replace(/\W+/g, "-")}-${exit}`
        const s = start(id, "lead")
        if (row.refusedAtOnce) {
          await until("a refusal", () => s.responded.length > 0)
          expect(s.registry.listPendingPermissions()).toEqual([])
        } else {
          await until("the first reading of the rules", () => loads > 0)
          // (a) while the command runs: the prompt is `checking`, a delegate is told to retry, nothing is answered.
          const held = heldId(s.registry)
          expect(ruledPermissionOf(held)?.state).toBe("checking")
          expect(await respondAs(s.registry, s.parentId, held)).toMatchObject({ error: "retry" })
          expect(s.responded).toEqual([])
        }
        writeFileSync(release, "")
        await s.ended()
        await until("the command to end", () => existsSync(done))
        if (exit === 1 || row.refusedAtOnce) {
          expect(s.responded).toHaveLength(1)
          expect(s.responded[0]).toMatchObject({ resolution: { optionId: "opt-reject" } })
          expect(consumed).toEqual([])
        } else if (row.passes === "approved") {
          expect(s.responded).toEqual([{ requestId: id, resolution: { optionId: "opt-once" } }])
          expect(consumed).toEqual(row.exception ? ["exc-1"] : [])
        } else {
          expect(s.responded).toEqual([])
          expect(s.registry.listPendingPermissions()).toHaveLength(1)
          const held = heldId(s.registry)
          const mark = ruledPermissionOf(held)
          if (mark?.state === "ruled") configOverride.value = grantAll(mark.target)
          const after = await respondAs(s.registry, s.parentId, held)
          if (row.delegateAfterPass === "approves") expect(after).toMatchObject({ ok: true })
          else expect(after).toMatchObject({ error: "not_a_responder" })
        }
        s.registry.shutdown()
      })
    }
  }
})
