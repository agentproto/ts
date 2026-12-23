/**
 * Type, origin and state of an approval request: computed by the daemon in a
 * fixed order, derived on read for older records, filterable, and open to a
 * new target space by one row of the space table.
 */

import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("../tools/create-tool-tool.js", async importOriginal => ({
  ...(await importOriginal<typeof import("../tools/create-tool-tool.js")>()),
  describeCreatedToolApproval: async () => ({ title: "Run a created tool", preview: { summary: "x" } }),
}))
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"

import {
  approvalViewOf,
  classifyApproval,
  deriveApprovalState,
  sourceOfRecord,
  sourceOfRequest,
  sourceOfTarget,
  type AppManifestCategories,
} from "../approvals/classification.js"
import { createApprovalsEngine, type ApprovalsEngine } from "../approvals/engine.js"
import { matchesApprovalFilter, UNIDENTIFIED } from "../approvals/filter.js"
import { parseProducerTarget } from "../approvals/producer-target.js"
import { WEB_CLICK_CHANNEL, resetApprovalsRegistryForTests } from "../approvals/registry.js"
import { registerApprovalTools } from "../approvals/tools.js"
import type { ApprovalRecord } from "../approvals/types.js"
import { parseTargetId, TARGET_SPACES as SPACES_TABLE, type TargetSpaceDef } from "../permissions/target-id.js"

// The table is read-only for code; the test adds an invented row to prove a space is one row.
const TARGET_SPACES = SPACES_TABLE as Record<string, TargetSpaceDef>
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
    expect(classifyApproval({ attested: true, kind: "x", target })).toEqual({ category, categoryVerified: true })
  })

  it("a flat space with no default falls to the legacy table, then other, unverified", () => {
    expect(classifyApproval({ attested: true, kind: "forge.key_create", target: "action:thing" })).toEqual({ category: "secret", categoryVerified: false })
    expect(classifyApproval({ attested: true, kind: "zzz", target: "policy:p" })).toEqual({ category: "other", categoryVerified: false })
    expect(classifyApproval({ attested: true, kind: "zzz" })).toEqual({ category: "other", categoryVerified: false })
  })

  it("a requestable target's declaration beats what the host knows and what a caller declares", () => {
    expect(
      classifyApproval({ attested: true, kind: "k", target: "action:pull-request:merge", hostCategory: "install", declaredCategory: "money" }),
    ).toEqual({ category: "code", categoryVerified: true, categoryDeclared: "money" })
  })

  it("what the host knows beats the space; the generic tool never overrides it", () => {
    expect(classifyApproval({ attested: true, kind: "bureau.recipe-write", target: "bureau/write", hostCategory: "browser" })).toEqual({
      category: "browser",
      categoryVerified: true,
    })
  })

  it("collision: an app: target with a declared money type stays a tool unless the manifest declares money", () => {
    const base = { kind: "app-tool:@a/b/t", target: "app:@a/b/t", appId: "@a/b", declaredCategory: "money" as const }
    expect(classifyApproval({ ...base, attested: true })).toEqual({ category: "tool", categoryVerified: true, categoryDeclared: "money" })
    const manifest: AppManifestCategories = { categories: { "app:@a/b/other": "money" } }
    // The manifest uses money for another tool of the app: that is no ground for this call.
    expect(classifyApproval({ ...base, attested: true, manifest })).toEqual({ category: "tool", categoryVerified: true, categoryDeclared: "money" })
    // An entry for this very target that says money: accepted, and unverified for a network caller.
    expect(classifyApproval({ ...base, attested: false, manifest: { categories: { "app:@a/b/t": "money" } } })).toEqual({ category: "money", categoryVerified: false })
    // A manifest that does not declare money refuses the claim.
    expect(classifyApproval({ ...base, attested: true, manifest: { categories: { "app:@a/b/other": "secret" } } })).toEqual({
      category: "tool",
      categoryVerified: true,
      categoryDeclared: "money",
    })
  })

  it("the manifest table of the app wins over a declared value", () => {
    const manifest: AppManifestCategories = { categories: { "app:@a/b/t": "secret" } }
    expect(
      classifyApproval({ attested: true, kind: "k", target: "app:@a/b/t", appId: "@a/b", declaredCategory: "money", manifest }),
    ).toEqual({ category: "secret", categoryVerified: true, categoryDeclared: "money" })
  })

  it("a declared value for an app with no manifest is never accepted", () => {
    expect(classifyApproval({ attested: true, kind: "k", appId: "ghost", declaredCategory: "money" })).toEqual({
      category: "other",
      categoryVerified: false,
      categoryDeclared: "money",
    })
  })
})

describe("origin of an older record", () => {
  const session = { sessionId: "sess_1" }
  it("a kind alone proves nothing: verified only when a session opened the request", () => {
    expect(sourceOfRecord(old({ appId: "ghost", kind: "x" }))).toEqual({ type: "app", id: "ghost", verified: false })
    expect(sourceOfRecord(old({ kind: "app-tool:@a/b/t", requestedBy: session }))).toEqual({ type: "app", id: "@a/b", verified: true })
    expect(sourceOfRecord(old({ kind: "imported-tool:mail/send", requestedBy: session }))).toEqual({ type: "imported", id: "mail", verified: true })
    // The same kinds sent by a caller that was not a session (an HTTP producer) are shown, unverified.
    expect(sourceOfRecord(old({ kind: "app-tool:@a/b/t" }))).toEqual({ type: "app", id: "@a/b", verified: false })
    expect(sourceOfRecord(old({ kind: "bureau.recipe-write" }))).toEqual({ type: "imported", id: "bureau", verified: false })
    // An app claiming a daemon kind is a claim.
    expect(sourceOfRecord(old({ kind: "imported-tool:mail/send", appId: "ghost", requestedBy: session }))).toEqual({ type: "app", id: "ghost", verified: false })
  })

  it("the older Bureau cards (opened by a session, no source field) show the Bureau origin, verified", () => {
    const card = old({ kind: "bureau.recipe-write", requestedBy: session })
    expect(sourceOfRecord(card)).toEqual({ type: "imported", id: "bureau", verified: true })
    expect(approvalViewOf(card).category).toBe("browser")
    expect(matchesApprovalFilter(card, { sourceType: "imported", sourceId: "bureau" })).toBe(true)
    // The same kind from a producer that was not a session is not found by a verified filter, but is listed.
    const forged = old({ kind: "bureau.recipe-write" })
    expect(matchesApprovalFilter(forged, { sourceType: "imported", sourceId: "bureau" })).toBe(false)
    expect(matchesApprovalFilter(forged, { sourceVerified: false })).toBe(true)
  })

  it("a record with nothing to derive from has no source and shows under the unverified filter", () => {
    const card = old({ kind: "send" })
    expect(sourceOfRecord(card)).toBeUndefined()
    expect(matchesApprovalFilter(card, { sourceVerified: false })).toBe(true)
    expect(matchesApprovalFilter(card, { sourceType: "app" })).toBe(false)
    expect(matchesApprovalFilter(card, {})).toBe(true)
  })

  it("a category derived by a reader is never verified", () => {
    expect(approvalViewOf(old({ kind: "app-tool:@a/b/t", requestedBy: session }))).toMatchObject({ category: "tool", categoryVerified: false })
  })
})

describe("a stored value this reader does not know", () => {
  it("reads as other, unverified, and the record stays listed", () => {
    const record = old({
      category: "future" as never,
      categoryVerified: true,
      categoryDeclared: "future" as never,
      source: { type: "pair" as never, id: "p", verified: true },
    })
    const view = approvalViewOf(record)
    expect(view).toMatchObject({ category: "other", categoryVerified: false })
    expect(view.categoryDeclared).toBeUndefined()
    expect(view.source).toBeUndefined()
    expect(matchesApprovalFilter(record, {})).toBe(true)
    expect(matchesApprovalFilter(record, { category: "other" })).toBe(true)
    expect(matchesApprovalFilter(record, { sourceVerified: false })).toBe(true)
  })
})

describe("the identity filter reads the proven identity only", () => {
  const proven = old({ requestedBy: { sessionId: "sess_1" }, originOperator: "operator:brain" })
  const declared = old({ requestedBy: { operator: true }, declaredOperator: "operator:brain", originSessionId: "sess_1" })
  const legacyDeclared = old({ requestedBy: { operator: true }, originOperator: "operator:brain" })
  it("a declared or older-declared identity does not match; unidentified means no proven identity", () => {
    expect(matchesApprovalFilter(proven, { identity: "operator:brain" })).toBe(true)
    expect(matchesApprovalFilter(declared, { identity: "operator:brain" })).toBe(false)
    expect(matchesApprovalFilter(legacyDeclared, { identity: "operator:brain" })).toBe(false)
    expect(matchesApprovalFilter(declared, { identity: UNIDENTIFIED })).toBe(true)
    expect(matchesApprovalFilter(legacyDeclared, { identity: UNIDENTIFIED })).toBe(true)
    expect(matchesApprovalFilter(proven, { identity: UNIDENTIFIED })).toBe(false)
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
    expect(classifyApproval({ attested: true, kind: "x", target: "demo:shop/refund" })).toEqual({ category: "money", categoryVerified: true })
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
    expect(classifyApproval({ attested: true, kind: "x", target: "demo:a/b" })).toEqual({ category: "other", categoryVerified: false })
    expect(sourceOfTarget("demo:a/b")).toBeUndefined()
  })

  it("an unknown space is still refused when a producer names it", () => {
    expect(parseProducerTarget({ target: "zzz:a/b" })).toMatchObject({ ok: false, error: "invalid_target" })
  })
})

describe("what a producer over HTTP may send", () => {
  const MERGE = { repo: "acme/widgets", number: 12, headSha: "a".repeat(40) }

  it("accepts a requestable target, described by the daemon, and an app target of its own app", () => {
    const merge = parseProducerTarget({ target: "action:pull-request:merge", payload: MERGE, category: "money" })
    expect(merge).toMatchObject({ ok: true, target: "action:pull-request:merge", category: "money" })
    expect(merge.ok && merge.described?.title).toBe("Merge acme/widgets#12 at aaaaaaaaaaaa")
    expect(parseProducerTarget({ target: "app:@a/b/t", appId: "@a/b", category: "money" })).toEqual({ ok: true, target: "app:@a/b/t", category: "money" })
    expect(parseProducerTarget({})).toEqual({ ok: true })
  })

  it("refuses every other target, an app target without an equal appId, a bad payload and an unknown category", () => {
    for (const target of ["harness:claude-code/Bash", "workflow:w/s", "mail/send", "agentproto/file_write", "action:thing", "zzz:a/b", "not a target", 4]) {
      expect(parseProducerTarget({ target }), String(target)).toMatchObject({ ok: false })
    }
    expect(parseProducerTarget({ target: "app:@a/b/t" })).toMatchObject({ ok: false, error: "target_app_mismatch" })
    expect(parseProducerTarget({ target: "app:@a/b/t", appId: "@c/d" })).toMatchObject({ ok: false, error: "target_app_mismatch" })
    expect(parseProducerTarget({ target: "action:pull-request:merge", payload: { ...MERGE, extra: 1 } })).toMatchObject({ ok: false, error: "invalid_payload" })
    expect(parseProducerTarget({ category: "banana" })).toMatchObject({ ok: false, error: "invalid_category" })
  })
})

describe("a network caller can never obtain a verified value", () => {
  const net = { attested: false }
  it("steps 1, 3 and 5 give a value that is not verified", () => {
    expect(classifyApproval({ ...net, kind: "k", target: "action:pull-request:merge" })).toEqual({ category: "code", categoryVerified: false })
    expect(classifyApproval({ ...net, kind: "k", target: "mail/send" })).toEqual({ category: "tool", categoryVerified: false })
    expect(classifyApproval({ ...net, kind: "app-tool:x/y" })).toEqual({ category: "tool", categoryVerified: false })
    const manifest: AppManifestCategories = { categories: { "app:@a/b/t": "secret" } }
    expect(classifyApproval({ ...net, kind: "k", target: "app:@a/b/t", appId: "@a/b", manifest })).toEqual({ category: "secret", categoryVerified: false })
  })

  it("the host's own knowledge (step 2) stays verified, whoever carried the request", () => {
    expect(classifyApproval({ ...net, kind: "k", hostCategory: "browser" })).toEqual({ category: "browser", categoryVerified: true })
  })

  it("the origin of an operator call is verified only when the daemon opened the request", () => {
    expect(sourceOfRequest({ attested: false, requester: { operator: true } })).toEqual({ type: "operator", id: "operator", verified: false })
    expect(sourceOfRequest({ attested: true, requester: { operator: true } })).toEqual({ type: "operator", id: "operator", verified: true })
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
    expect(real).toMatchObject({ category: "secret", categoryVerified: false, categoryDeclared: "money" })
    expect(real.source).toEqual({ type: "app", id: "@a/forge", verified: false })
  })

  it("the daemon's own facts are recorded as given; control, reason and voluntary come from the daemon only", () => {
    const rec = open({
      target: "mail/send",
      facts: { attested: true, source: { type: "imported", id: "mail", verified: true }, control: "host", reason: "declared-default", voluntary: true },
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
    // b names a target and c is an operator call with no facts: both are claims.
    expect(ids({ sourceVerified: false })).toEqual([b.id, c.id].sort())
    expect(ids({ state: "pending" })).toHaveLength(3)
    expect(ids({ state: "granted" })).toEqual([])
  })
})

describe("approval_request refuses a type and an origin", () => {
  it("answers an error and opens nothing when category or source is passed", async () => {
    const home = mkdtempSync(join(tmpdir(), "approvals-type-tool-"))
    const engine = createApprovalsEngine({ homeDir: home, sessionEvents: createSessionEventBus(), channels: [WEB_CLICK_CHANNEL] })
    const server = new McpServer({ name: "t", version: "0.0.0" })
    registerApprovalTools(server, { engine, callerSessionId: "sess_a", workspace: "/tmp/ws" })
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
    // A created tool's call is held by the daemon: a control of the host, not the agent's own request.
    const created = await call({ kind: "created_tool_call", payload: { tool: "t", args: {}, toolSha256: "0".repeat(64) } })
    expect(created).toMatchObject({ target: "agentproto/created_tool_call", category: "install", control: "host" })
    expect(created.voluntary).toBeUndefined()
    expect(created.reason).toBeUndefined()
    await client.close()
    engine.dispose()
    rmSync(home, { recursive: true, force: true })
    resetApprovalsRegistryForTests()
  })
})

describe("attestation is stated by the site, never deduced from `facts`", () => {
  let home: string
  let engine: ApprovalsEngine
  let client: Client
  const manifests: Record<string, AppManifestCategories> = { "@a/forge": { categories: { "app-tool:@a/forge/key_create": "secret" } } }
  beforeEach(async () => {
    home = mkdtempSync(join(tmpdir(), "approvals-attest-"))
    engine = createApprovalsEngine({ homeDir: home, sessionEvents: createSessionEventBus(), channels: [WEB_CLICK_CHANNEL], appManifest: id => manifests[id] })
    const server = new McpServer({ name: "t", version: "0" })
    registerApprovalTools(server, { engine, callerSessionId: "sess_m" } as never)
    client = new Client({ name: "c", version: "0" })
    const [a, b] = InMemoryTransport.createLinkedPair()
    await Promise.all([server.connect(a), client.connect(b)])
  })
  afterEach(() => {
    engine.dispose()
    rmSync(home, { recursive: true, force: true })
    resetApprovalsRegistryForTests()
  })
  const ask = async (args: Record<string, unknown>) => {
    const res = (await client.callTool({ name: "approval_request", arguments: args })) as { content: { text: string }[] }
    return JSON.parse(res.content[0]!.text) as Record<string, unknown>
  }

  it("a model naming a kind that reads as a tool target does not get a verified tool", async () => {
    const rec = await ask({ kind: "app-tool:x/y", title: "t", preview: {}, payload: { a: 1 } })
    expect(rec).toMatchObject({ categoryVerified: false })
  })
  it("a model naming an appId and the manifest's kind does not get a verified manifest category", async () => {
    const rec = await ask({ kind: "app-tool:@a/forge/key_create", appId: "@a/forge", title: "t", preview: {}, payload: { a: 1 } })
    expect(rec).toMatchObject({ category: "secret", categoryVerified: false })
  })
  it("its origin stays the tool itself, verified, whatever it names", async () => {
    const rec = await ask({ kind: "app-tool:@a/forge/key_create", appId: "@a/forge", title: "t", preview: {}, payload: { a: 1 } })
    expect(rec.source).toMatchObject({ type: "host", id: "approval_request" })
  })
  it("a model-chosen appId is ignored on an attested path (a requestable target)", async () => {
    const rec = await ask({ target: "action:pull-request:merge", appId: "@a/forge", payload: { repo: "o/n", number: 1, headSha: "a".repeat(40) } })
    expect(rec.appId).toBeUndefined()
    expect(rec).toMatchObject({ category: "code", categoryVerified: true })
  })
  it("a stored manifest value that is not a category falls through to the next steps", () => {
    const manifest = { categories: { "app:@a/b/t": "from-the-future" } } as unknown as AppManifestCategories
    expect(classifyApproval({ kind: "k", attested: true, target: "app:@a/b/t", appId: "@a/b", manifest })).toEqual({ category: "tool", categoryVerified: true })
  })
  it("a kind or target that is a name on the prototype finds no table entry", () => {
    for (const key of ["constructor", "toString", "__proto__", "hasOwnProperty"]) {
      const out = classifyApproval({ kind: key, attested: false, appId: "@a/b", manifest: { categories: {} } })
      expect(out).toEqual({ category: "other", categoryVerified: false })
      expect(classifyApproval({ kind: "k", attested: true, target: key })).toMatchObject({ categoryVerified: false })
    }
  })
  it("facts without the site's word are not attested", () => {
    const rec = engine.request({ kind: "k", title: "t", preview: {}, payload: { n: 1 }, target: "agentproto/file_write", facts: {} } as never, { operator: true })
    expect(rec).toMatchObject({ category: "tool", categoryVerified: false })
  })
})
