/**
 * A refused approval with a reason becomes a memory PROPOSAL (`memory.captureRefusals`): through the real engine, the real
 * session-event bus, the real config file and the real files store. Every case that expects nothing also refuses a second
 * request the right way, so it fails when nothing is wired at all.
 */
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { parseMemory } from "@agentproto/memory"

import { agentprotoHome } from "../agentproto-home.js"
import { createApprovalsEngine, type ApprovalsEngine, type ApprovalsEngineOptions } from "../approvals/engine.js"
import { ownerProofFromHumans } from "../approvals/owner-proof.js"
import { wireRefusalFeedback, type RefusalFeedback, type RefusalFeedbackOptions } from "../approvals/refusal-feedback.js"
import { defaultMemoryRoot, memoryStoreAt } from "../memory/stores.js"
import { createSessionEventBus, type SessionEventBus } from "../sessions/event-bus.js"
import { declare } from "./caller-scope-fixture.js"

const OWNER = "42"
const OPERATOR = "operator:bookkeeper"
const TOKEN = "sk-live-0123456789abcdef"

type Row = { cwd?: string; operator?: string; meta?: Record<string, string> }

let dir: string
let bus: SessionEventBus
let engine: ApprovalsEngine
let feedback: RefusalFeedback
let rows: Map<string, Row>

function configure(memory: Record<string, unknown> | undefined): void {
  mkdirSync(agentprotoHome(), { recursive: true })
  writeFileSync(join(agentprotoHome(), "config.json"), JSON.stringify({ version: 1, ...(memory ? { memory } : {}) }))
}

function boot(engineOpts: Partial<ApprovalsEngineOptions> = {}, wiring: Partial<RefusalFeedbackOptions> = {}): void {
  engine = createApprovalsEngine({
    homeDir: join(dir, "approvals"),
    sessionEvents: bus,
    channels: ["web_click", "telegram"],
    owner: ownerProofFromHumans([OWNER], "telegram")!,
    ...engineOpts,
  })
  feedback = wireRefusalFeedback({ sessionEvents: bus, approvals: engine, sessions: rows, ...wiring })
}

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "refusal-feedback-")))
  bus = createSessionEventBus()
  rows = new Map<string, Row>([["sess_req", { cwd: dir, meta: {} }]])
  configure({ captureRefusals: true })
})
afterEach(async () => {
  await feedback.idle()
  feedback.dispose()
  engine.dispose()
  rmSync(dir, { recursive: true, force: true })
})

const open = (over: Record<string, unknown> = {}, sessionId = "sess_req") =>
  engine.request({ kind: "send", title: "Send the invoice", preview: {}, payload: { n: Math.random() }, ...over }, { sessionId }).id

/** A request the operator opened on behalf of a session. */
const openFor = (originSessionId: string) =>
  engine.request({ kind: "send", title: "Send the invoice", preview: {}, payload: { n: Math.random() }, originSessionId }, { operator: true }).id

const evidence = (reason: string | undefined, actorId: string | undefined = OWNER) => ({
  ipAddress: "127.0.0.1",
  userAgent: "test",
  ...(actorId ? { actorId } : {}),
  ...(reason !== undefined ? { reason } : {}),
})

const refuse = (id: string, reason?: string) => engine.decideByChannel(id, "deny", "telegram", evidence(reason))

async function proposals(root = defaultMemoryRoot()) {
  await feedback.idle()
  return (await memoryStoreAt(root).list({ proposals: true })).map(r => r.item)
}

const refsOf = async () => (await proposals()).map(p => p.provenance?.ref)

/** The control of a case that expects nothing: one good refusal, which must be the only proposal. */
async function onlyControl(): Promise<void> {
  const control = open()
  await refuse(control, "ask first")
  expect(await refsOf()).toEqual([control])
}

describe("a refusal the owner gave a reason for", () => {
  it("is one proposal with exactly this content, and nothing in force", async () => {
    boot()
    const id = open()
    await refuse(id, "  never send on a Sunday  ")
    const at = engine.get(id)!.decision!.decidedAt
    expect(await proposals()).toEqual([
      {
        schema: "memory/v1",
        slug: `refusal-${id.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`,
        kind: "feedback",
        type: "feedback",
        polarity: "dont",
        title: "Refused: Send the invoice",
        updated_at: at,
        tags: ["global"],
        provenance: { source: "approval-refusal", ref: id, quote: "never send on a Sunday" },
        body: "never send on a Sunday",
      },
    ])
    expect(await memoryStoreAt(defaultMemoryRoot()).list()).toEqual([])
  })

  it("is tagged with the agent the daemon bound, written to that agent's store", async () => {
    const root = join(dir, "agent-store")
    rows.set("sess_req", { cwd: dir, meta: { agentId: "bookkeeper", memoryStoreRoot: root } })
    boot()
    await refuse(open(), "not this client")
    expect((await proposals(root)).map(p => p.tags)).toEqual([["agent:bookkeeper"]])
    expect(await proposals()).toEqual([])
  })

  it("masks a credential in the reason and in the title, in the file on disk", async () => {
    boot()
    await refuse(open({ title: `Post ${TOKEN}` }), `it shows ${TOKEN}`)
    await feedback.idle()
    const folder = join(defaultMemoryRoot(), "proposals")
    const [file, ...more] = readdirSync(folder)
    expect(more).toEqual([])
    const text = readFileSync(join(folder, file!), "utf8")
    expect(text).not.toContain(TOKEN)
    expect(parseMemory(text).provenance?.quote).toBe("it shows [redacted]")
  })

  it("is one proposal for two answers at once, and for the event seen again", async () => {
    boot()
    const id = open()
    const both = await Promise.allSettled([refuse(id, "first"), refuse(id, "second")])
    expect(both.map(r => r.status).sort()).toEqual(["fulfilled", "rejected"])
    bus.emit({ type: "approval:decided", approvalId: id, decision: "denied", channel: "telegram", actorId: OWNER, ts: new Date().toISOString() })
    expect(await refsOf()).toEqual([id])
  })

  it("opened by the operator for an active session, takes neither that session's store nor its agent", async () => {
    const root = join(dir, "agent-store")
    rows.set("sess_origin", { cwd: dir, meta: { agentId: "bookkeeper", memoryStoreRoot: root } })
    boot()
    await refuse(openFor("sess_origin"), "not this one")
    expect((await proposals()).map(p => p.tags)).toEqual([["global"]])
    expect(await proposals(root)).toEqual([])
  })

  it("counts when the owner refuses during a group step they belong to", async () => {
    boot()
    const id = open({ facts: { responders: [{ all: ["owner", "operator://editor"] }, { who: "owner" }] } })
    expect(engine.get(id)?.pendingResponders).toContain("owner")
    await refuse(id, "not without the editor")
    expect((await proposals()).map(p => p.provenance?.quote)).toEqual(["not without the editor"])
  })

  it("inside a node tree stays on the session's node, never widened to the tree", async () => {
    const tree = join(dir, "tree")
    declare(tree, "@acme/root", "root")
    declare(join(tree, "team"), "@acme/demo-app", "company")
    rows.set("sess_req", { cwd: join(tree, "team"), meta: {} })
    boot()
    await refuse(open(), "not from this team")
    expect((await proposals()).map(p => p.tags)).toEqual([["node:@acme/demo-app"]])
  })
})

describe("nothing is proposed", () => {
  it.each([
    ["the setting is absent", undefined],
    ["the setting is off", { captureRefusals: false }],
  ])("when %s", async (_name, memory) => {
    configure(memory)
    boot()
    await refuse(open(), "no")
    expect(await proposals()).toEqual([])
    configure({ captureRefusals: true })
    await onlyControl()
  })

  it.each([
    ["no reason", undefined],
    ["an empty reason", "   "],
  ])("for %s", async (_name, reason) => {
    boot()
    await refuse(open(), reason)
    await onlyControl()
  })

  it("for a delegate's refusal", async () => {
    boot({ resolveDelegation: () => ({ id: "grants[0]" }) })
    const id = open({ approver: "agent", target: "app:@acme/ledger/post" })
    await engine.decideByDelegate(id, { operator: OPERATOR }, "deny", "outside the policy")
    expect(engine.get(id)?.status).toBe("denied")
    await onlyControl()
  })

  it("for a refusal by routing rule (no person answered)", async () => {
    boot()
    const id = open()
    await engine.denyUndelivered(id, "no channel could reach anyone")
    expect(engine.get(id)?.status).toBe("denied")
    await onlyControl()
  })

  it("for a click that proves no one, or a person who is not the owner", async () => {
    boot()
    await engine.decideByChannel(open(), "deny", "web_click", evidence("a daemon token alone", ""))
    await engine.decideByChannel(open(), "deny", "telegram", evidence("a guest", "7"))
    await onlyControl()
  })

  it("for an agent with memory.enabled: false", async () => {
    rows.set("sess_off", { cwd: dir, meta: { memory: "disabled" } })
    boot()
    await refuse(open({}, "sess_off"), "no")
    await onlyControl()
  })

  it("for a request opened by the operator for a session with memory.enabled: false", async () => {
    rows.set("sess_off", { cwd: dir, meta: { memory: "disabled" } })
    boot()
    await refuse(openFor("sess_off"), "no")
    await onlyControl()
  })

  it("for a requester the daemon no longer knows: its scope cannot be derived", async () => {
    const log = vi.fn()
    boot({}, { log })
    const id = open({}, "sess_gone")
    await refuse(id, "no")
    await onlyControl()
    expect(log).toHaveBeenCalledWith(expect.stringContaining(id))
  })
})

describe("a store that fails", () => {
  it("is logged, and the refusal stands", async () => {
    const log = vi.fn()
    const write = vi.fn(() => Promise.reject(new Error("disk full")))
    boot({}, { log, storeAt: () => ({ write }) as never })
    const id = open()
    await expect(refuse(id, "no")).resolves.toMatchObject({ status: "denied" })
    await feedback.idle()
    expect(write).toHaveBeenCalledOnce()
    expect(log).toHaveBeenCalledWith(`approval ${id}: no memory proposal written: disk full`)
  })

  it("never delays the refusal, even when it never answers", async () => {
    let asked!: () => void
    const called = new Promise<void>(resolve => (asked = resolve))
    const write = () => (asked(), new Promise<never>(() => {}))
    boot({}, { storeAt: () => ({ write }) as never })
    await expect(refuse(open(), "no")).resolves.toMatchObject({ status: "denied" })
    await called
    // The write never ends: nothing left for `idle()` in the teardown to wait for.
    feedback.dispose()
    feedback = { idle: async () => {}, dispose: () => {} }
  })
})
