/**
 * The inbound path: an adapter's answer (`applyReachAnswer`) applied to the
 * judge of its subject. An approval is decided by the engine, as the
 * answering surface's channel and only when the fiche declares it (same AIP-7
 * signature, same single consumption); a parked permission is resolved by
 * the permission judge, fail-closed on anything unrecognized. An adapter
 * never decides by itself.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { createApprovalsEngine, type ApprovalsEngine } from "../approvals/engine.js"
import { UI_CARD_CHANNEL } from "../approvals/registry.js"
import { approvalDedupeKey, applyReachAnswer, permissionDedupeKey, type ReachAnswerJudges } from "../reach/index.js"
import { createSessionsRegistry, type SessionsRegistry } from "../sessions/sessions.js"
import { createSessionEventBus, type SessionEventBus } from "../sessions/event-bus.js"

const payload = { requestId: "req_1" }
const requester = { operator: true } as const

function answer(over: Record<string, unknown> = {}) {
  return {
    actor: { kind: "telegram-callback", id: "1001", verifiedBy: "chat+allowlist" },
    ...over,
  } as never
}

/** The judges a daemon wires today: the real approvals engine, the real
 *  sessions registry — the same instances `index.ts` hands to the bridges. */
function judgesOf(registry: SessionsRegistry): ReachAnswerJudges {
  return {
    permissions: {
      channels: ["telegram"],
      listPendingPermissions: (filter?: { sessionId?: string }) => registry.listPendingPermissions(filter),
      respondPermission: (id, input) => registry.respondPermission(id, input),
    },
  }
}

describe("applyReachAnswer: approvals", () => {
  let home: string
  let bus: SessionEventBus
  let engine: ApprovalsEngine

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "reach-answer-"))
    bus = createSessionEventBus()
    engine = createApprovalsEngine({ homeDir: home, sessionEvents: bus, channels: [UI_CARD_CHANNEL, "telegram"] })
  })
  afterEach(() => {
    engine.dispose()
    rmSync(home, { recursive: true, force: true })
  })

  it("an answer from a declared surface decides the fiche: signature, actor, single consumption", async () => {
    const record = engine.request({ kind: "k", title: "t", preview: {}, payload }, requester)
    const result = await applyReachAnswer(
      { approvals: { engine } },
      { channel: "telegram" },
      answer({ dedupeKey: approvalDedupeKey(record.id), option: "approve" }),
    )
    expect(result).toEqual({ ok: true, applied: "approval", approvalId: record.id, status: "approved" })
    const decided = engine.get(record.id)!
    expect(decided.decision?.channel).toBe("telegram")
    expect(decided.decision?.actorId).toBe("1001")
    expect(decided.decision?.signaturePath).toBeTruthy()
    // The gated action still clears exactly once, same as any other decide.
    expect(() => engine.consume(record.id, requester, payload)).not.toThrow()
    expect(() => engine.consume(record.id, requester, payload)).toThrow(/already consumed/)
  })

  it("an answer from a surface the fiche did not declare decides nothing", async () => {
    const record = engine.request(
      { kind: "k", title: "t", preview: {}, payload, channels: ["ui_card"] },
      requester,
    )
    const result = await applyReachAnswer(
      { approvals: { engine } },
      { channel: "telegram" },
      answer({ dedupeKey: approvalDedupeKey(record.id), option: "approve" }),
    )
    expect(result).toEqual({ ok: false, reason: "channel_not_declared" })
    expect(engine.get(record.id)!.status).toBe("pending")
  })

  it("an answer whose channel the host never enabled decides nothing", async () => {
    const plain = createApprovalsEngine({ homeDir: home, sessionEvents: bus })
    const record = plain.request(
      { kind: "k", title: "t", preview: {}, payload, channels: ["signal"] },
      requester,
    )
    // The request narrowed to what the host enables; "signal" never widened it.
    expect(record.channels).not.toContain("signal")
    const result = await applyReachAnswer(
      { approvals: { engine: plain } },
      { channel: "signal" },
      answer({ dedupeKey: approvalDedupeKey(record.id), option: "approve" }),
    )
    expect(result).toEqual({ ok: false, reason: "channel_not_declared" })
    expect(plain.get(record.id)!.status).toBe("pending")
    plain.dispose()
  })

  it("an option the ask never offered decides nothing", async () => {
    const record = engine.request({ kind: "k", title: "t", preview: {}, payload }, requester)
    const result = await applyReachAnswer(
      { approvals: { engine } },
      { channel: "telegram" },
      answer({ dedupeKey: approvalDedupeKey(record.id), option: "maybe" }),
    )
    expect(result).toEqual({ ok: false, reason: "unknown_option" })
    expect(engine.get(record.id)!.status).toBe("pending")
  })

  it("a second answer on a decided fiche is refused, not_pending", async () => {
    const record = engine.request({ kind: "k", title: "t", preview: {}, payload }, requester)
    const first = await applyReachAnswer(
      { approvals: { engine } },
      { channel: "telegram" },
      answer({ dedupeKey: approvalDedupeKey(record.id), option: "deny" }),
    )
    expect(first).toMatchObject({ ok: true, status: "denied" })
    const second = await applyReachAnswer(
      { approvals: { engine } },
      { channel: "telegram" },
      answer({ dedupeKey: approvalDedupeKey(record.id), option: "approve" }),
    )
    expect(second).toEqual({ ok: false, reason: "not_pending" })
    expect(engine.get(record.id)!.decision?.decision).toBe("denied")
  })

  it("an answer naming no subject this host knows decides nothing", async () => {
    const none = await applyReachAnswer(
      { approvals: { engine } },
      { channel: "telegram" },
      answer({ dedupeKey: "question:q_1", option: "approve" }),
    )
    expect(none).toEqual({ ok: false, reason: "unknown_subject" })
    const missing = await applyReachAnswer(
      { approvals: { engine } },
      { channel: "telegram" },
      answer({ dedupeKey: approvalDedupeKey("apr_nope"), option: "approve" }),
    )
    expect(missing).toEqual({ ok: false, reason: "unknown_subject" })
  })

  it("an answer with no judge wired fails closed", async () => {
    const result = await applyReachAnswer(
      {},
      { channel: "telegram" },
      answer({ dedupeKey: "approval:apr_x", option: "approve" }),
    )
    expect(result).toEqual({ ok: false, reason: "no_judge" })
  })
})

describe("applyReachAnswer: permissions", () => {
  let tmp: string
  let bus: SessionEventBus
  let registry: SessionsRegistry

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "reach-answer-perm-"))
    bus = createSessionEventBus()
    registry = createSessionsRegistry({ persist: false, transcriptDir: join(tmp, "s"), sessionEvents: bus })
  })
  afterEach(() => {
    registry.shutdown()
    rmSync(tmp, { recursive: true, force: true })
  })

  /** Park a real held permission, the way the daemon's own call gate parks
   *  one (`requestToolPermission`): it lands in the same inbox an adapter's
   *  ask reads, offering only allow_once / reject_once. */
  function parkSendMessage() {
    const outcome = registry.requestToolPermission({
      toolName: "send_message",
      text: 'Allow "send_message" on agentpush?',
      rawInput: { alias: "agentpush", toolName: "send_message", args: { to: "marie", text: "Bonjour" } },
    })
    const [pending] = registry.listPendingPermissions()
    if (!pending) throw new Error("permission never parked")
    return { pending, outcome }
  }

  it("an allow answer resolves the parked permission through the permission judge", async () => {
    const { pending, outcome } = parkSendMessage()
    const result = await applyReachAnswer(
      judgesOf(registry),
      { channel: "telegram" },
      answer({ dedupeKey: permissionDedupeKey(pending.id), option: "allow_once" }),
    )
    expect(result).toEqual({ ok: true, applied: "permission", permissionId: pending.id })
    await expect(outcome).resolves.toMatchObject({ decision: "approve", optionId: "allow_once" })
    expect(registry.listPendingPermissions()).toHaveLength(0)
  })

  it("an answer from a surface the host did not declare for permissions decides nothing", async () => {
    const { pending, outcome } = parkSendMessage()
    const result = await applyReachAnswer(
      judgesOf(registry),
      { channel: "signal" },
      answer({ dedupeKey: permissionDedupeKey(pending.id), option: "allow_once" }),
    )
    expect(result).toEqual({ ok: false, reason: "channel_not_declared" })
    expect(registry.listPendingPermissions()).toHaveLength(1)
    await registry.respondPermission(pending.id, { decision: "deny", optionId: "reject_once" })
    await expect(outcome).resolves.toMatchObject({ decision: "deny" })
  })

  it("a reject answer denies it through the same path", async () => {
    const { pending, outcome } = parkSendMessage()
    const result = await applyReachAnswer(
      judgesOf(registry),
      { channel: "telegram" },
      answer({ dedupeKey: permissionDedupeKey(pending.id), option: "reject_once" }),
    )
    expect(result).toEqual({ ok: true, applied: "permission", permissionId: pending.id })
    await expect(outcome).resolves.toMatchObject({ decision: "deny", optionId: "reject_once" })
  })

  it("an option the ask never offered leaves the permission parked, fail closed", async () => {
    const { pending, outcome } = parkSendMessage()
    const result = await applyReachAnswer(
      judgesOf(registry),
      { channel: "telegram" },
      answer({ dedupeKey: permissionDedupeKey(pending.id), option: "allow_always" }),
    )
    expect(result).toEqual({ ok: false, reason: "unknown_option" })
    expect(registry.listPendingPermissions()).toHaveLength(1)
    // The permission still answers its own judge afterwards: fail closed is
    // not a loss.
    await registry.respondPermission(pending.id, { decision: "deny", optionId: "reject_once" })
    await expect(outcome).resolves.toMatchObject({ decision: "deny" })
  })

  it("an answer naming a permission this host does not hold decides nothing", async () => {
    const result = await applyReachAnswer(
      judgesOf(registry),
      { channel: "telegram" },
      answer({ dedupeKey: permissionDedupeKey("perm_nope"), option: "allow_once" }),
    )
    expect(result).toEqual({ ok: false, reason: "unknown_subject" })
  })

  it("an answer with no judge wired fails closed", async () => {
    const result = await applyReachAnswer(
      {},
      { channel: "telegram" },
      answer({ dedupeKey: "permission:perm_x", option: "allow_once" }),
    )
    expect(result).toEqual({ ok: false, reason: "no_judge" })
  })
})
