/**
 * Type, origin and state of an approval request: computed by the daemon in a
 * fixed order, derived on read for older records, filterable, and open to a
 * new target space by one row of the space table.
 */

import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"

import {
  approvalViewOf,
  classifyApproval,
  deriveApprovalState,
  sourceOfRecord,
  sourceOfTarget,
  type AppManifestCategories,
} from "../approvals/classification.js"
import { createApprovalsEngine, type ApprovalsEngine } from "../approvals/engine.js"
import { matchesApprovalFilter, UNIDENTIFIED } from "../approvals/filter.js"
import { parseProducerTarget } from "../approvals/producer-target.js"
import { WEB_CLICK_CHANNEL, resetApprovalsRegistryForTests } from "../approvals/registry.js"
import { registerApprovalTools } from "../approvals/tools.js"
import type { ApprovalRecord } from "../approvals/types.js"
import { parseTargetId, TARGET_SPACES } from "../permissions/target-id.js"
import { createSessionEventBus } from "../sessions/event-bus.js"

const old = (over: Partial<ApprovalRecord> = {}): ApprovalRecord => ({
  id: "apr_old",
  kind: "send",
  title: "t",
  preview: {},
  payloadHash: "0".repeat(64),
  status: "pending",
  requestedBy: { operator: true },
  channels: [],
  requestedAt: "2026-12-01T00:00:00.000Z",
  ...over,
})

describe("category: one value per space, in the order of trust", () => {
  it.each([
    ["agentproto/file_write", "tool"],
    ["app:crm/send", "tool"],
    ["crm/send_mail", "tool"],
    ["harness:claude-code/Bash", "tool"],
    ["workflow:release/ship", "workflow"],
  ])("the space of %s gives %s, verified", (target, category) => {
    expect(classifyApproval({ kind: "x", target })).toEqual({ category, categoryVerified: true })
  })

  it("a flat space with no default falls to the legacy table, then other, unverified", () => {
    expect(classifyApproval({ kind: "forge.key_create", target: "action:thing" })).toEqual({ category: "secret", categoryVerified: false })
    expect(classifyApproval({ kind: "zzz", target: "policy:p" })).toEqual({ category: "other", categoryVerified: false })
    expect(classifyApproval({ kind: "zzz" })).toEqual({ category: "other", categoryVerified: false })
  })

  it("a requestable target's declaration beats what the host knows and what a caller declares", () => {
    expect(
      classifyApproval({ kind: "k", target: "action:pull-request:merge", hostCategory: "install", declaredCategory: "money" }),
    ).toEqual({ category: "code", categoryVerified: true, categoryDeclared: "money" })
  })

  it("what the host knows beats the space; the generic tool never overrides it", () => {
    expect(classifyApproval({ kind: "bureau.recipe-write", target: "bureau/write", hostCategory: "browser" })).toEqual({
      category: "browser",
      categoryVerified: true,
    })
  })

  it("collision: an app: target with a declared money type stays a tool unless the manifest declares money", () => {
    const base = { kind: "app-tool:@a/b/t", target: "app:@a/b/t", appId: "@a/b", declaredCategory: "money" as const }
    expect(classifyApproval(base)).toEqual({ category: "tool", categoryVerified: true, categoryDeclared: "money" })
    const manifest: AppManifestCategories = { categories: { "app:@a/b/other": "money" } }
    // The manifest allows money for that app, but no table entry covers this call: the declared value is accepted, unverified.
    expect(classifyApproval({ ...base, manifest })).toEqual({ category: "money", categoryVerified: false })
    // A manifest that does not declare money refuses the claim.
    expect(classifyApproval({ ...base, manifest: { categories: { "app:@a/b/other": "secret" } } })).toEqual({
      category: "tool",
      categoryVerified: true,
      categoryDeclared: "money",
    })
  })

  it("the manifest table of the app wins over a declared value", () => {
    const manifest: AppManifestCategories = { categories: { "app:@a/b/t": "secret" } }
    expect(
      classifyApproval({ kind: "k", target: "app:@a/b/t", appId: "@a/b", declaredCategory: "money", manifest }),
    ).toEqual({ category: "secret", categoryVerified: true, categoryDeclared: "money" })
  })

  it("a declared value for an app with no manifest is never accepted", () => {
    expect(classifyApproval({ kind: "k", appId: "ghost", declaredCategory: "money" })).toEqual({
      category: "other",
      categoryVerified: false,
      categoryDeclared: "money",
    })
  })
})

describe("origin", () => {
  it("an appId sent over HTTP is an unverified app, a derived one is verified", () => {
    expect(sourceOfRecord(old({ appId: "ghost", kind: "x" }))).toEqual({ type: "app", id: "ghost", verified: false })
    expect(sourceOfRecord(old({ kind: "app-tool:@a/b/t" }))).toEqual({ type: "app", id: "@a/b", verified: true })
    expect(sourceOfRecord(old({ kind: "imported-tool:mail/send" }))).toEqual({ type: "imported", id: "mail", verified: true })
    // An app claiming a daemon kind is a claim.
    expect(sourceOfRecord(old({ kind: "imported-tool:mail/send", appId: "ghost" }))).toEqual({ type: "app", id: "ghost", verified: false })
  })

  it("the 30 older Bureau cards (no source field) show the Bureau origin", () => {
    const card = old({ kind: "bureau.recipe-write", requestedBy: { sessionId: "sess_1" } })
    expect(sourceOfRecord(card)).toEqual({ type: "imported", id: "bureau", verified: true })
    expect(approvalViewOf(card).category).toBe("browser")
    expect(matchesApprovalFilter(card, { sourceType: "imported", sourceId: "bureau" })).toBe(true)
  })

  it("a record with nothing to derive from has no source and shows under the unverified filter", () => {
    const card = old({ kind: "send" })
    expect(sourceOfRecord(card)).toBeUndefined()
    expect(matchesApprovalFilter(card, { sourceVerified: false })).toBe(true)
    expect(matchesApprovalFilter(card, { sourceType: "app" })).toBe(false)
    expect(matchesApprovalFilter(card, {})).toBe(true)
  })
})

describe("state is derived, never stored", () => {
  const s = (over: Partial<ApprovalRecord>) => deriveApprovalState(old(over))
  it("reads status, consumedAt, applied, resumption and operationId", () => {
    expect(s({ status: "pending" })).toBe("pending")
    expect(s({ status: "denied" })).toBe("denied")
    expect(s({ status: "expired" })).toBe("expired")
    expect(s({ status: "cancelled" })).toBe("cancelled")
    expect(s({ status: "consumed", consumedAt: "2026-12-02T00:00:00.000Z" })).toBe("consumed")
    expect(s({ status: "consumed" })).toBe("unknown")
    expect(s({ status: "approved" })).toBe("unknown")
    expect(s({ status: "approved", operationId: "op_1" })).toBe("granted")
    expect(s({ status: "approved", operationId: "op_1", applied: "transmitted" })).toBe("transmitted")
    expect(s({ status: "approved", operationId: "op_1", applied: "not_applied" })).toBe("not_applied")
    expect(s({ status: "approved", operationId: "op_1", resumption: { state: "delivered" } })).toBe("delivered")
    expect(s({ status: "approved", operationId: "op_1", resumption: { state: "resumed" } })).toBe("resumed")
    expect(s({ status: "approved", operationId: "op_1", resumption: { state: "decided" } })).toBe("granted")
  })
})

describe("the target space table is the one place that knows a space", () => {
  afterEach(() => {
    delete TARGET_SPACES.demo
  })

  it("one invented row gives parse, category, origin and filter", () => {
    TARGET_SPACES.demo = { prefix: "demo", shape: "scoped", category: "money", sourceType: "app" }
    expect(parseTargetId("demo:shop/refund")).toMatchObject({ space: "demo", scope: "shop", name: "refund" })
    expect(classifyApproval({ kind: "x", target: "demo:shop/refund" })).toEqual({ category: "money", categoryVerified: true })
    expect(sourceOfTarget("demo:shop/refund")).toEqual({ type: "app", id: "shop" })
    const record = old({ target: "demo:shop/refund", source: { type: "app", id: "shop", verified: true } })
    expect(matchesApprovalFilter(record, { space: "demo" })).toBe(true)
    expect(matchesApprovalFilter(record, { space: "app" })).toBe(false)
    expect(matchesApprovalFilter(record, { category: "money", sourceType: "app", sourceId: "shop" })).toBe(true)
  })

  it("a record whose space, category or origin type this reader does not know stays readable and listed", () => {
    const record = old({ kind: "zzz", target: "zzz:a/b" })
    expect(parseTargetId("zzz:a/b")).toBeUndefined()
    expect(approvalViewOf(record)).toMatchObject({ category: "other", categoryVerified: false })
    expect(matchesApprovalFilter(record, {})).toBe(true)
    expect(matchesApprovalFilter(record, { category: "other" })).toBe(true)
    // A row with values this reader does not know reads as other / no origin, unverified.
    TARGET_SPACES.demo = { prefix: "demo", shape: "scoped", category: "from-the-future", sourceType: "pair" }
    expect(classifyApproval({ kind: "x", target: "demo:a/b" })).toEqual({ category: "other", categoryVerified: false })
    expect(sourceOfTarget("demo:a/b")).toBeUndefined()
    // A stored category or source of a newer writer is shown as stored.
    const stored = old({ category: "future" as never, categoryVerified: false, source: { type: "pair" as never, id: "p", verified: true } })
    expect(approvalViewOf(stored).category).toBe("future")
    expect(matchesApprovalFilter(stored, {})).toBe(true)
  })

  it("an unknown space is still refused when a producer names it", () => {
    expect(parseProducerTarget({ target: "zzz:a/b" })).toMatchObject({ ok: false, error: "invalid_target" })
  })
})

describe("what a producer over HTTP may send", () => {
  it("accepts a well-formed target of a producer space and a known category", () => {
    expect(parseProducerTarget({ target: "app:@a/b/t", appId: "@a/b", category: "money" })).toEqual({ ok: true, target: "app:@a/b/t", category: "money" })
    expect(parseProducerTarget({ target: "crm/send" })).toEqual({ ok: true, target: "crm/send" })
    expect(parseProducerTarget({})).toEqual({ ok: true })
  })

  it("refuses the spaces only the daemon opens, an app target naming another app, a malformed target and an unknown category", () => {
    expect(parseProducerTarget({ target: "harness:claude-code/Bash" })).toMatchObject({ ok: false, error: "target_space_reserved" })
    expect(parseProducerTarget({ target: "workflow:w/s" })).toMatchObject({ ok: false, error: "target_space_reserved" })
    expect(parseProducerTarget({ target: "app:@a/b/t", appId: "@c/d" })).toMatchObject({ ok: false, error: "target_app_mismatch" })
    expect(parseProducerTarget({ target: "not a target" })).toMatchObject({ ok: false, error: "invalid_target" })
    expect(parseProducerTarget({ target: 4 })).toMatchObject({ ok: false, error: "invalid_target" })
    expect(parseProducerTarget({ category: "banana" })).toMatchObject({ ok: false, error: "invalid_category" })
  })
})

describe("the engine writes type, origin and state facts at open", () => {
  let home: string
  let engine: ApprovalsEngine
  const registry: Record<string, { operator?: string; label?: string }> = {
    sess_a: { operator: "operator:builder", label: "builder" },
    sess_anon: {},
  }
  const manifests: Record<string, AppManifestCategories> = { "@a/forge": { categories: { "app:@a/forge/key_create": "secret" } } }

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "approvals-type-"))
    engine = createApprovalsEngine({
      homeDir: home,
      sessionEvents: createSessionEventBus(),
      channels: [WEB_CLICK_CHANNEL],
      operatorOfSession: id => registry[id]?.operator,
      appManifest: id => manifests[id],
    })
  })
  afterEach(() => {
    engine.dispose()
    rmSync(home, { recursive: true, force: true })
    resetApprovalsRegistryForTests()
  })

  const open = (input: Record<string, unknown>, requester: ApprovalRecord["requestedBy"] = { operator: true }) =>
    engine.request({ kind: "k", title: "t", preview: {}, payload: { n: Math.random() }, ...input } as never, requester)

  it("an appId invented by HTTP is an unverified app; its declared category needs its manifest", () => {
    const ghost = open({ appId: "ghost", declaredCategory: "money" })
    expect(ghost.source).toEqual({ type: "app", id: "ghost", verified: false })
    expect(ghost).toMatchObject({ category: "other", categoryVerified: false, categoryDeclared: "money" })
    const real = open({ appId: "@a/forge", target: "app:@a/forge/key_create", declaredCategory: "money" })
    expect(real).toMatchObject({ category: "secret", categoryVerified: true, categoryDeclared: "money" })
    expect(real.source).toEqual({ type: "app", id: "@a/forge", verified: false })
  })

  it("the daemon's own facts are recorded as given; control, reason and voluntary come from the daemon only", () => {
    const rec = open({
      target: "imported-x/y".replace("imported-x", "mail"),
      facts: { source: { type: "imported", id: "mail", verified: true }, control: "host", reason: "declared-default", voluntary: true },
    })
    expect(rec).toMatchObject({ control: "host", reason: "declared-default", voluntary: true, category: "tool", categoryVerified: true })
    expect(rec.source).toEqual({ type: "imported", id: "mail", verified: true })
    const bare = open({})
    expect(bare.control).toBeUndefined()
    expect(bare.voluntary).toBeUndefined()
    expect(bare.policyRuleId).toBeUndefined()
    expect(approvalViewOf(bare)).toMatchObject({ control: "unknown", reason: "unknown", state: "pending" })
  })

  it("filters: origin, category, space, session, identity (a relabel changes nothing) and state", () => {
    const a = open({ target: "app:@a/forge/key_create", appId: "@a/forge", facts: { source: { type: "app", id: "@a/forge", verified: true } } }, { sessionId: "sess_a" })
    const b = open({ target: "mail/send" }, { sessionId: "sess_anon" })
    const c = open({ kind: "send" })
    registry.sess_a!.label = "someone-else"
    const ids = (f: Parameters<typeof engine.list>[0]) => engine.list(f).map(r => r.id).sort()
    expect(ids({ sourceType: "app", sourceId: "@a/forge" })).toEqual([a.id])
    expect(ids({ category: "secret" })).toEqual([a.id])
    expect(ids({ category: "tool" })).toEqual([b.id])
    expect(ids({ category: "outbound" })).toEqual([c.id])
    expect(ids({ space: "imported" })).toEqual([b.id])
    expect(ids({ sessionId: "sess_a" })).toEqual([a.id])
    expect(ids({ identity: "operator:builder" })).toEqual([a.id])
    expect(ids({ identity: UNIDENTIFIED })).toEqual([b.id, c.id].sort())
    // b names a target, which is a claim; c is the operator acting directly.
    expect(ids({ sourceVerified: false })).toEqual([b.id])
    expect(ids({ state: "pending" })).toHaveLength(3)
    expect(ids({ state: "granted" })).toEqual([])
  })
})

describe("approval_request refuses a type and an origin", () => {
  it("answers an error and opens nothing when category or source is passed", async () => {
    const home = mkdtempSync(join(tmpdir(), "approvals-type-tool-"))
    const engine = createApprovalsEngine({ homeDir: home, sessionEvents: createSessionEventBus(), channels: [WEB_CLICK_CHANNEL] })
    const server = new McpServer({ name: "t", version: "0.0.0" })
    registerApprovalTools(server, { engine, callerSessionId: "sess_a" })
    const [ct, st] = InMemoryTransport.createLinkedPair()
    await server.connect(st)
    const client = new Client({ name: "t", version: "0.0.0" })
    await client.connect(ct)
    const call = async (args: Record<string, unknown>) => {
      const r = await client.callTool({ name: "approval_request", arguments: { kind: "send", title: "t", preview: {}, payload: { a: 1 }, ...args } })
      return JSON.parse((r.content as Array<{ text?: string }>)[0]!.text ?? "{}")
    }
    expect((await call({ category: "money" })).error).toMatch(/computed by the daemon/)
    expect((await call({ source: { type: "host", id: "x", verified: true } })).error).toMatch(/computed by the daemon/)
    expect(engine.list()).toHaveLength(0)
    const ok = await call({})
    expect(ok).toMatchObject({ category: "outbound", categoryVerified: false, control: "none", reason: "agent-request", voluntary: true })
    expect(ok.source).toEqual({ type: "host", id: "approval_request", verified: true })
    await client.close()
    engine.dispose()
    rmSync(home, { recursive: true, force: true })
    resetApprovalsRegistryForTests()
  })
})
