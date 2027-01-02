/**
 * Approvals engine — gate semantics, ticket handling, signature/audit
 * chain, and restart persistence. Ports the Orchestrator M1 gate reference's
 * test semantics (`projects/orchestrator/packages/core/src/__tests__/gate.test.ts`
 * in the studio repo) onto `ApprovalsEngine`, plus the AIP-7 signing layer
 * the engine adds on top.
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { beforeAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { verifyChain } from "@agentproto/governance/hash-chain"

import { createSessionEventBus, type SessionEvent } from "../sessions/event-bus.js"
import { createApprovalsEngine, type ApprovalsEngine } from "../approvals/engine.js"
import { ApprovalError, ApprovalNotPendingError, CardTicketError, CARD_TICKET_TTL_MS } from "../approvals/types.js"
import {
  UI_CARD_CHANNEL,
  WEB_CLICK_CHANNEL,
  LINK_FORM,
  NATIVE_ACTIONS_FORM,
  PAGE_FORM,
  UI_CARD_FORM,
  WEBVIEW_FORM,
  getApprovalChannel,
  getApprovalForm,
  listApprovalChannels,
  registerApprovalChannel,
  registerApprovalSurface,
  resetApprovalsRegistryForTests,
  surfacesForApprovalChannel,
} from "../approvals/registry.js"
import { canonicalPayloadFor, payloadSha256 } from "../approvals/canonical.js"
import { resolveApprovalsGovernanceConfig } from "../approvals/governance.js"

let home: string
let events: SessionEvent[]
let engine: ApprovalsEngine

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "approvals-engine-"))
  events = []
  const bus = createSessionEventBus()
  bus.onAny(e => events.push(e))
  engine = createApprovalsEngine({
    homeDir: home,
    sessionEvents: bus,
    channels: [UI_CARD_CHANNEL, WEB_CLICK_CHANNEL],
    ticketChannel: UI_CARD_CHANNEL,
  })
})

afterEach(() => {
  engine.dispose()
  rmSync(home, { recursive: true, force: true })
})

const preview = { to: "you@example.invalid", subject: "Test invoice" }
const requester = { sessionId: "sess_abc" }

// Load the module graph once, under its own limit: on a busy runner it takes
// seconds, which must not count against one test's timeout.
beforeAll(async () => {
  await import("../approvals/index.js")
}, 60_000)

describe("ApprovalsEngine: the requested approver", () => {
  it("is stored on the record as given", () => {
    const payload = { to: "a@example.invalid", subject: "hi" }
    const record = engine.request({ kind: "send", title: "Send", approver: "agent", preview, payload }, requester)
    expect(record.approver).toBe("agent")
  })
  it("a request without approver stores no field: an old record reads as human", () => {
    const payload = { to: "a@example.invalid", subject: "hi" }
    const record = engine.request({ kind: "send", title: "Send", preview, payload }, requester)
    expect("approver" in record).toBe(false)
  })
})

describe("ApprovalsEngine: what is approved is what is consumed", () => {
  it("(a) consuming a pending request throws approval_pending", () => {
    const payload = { to: "a@example.invalid", subject: "hi" }
    const record = engine.request({ kind: "send", title: "Send", preview, payload }, requester)
    expect(record.status).toBe("pending")

    expect(() => engine.consume(record.id, requester, payload)).toThrowError(
      expect.objectContaining({ name: "ApprovalError", code: "approval_pending" }),
    )
  })

  it("(b) a denied approval throws approval_denied when consumed", async () => {
    const payload = { to: "a@example.invalid", subject: "hi" }
    const record = engine.request({ kind: "send", title: "Send", preview, payload }, requester)
    const decided = await engine.decideByChannel(record.id, "deny", WEB_CLICK_CHANNEL, { ipAddress: "1.2.3.4", userAgent: "test" })
    expect(decided.status).toBe("denied")

    expect(() => engine.consume(record.id, requester, payload)).toThrowError(
      expect.objectContaining({ code: "approval_denied" }),
    )
  })

  it("(b2) a cancelled approval throws approval_cancelled when consumed", async () => {
    const payload = { to: "a@example.invalid", subject: "hi" }
    const record = engine.request({ kind: "send", title: "Send", preview, payload }, requester)
    const cancelled = await engine.cancel(record.id, requester)
    expect(cancelled.status).toBe("cancelled")

    expect(() => engine.consume(record.id, requester, payload)).toThrowError(
      expect.objectContaining({ code: "approval_cancelled" }),
    )
  })

  it("(c) a second consume throws approval_already_consumed", async () => {
    const payload = { to: "a@example.invalid", subject: "hi" }
    const record = engine.request({ kind: "send", title: "Send", preview, payload }, requester)
    await engine.decideByChannel(record.id, "approve", WEB_CLICK_CHANNEL, { ipAddress: "1.2.3.4", userAgent: "test" })

    engine.consume(record.id, requester, payload)
    expect(() => engine.consume(record.id, requester, payload)).toThrowError(
      expect.objectContaining({ code: "approval_already_consumed" }),
    )
  })

  it("(d) a payload changed after approval throws payload_mismatch", async () => {
    const payload = { to: "a@example.invalid", subject: "hi" }
    const record = engine.request({ kind: "send", title: "Send", preview, payload }, requester)
    await engine.decideByChannel(record.id, "approve", WEB_CLICK_CHANNEL, { ipAddress: "1.2.3.4", userAgent: "test" })

    const tampered = { to: "evil@example.invalid", subject: "hi" }
    expect(() => engine.consume(record.id, requester, tampered)).toThrowError(
      expect.objectContaining({ code: "payload_mismatch" }),
    )
  })

  it("not_requester: only the original requester (or the operator) may consume", async () => {
    const payload = { to: "a@example.invalid", subject: "hi" }
    const record = engine.request({ kind: "send", title: "Send", preview, payload }, requester)
    await engine.decideByChannel(record.id, "approve", WEB_CLICK_CHANNEL, { ipAddress: "1.2.3.4", userAgent: "test" })

    expect(() => engine.consume(record.id, { sessionId: "sess_other" }, payload)).toThrowError(
      expect.objectContaining({ code: "not_requester" }),
    )
    // The rightful requester still succeeds.
    expect(() => engine.consume(record.id, requester, payload)).not.toThrow()
  })

  it("the operator may consume an operator-made request; a session may not", async () => {
    const payload = { to: "a@example.invalid", subject: "hi" }
    const record = engine.request({ kind: "send", title: "Send", preview, payload }, { operator: true })
    await engine.decideByChannel(record.id, "approve", WEB_CLICK_CHANNEL, { ipAddress: "1.2.3.4", userAgent: "test" })

    expect(() => engine.consume(record.id, requester, payload)).toThrowError(
      expect.objectContaining({ code: "not_requester" }),
    )
    expect(() => engine.consume(record.id, { operator: true }, payload)).not.toThrow()
  })

  it("expired: a request past its expiresAt refuses consume with approval_expired", () => {
    const payload = { to: "a@example.invalid", subject: "hi" }
    const record = engine.request(
      { kind: "send", title: "Send", preview, payload, expiresAt: new Date(Date.now() - 1000).toISOString() },
      requester,
    )
    // Lazy expiry: the next read/mutate flips it.
    expect(engine.get(record.id)?.status).toBe("expired")
    expect(() => engine.consume(record.id, requester, payload)).toThrowError(
      expect.objectContaining({ code: "approval_expired" }),
    )
    const expiredEvent = events.find(e => e.type === "approval:expired")
    expect(expiredEvent).toMatchObject({ approvalId: record.id })
  })

  it("approval_not_found for a bogus id", () => {
    expect(() => engine.consume("apr_does_not_exist", requester, {})).toThrowError(
      expect.objectContaining({ code: "approval_not_found" }),
    )
  })
})

describe("ApprovalsEngine: signature + audit chain (AIP-7)", () => {
  it("an approve writes a signature whose documentHash equals payloadHash, and the audit chain verifies", async () => {
    const payload = { to: "a@example.invalid", subject: "hi", amount: 42 }
    const record = engine.request({ kind: "spend", title: "Pay", preview, payload }, requester)
    const decided = await engine.decideByChannel(record.id, "approve", WEB_CLICK_CHANNEL, { ipAddress: "9.9.9.9", userAgent: "vitest" })

    expect(decided.decision?.signaturePath).toBeDefined()
    const sigAbs = join(home, decided.decision!.signaturePath!)
    const sig = JSON.parse(readFileSync(sigAbs, "utf8")) as {
      documentHash: string
      signerKind: string
      method: string
      evidence: { kind: string; signedUrlToken: string }
    }
    expect(sig.documentHash).toBe(record.payloadHash)
    expect(sig.signerKind).toBe("user")
    expect(sig.method).toBe("click_through")
    expect(sig.evidence.kind).toBe("click_through")

    const config = resolveApprovalsGovernanceConfig(home)
    const log = readFileSync(join(home, "audit", "audit-log.jsonl"), "utf8")
    const result = verifyChain(log, { secret: config.hmacSecret, genesisSeed: config.genesisSeed })
    expect(result.ok).toBe(true)
  })

  it("a deny writes an audit event but no signature", async () => {
    const payload = { to: "a@example.invalid", subject: "hi" }
    const record = engine.request({ kind: "send", title: "Send", preview, payload }, requester)
    const decided = await engine.decideByChannel(record.id, "deny", WEB_CLICK_CHANNEL, { ipAddress: "9.9.9.9", userAgent: "vitest" })
    expect(decided.decision?.signaturePath).toBeUndefined()

    const config = resolveApprovalsGovernanceConfig(home)
    const log = readFileSync(join(home, "audit", "audit-log.jsonl"), "utf8")
    const result = verifyChain(log, { secret: config.hmacSecret, genesisSeed: config.genesisSeed })
    expect(result.ok).toBe(true)
    expect(log).toContain("approval.denied")
  })

  it("mutation check: a broken chain must be caught by the verifier", async () => {
    const payload = { to: "a@example.invalid", subject: "hi" }
    const record = engine.request({ kind: "send", title: "Send", preview, payload }, requester)
    await engine.decideByChannel(record.id, "approve", WEB_CLICK_CHANNEL, { ipAddress: "9.9.9.9", userAgent: "vitest" })

    const config = resolveApprovalsGovernanceConfig(home)
    const logPath = join(home, "audit", "audit-log.jsonl")
    const original = readFileSync(logPath, "utf8")
    const tampered = original.replace('"signature.created"', '"signature.tampered"')
    expect(tampered).not.toBe(original)

    const brokenResult = verifyChain(tampered, { secret: config.hmacSecret, genesisSeed: config.genesisSeed })
    expect(brokenResult.ok).toBe(false)

    // Restore — the real chain still verifies (documents that the break
    // above was a genuine detection, not a false negative in the verifier).
    const restoredResult = verifyChain(original, { secret: config.hmacSecret, genesisSeed: config.genesisSeed })
    expect(restoredResult.ok).toBe(true)
  })
})

describe("ApprovalsEngine: channel gating", () => {
  it("decideByChannel refuses a channel the request didn't declare", async () => {
    const payload = { to: "a@example.invalid", subject: "hi" }
    const record = engine.request(
      { kind: "send", title: "Send", preview, payload, channels: [UI_CARD_CHANNEL] },
      requester,
    )
    await expect(
      engine.decideByChannel(record.id, "approve", WEB_CLICK_CHANNEL, { ipAddress: "1.2.3.4", userAgent: "test" }),
    ).rejects.toThrow('channel "web_click" is not allowed')
  })

  it("a channel is enabled only when the host's configuration names it", () => {
    const bus = createSessionEventBus()
    const narrowEngine = createApprovalsEngine({ homeDir: home + "-off", sessionEvents: bus, channels: [UI_CARD_CHANNEL], ticketChannel: UI_CARD_CHANNEL })
    expect(narrowEngine.enabledChannels).toEqual([UI_CARD_CHANNEL])
    narrowEngine.dispose()
  })
})

describe("ApprovalsEngine: adapter channel gating", () => {
  it("an adapter channel is excluded from enabledChannels when the host configures none", () => {
    expect(engine.enabledChannels).not.toContain("telegram")
  })

  it("an adapter channel joins enabledChannels once the host declares it", () => {
    const bus = createSessionEventBus()
    const tgEngine = createApprovalsEngine({
      homeDir: home + "-tg-on",
      sessionEvents: bus,
      channels: [UI_CARD_CHANNEL, "telegram"],
    })
    expect(tgEngine.enabledChannels).toContain("telegram")
    tgEngine.dispose()
  })

  it("decideByChannel refuses a channel the request didn't declare", async () => {
    const bus = createSessionEventBus()
    const tgEngine = createApprovalsEngine({
      homeDir: home + "-tg-gate",
      sessionEvents: bus,
      channels: [UI_CARD_CHANNEL, "telegram"],
    })
    const payload = { to: "a@example.invalid", subject: "hi" }
    const record = tgEngine.request(
      { kind: "send", title: "Send", preview, payload, channels: [UI_CARD_CHANNEL] },
      requester,
    )
    await expect(
      tgEngine.decideByChannel(record.id, "approve", "telegram", { ipAddress: "1.2.3.4", userAgent: "test" }),
    ).rejects.toThrow('channel "telegram" is not allowed')
    tgEngine.dispose()
  })

  it("decideByChannel refuses a channel the host never enabled, even one the request declared", async () => {
    const bus = createSessionEventBus()
    const anyChannel = createApprovalsEngine({
      homeDir: home + "-tg-off",
      sessionEvents: bus,
    })
    const payload = { to: "a@example.invalid", subject: "hi" }
    const record = anyChannel.request(
      // A record hand-declaring a channel the host did not enable: the
      // request narrows, it never widens — the undeclared channel drops out.
      { kind: "send", title: "Send", preview, payload, channels: ["telegram"] },
      requester,
    )
    expect(record.channels).toEqual([])
    await expect(
      anyChannel.decideByChannel(record.id, "approve", "telegram", { ipAddress: "1.2.3.4", userAgent: "test" }),
    ).rejects.toThrow('channel "telegram" is not allowed')
    anyChannel.dispose()
  })

  it("decideByChannel approves and signs on the pinned payload, recording its channel", async () => {
    const bus = createSessionEventBus()
    const tgHome = home + "-tg-approve"
    const tgEngine = createApprovalsEngine({ homeDir: tgHome, sessionEvents: bus, channels: [UI_CARD_CHANNEL, "telegram"] })
    const payload = { to: "a@example.invalid", subject: "hi" }
    const record = tgEngine.request({ kind: "send", title: "Send", preview, payload }, requester)
    const decided = await tgEngine.decideByChannel(record.id, "approve", "telegram", {
      ipAddress: "9.9.9.9",
      userAgent: "telegram-bridge",
    })
    expect(decided.status).toBe("approved")
    expect(decided.decision?.channel).toBe("telegram")
    expect(decided.decision?.signaturePath).toBeDefined()
    tgEngine.dispose()
  })
})

describe("ApprovalsEngine: card tickets (ui_card channel)", () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it("mint then decide approve: approved via ui_card, signature recorded", async () => {
    const payload = { to: "a@example.invalid", subject: "hi" }
    const record = engine.request({ kind: "send", title: "Send", preview, payload }, requester)

    const { ticket } = engine.mintCardTicket(record.id)
    const decided = await engine.decideByChannel(record.id, "approve", UI_CARD_CHANNEL, {
      ipAddress: "mcp-app",
      userAgent: "mcp-app",
    }, { ticket: ticket })
    expect(decided.status).toBe("approved")
    expect(decided.decision?.channel).toBe("ui_card")
    expect(decided.decision?.signaturePath).toBeDefined()
  })

  it("refuses with no ticket ever minted, approval stays pending", async () => {
    const payload = { to: "a@example.invalid", subject: "hi" }
    const record = engine.request({ kind: "send", title: "Send", preview, payload }, requester)

    await expect(
      engine.decideByChannel(record.id, "approve", UI_CARD_CHANNEL, { ipAddress: "x", userAgent: "x" }, { ticket: "not-a-real-ticket" }),
    ).rejects.toBeInstanceOf(CardTicketError)
    expect(engine.get(record.id)?.status).toBe("pending")
  })

  it("refuses a wrong ticket, and burns the real one so it can't be retried", async () => {
    const payload = { to: "a@example.invalid", subject: "hi" }
    const record = engine.request({ kind: "send", title: "Send", preview, payload }, requester)
    const { ticket } = engine.mintCardTicket(record.id)

    await expect(
      engine.decideByChannel(record.id, "approve", UI_CARD_CHANNEL, { ipAddress: "x", userAgent: "x" }, { ticket: "wrong-guess" }),
    ).rejects.toBeInstanceOf(CardTicketError)
    expect(engine.get(record.id)?.status).toBe("pending")

    await expect(
      engine.decideByChannel(record.id, "approve", UI_CARD_CHANNEL, { ipAddress: "x", userAgent: "x" }, { ticket: ticket }),
    ).rejects.toBeInstanceOf(CardTicketError)
    expect(engine.get(record.id)?.status).toBe("pending")
  })

  it("refuses a ticket minted for another approval", async () => {
    const payload = { to: "a@example.invalid", subject: "hi" }
    const recordA = engine.request({ kind: "send", title: "Send A", preview, payload }, requester)
    const recordB = engine.request({ kind: "send", title: "Send B", preview, payload: { ...payload, x: 1 } }, requester)
    const { ticket: ticketB } = engine.mintCardTicket(recordB.id)

    await expect(
      engine.decideByChannel(recordA.id, "approve", UI_CARD_CHANNEL, { ipAddress: "x", userAgent: "x" }, { ticket: ticketB }),
    ).rejects.toBeInstanceOf(CardTicketError)
    expect(engine.get(recordA.id)?.status).toBe("pending")
  })

  it("refuses an expired ticket", async () => {
    const payload = { to: "a@example.invalid", subject: "hi" }
    const record = engine.request({ kind: "send", title: "Send", preview, payload }, requester)
    const { ticket } = engine.mintCardTicket(record.id)

    vi.useFakeTimers()
    vi.setSystemTime(Date.now() + CARD_TICKET_TTL_MS + 1000)

    await expect(
      engine.decideByChannel(record.id, "approve", UI_CARD_CHANNEL, { ipAddress: "x", userAgent: "x" }, { ticket: ticket }),
    ).rejects.toBeInstanceOf(CardTicketError)
    expect(engine.get(record.id)?.status).toBe("pending")
  })

  it("refuses a reused ticket: the second attempt does not re-decide the approval", async () => {
    const payload = { to: "a@example.invalid", subject: "hi" }
    const record = engine.request({ kind: "send", title: "Send", preview, payload }, requester)
    const { ticket } = engine.mintCardTicket(record.id)

    const first = await engine.decideByChannel(record.id, "approve", UI_CARD_CHANNEL, { ipAddress: "x", userAgent: "x" }, { ticket: ticket })
    expect(first.status).toBe("approved")

    await expect(
      engine.decideByChannel(record.id, "deny", UI_CARD_CHANNEL, { ipAddress: "x", userAgent: "x" }, { ticket: ticket }),
    ).rejects.toBeInstanceOf(CardTicketError)
    expect(engine.get(record.id)?.status).toBe("approved")
  })

  it("refuses a ticket for an approval already decided on the web", async () => {
    const payload = { to: "a@example.invalid", subject: "hi" }
    const record = engine.request({ kind: "send", title: "Send", preview, payload }, requester)
    const { ticket } = engine.mintCardTicket(record.id)

    await engine.decideByChannel(record.id, "approve", WEB_CLICK_CHANNEL, { ipAddress: "1.2.3.4", userAgent: "test" })

    await expect(
      engine.decideByChannel(record.id, "deny", UI_CARD_CHANNEL, { ipAddress: "x", userAgent: "x" }, { ticket: ticket }),
    ).rejects.toBeInstanceOf(ApprovalNotPendingError)
    expect(engine.get(record.id)?.status).toBe("approved")
    expect(engine.get(record.id)?.decision?.channel).toBe("web_click")
  })

  it("minting again for the same approval invalidates the earlier ticket", async () => {
    const payload = { to: "a@example.invalid", subject: "hi" }
    const record = engine.request({ kind: "send", title: "Send", preview, payload }, requester)
    const first = engine.mintCardTicket(record.id)
    const second = engine.mintCardTicket(record.id)
    expect(second.ticket).not.toBe(first.ticket)

    // The fresh (second) ticket decides successfully — proves the mint
    // replaced the stored record, not merely returned a new string.
    const decided = await engine.decideByChannel(record.id, "approve", UI_CARD_CHANNEL, {
      ipAddress: "x",
      userAgent: "x",
    }, { ticket: second.ticket })
    expect(decided.status).toBe("approved")
  })

  it("the superseded ticket no longer decides (a wrong attempt with it burns whatever is current)", async () => {
    const payload = { to: "a@example.invalid", subject: "hi" }
    const record = engine.request({ kind: "send", title: "Send", preview, payload }, requester)
    const first = engine.mintCardTicket(record.id)
    engine.mintCardTicket(record.id) // supersedes `first`

    await expect(
      engine.decideByChannel(record.id, "approve", UI_CARD_CHANNEL, { ipAddress: "x", userAgent: "x" }, { ticket: first.ticket }),
    ).rejects.toBeInstanceOf(CardTicketError)
    expect(engine.get(record.id)?.status).toBe("pending")
  })

  it("mintCardTicket refuses for a non-pending approval, and for one that doesn't exist", async () => {
    const payload = { to: "a@example.invalid", subject: "hi" }
    const record = engine.request({ kind: "send", title: "Send", preview, payload }, requester)
    await engine.decideByChannel(record.id, "deny", WEB_CLICK_CHANNEL, { ipAddress: "1.2.3.4", userAgent: "test" })

    expect(() => engine.mintCardTicket(record.id)).toThrowError(ApprovalNotPendingError)
    expect(() => engine.mintCardTicket("apr_does_not_exist")).toThrowError(ApprovalError)
  })
})

describe("ApprovalsEngine: restart persistence", () => {
  it("getPayload reads the pinned payload file, including after a restart", () => {
    const payload = { to: "a@example.invalid", subject: "hi" }
    const record = engine.request({ kind: "send", title: "Send", preview, payload }, requester)
    expect(engine.getPayload(record.id)).toEqual(payload)
    engine.dispose()

    const bus2 = createSessionEventBus()
    const reloaded = createApprovalsEngine({ homeDir: home, sessionEvents: bus2 })
    expect(reloaded.getPayload(record.id)).toEqual(payload)
    expect(reloaded.getPayload("apr_missing")).toBeUndefined()
    reloaded.dispose()
  })

  it("getPayload is undefined when the payload file is not valid JSON", () => {
    const record = engine.request(
      { kind: "send", title: "Send", preview, payload: { x: 1 } },
      requester,
    )
    writeFileSync(join(home, record.id, "payload.json"), "{not json", "utf8")
    expect(engine.getPayload(record.id)).toBeUndefined()
  })

  it("a pending request survives a restart and can still be decided", async () => {
    const payload = { to: "a@example.invalid", subject: "hi" }
    const record = engine.request({ kind: "send", title: "Send", preview, payload }, requester)
    engine.dispose()

    const bus2 = createSessionEventBus()
    const reloaded = createApprovalsEngine({
      homeDir: home,
      sessionEvents: bus2,
      channels: [UI_CARD_CHANNEL, WEB_CLICK_CHANNEL],
    })
    expect(reloaded.get(record.id)?.status).toBe("pending")

    const decided = await reloaded.decideByChannel(record.id, "approve", WEB_CLICK_CHANNEL, { ipAddress: "1.2.3.4", userAgent: "test" })
    expect(decided.status).toBe("approved")
    reloaded.dispose()
  })

  it("consumed state survives a restart", async () => {
    const payload = { to: "a@example.invalid", subject: "hi" }
    const record = engine.request({ kind: "send", title: "Send", preview, payload }, requester)
    await engine.decideByChannel(record.id, "approve", WEB_CLICK_CHANNEL, { ipAddress: "1.2.3.4", userAgent: "test" })
    engine.consume(record.id, requester, payload)
    engine.dispose()

    const bus2 = createSessionEventBus()
    const reloaded = createApprovalsEngine({ homeDir: home, sessionEvents: bus2 })
    expect(reloaded.get(record.id)?.status).toBe("consumed")
    expect(() => reloaded.consume(record.id, requester, payload)).toThrowError(
      expect.objectContaining({ code: "approval_already_consumed" }),
    )
    reloaded.dispose()
  })
})

describe("ApprovalsEngine: events", () => {
  it("fires approval:requested, approval:decided, approval:consumed", async () => {
    const payload = { to: "a@example.invalid", subject: "hi" }
    const record = engine.request({ kind: "send", title: "Send", preview, payload }, requester)
    await engine.decideByChannel(record.id, "approve", WEB_CLICK_CHANNEL, { ipAddress: "1.2.3.4", userAgent: "test" })
    engine.consume(record.id, requester, payload)

    expect(events.find(e => e.type === "approval:requested")).toMatchObject({ approvalId: record.id })
    expect(events.find(e => e.type === "approval:decided")).toMatchObject({
      approvalId: record.id,
      decision: "approved",
      channel: "web_click",
    })
    expect(events.find(e => e.type === "approval:consumed")).toMatchObject({ approvalId: record.id })
  })
})

describe("ApprovalsEngine: adapter channels for the in-process bridges", () => {
  const make = (extra: { channels?: readonly string[] }) =>
    createApprovalsEngine({ homeDir: home, sessionEvents: createSessionEventBus(), ...extra })

  it("lists an adapter channel in channels only when the host declares it", () => {
    const req = (e: ApprovalsEngine) => e.request({ kind: "k", title: "t", preview, payload: { a: 1 } }, requester)
    expect(req(make({})).channels).not.toContain("telegram")
    expect(req(make({ channels: [] })).channels).not.toContain("telegram")
    expect(req(make({ channels: [UI_CARD_CHANNEL, "telegram"] })).channels).toContain("telegram")
  })

  it("decides through the adapter channel once the host declares it", async () => {
    const e = make({ channels: [UI_CARD_CHANNEL, "telegram"] })
    const record = e.request({ kind: "k", title: "t", preview, payload: { a: 1 } }, requester)
    const decided = await e.decideByChannel(record.id, "approve", "telegram", { ipAddress: "x", userAgent: "x" })
    expect(decided.decision?.channel).toBe("telegram")
    expect(decided.status).toBe("approved")
  })
})

describe("ApprovalsEngine: adapter state", () => {
  it("writes one adapter's state next to the approval, keyed by adapter, and reads it back", () => {
    const record = engine.request({ kind: "k", title: "t", preview, payload: { a: 1 } }, requester)
    engine.putAdapterState(record.id, "telegram", { token: "ab", messageId: 5, text: "card" })
    expect(engine.getAdapterState(record.id, "telegram")).toEqual({ token: "ab", messageId: 5, text: "card" })
    expect(engine.listAdapterStates("telegram").map(e => e.approvalId)).toEqual([record.id])
    // A second adapter's state lives under its own key without clobbering the first.
    engine.putAdapterState(record.id, "signal", { other: true })
    expect(engine.getAdapterState(record.id, "telegram")).toEqual({ token: "ab", messageId: 5, text: "card" })
    expect(engine.getAdapterState(record.id, "signal")).toEqual({ other: true })
    engine.removeAdapterState(record.id, "signal")
    expect(engine.getAdapterState(record.id, "signal")).toBeUndefined()
    engine.removeAdapterState(record.id, "telegram")
    expect(engine.listAdapterStates("telegram")).toEqual([])
  })

  it("still reads the pre-extraction single-adapter card file, and closing removes it", () => {
    const record = engine.request({ kind: "k", title: "t", preview, payload: { a: 1 } }, requester)
    writeFileSync(
      join(home, record.id, "telegram-card.json"),
      JSON.stringify({ token: "old", approvalId: record.id, messageId: 9, text: "old card" }),
    )
    expect(engine.getAdapterState(record.id, "telegram")).toMatchObject({ token: "old", messageId: 9 })
    expect(engine.listAdapterStates("telegram").map(e => e.approvalId)).toEqual([record.id])
    // A new write goes to the generic file; the legacy copy keeps answering
    // only until the state is closed, which removes both.
    engine.putAdapterState(record.id, "telegram", { token: "new", messageId: 10, text: "new card" })
    expect(engine.getAdapterState(record.id, "telegram")).toEqual({ token: "new", messageId: 10, text: "new card" })
    engine.removeAdapterState(record.id, "telegram")
    expect(existsSync(join(home, record.id, "telegram-card.json"))).toBe(false)
    expect(engine.getAdapterState(record.id, "telegram")).toBeUndefined()
  })
})

describe("ApprovalsEngine: the open channel/form/surface registry", () => {
  afterEach(() => {
    resetApprovalsRegistryForTests()
  })

  it("pre-registers the AIP-7 reference channels and the reference forms", () => {
    resetApprovalsRegistryForTests()
    expect(listApprovalChannels().map(c => c.id)).toContain(UI_CARD_CHANNEL)
    expect(listApprovalChannels().map(c => c.id)).toContain(WEB_CLICK_CHANNEL)
    expect(getApprovalChannel(UI_CARD_CHANNEL)?.proof).toBe("one_time_ticket")
    expect(getApprovalChannel(WEB_CLICK_CHANNEL)?.proof).toBe("origin_allowlist")
    for (const form of [NATIVE_ACTIONS_FORM, WEBVIEW_FORM, PAGE_FORM, UI_CARD_FORM, LINK_FORM]) {
      expect(getApprovalForm(form)?.id).toBe(form)
    }
  })

  it("a surface couples a registered channel and a registered form, nothing else", () => {
    resetApprovalsRegistryForTests()
    registerApprovalSurface({ channel: UI_CARD_CHANNEL, form: UI_CARD_FORM })
    expect(surfacesForApprovalChannel(UI_CARD_CHANNEL)).toEqual([
      { channel: UI_CARD_CHANNEL, form: UI_CARD_FORM },
    ])
    // A surface never introduces an id on either axis.
    expect(() => registerApprovalSurface({ channel: "ghost", form: UI_CARD_FORM })).toThrow(/not registered/)
    expect(() => registerApprovalSurface({ channel: UI_CARD_CHANNEL, form: "ghost" })).toThrow(/not registered/)
  })

  it("registering a channel twice is idempotent unless the proof differs", () => {
    resetApprovalsRegistryForTests()
    registerApprovalChannel({ id: "signal", proof: "messaging_identity" })
    registerApprovalChannel({ id: "signal", proof: "messaging_identity" })
    expect(listApprovalChannels().filter(c => c.id === "signal")).toHaveLength(1)
    expect(() => registerApprovalChannel({ id: "signal", proof: "link_token" })).toThrow(/already registered/)
  })


})

describe("ApprovalsEngine: no surface id, no vendor method (REACH étape 3)", () => {
  // The names the plan retired: per-platform decide methods, per-platform
  // card state, and the closed channel list. None of them may come back on
  // the engine — not as a method, not as an export, not as a string in its
  // source.
  const retired = [
    "decideTelegram",
    "decideWeb",
    "decideByCard",
    "putTelegramCard",
    "TelegramCardEntry",
    "APPROVAL_CHANNELS",
    "CORE_APPROVAL_CHANNELS",
    "web_click",
    "ui_card",
    "telegram",
  ] as const

  it("the engine object exposes none of them", () => {
    const keys = Object.keys(engine)
    for (const name of retired) {
      expect(keys, name).not.toContain(name)
    }
  })

  it("the engine module exports none of them", async () => {
    const engineModule = await import("../approvals/engine.js")
    for (const name of retired) {
      expect(Object.keys(engineModule), name).not.toContain(name)
    }
  })

  it("the approvals module exports none of them", async () => {
    const approvalsModule = await import("../approvals/index.js")
    for (const name of retired) {
      expect(Object.keys(approvalsModule), name).not.toContain(name)
    }
  })

  it("the engine source names no channel, no vendor method", () => {
    const source = readFileSync(fileURLToPath(new URL("../approvals/engine.ts", import.meta.url)), "utf8")
    for (const name of retired) {
      expect(source, name).not.toContain(name)
    }
  })

  it("old records keep the channels they were created with (tolerant read)", async () => {
    // A record from an earlier configuration, carrying channel ids the
    // current registry never heard of, loads unchanged and still decides
    // on a channel it declares and the host enables.
    const id = "apr_legacy_channels"
    mkdirSync(join(home, id))
    writeFileSync(
      join(home, id, "request.json"),
      JSON.stringify({
        id,
        kind: "send",
        title: "Legacy",
        preview: {},
        payloadHash: payloadSha256({ legacy: true }),
        status: "pending",
        requestedBy: { sessionId: "sess_old" },
        channels: ["ui_card", "old-channel"],
        requestedAt: new Date().toISOString(),
      }),
      "utf8",
    )
    writeFileSync(join(home, id, "payload.json"), canonicalPayloadFor({ legacy: true }), "utf8")
    const bus = createSessionEventBus()
    const legacyEngine = createApprovalsEngine({
      homeDir: home,
      sessionEvents: bus,
      channels: ["old-channel"],
    })
    const record = legacyEngine.get(id)!
    expect(record.channels).toEqual(["ui_card", "old-channel"])
    const decided = await legacyEngine.decideByChannel(id, "approve", "old-channel", {
      ipAddress: "x",
      userAgent: "x",
    })
    expect(decided.status).toBe("approved")
    expect(decided.decision?.channel).toBe("old-channel")
    legacyEngine.dispose()
  })
})

describe("ApprovalsEngine: cancellation (pending -> cancelled)", () => {
  const OPERATOR = { operator: true } as const
  const payload = { to: "a@example.invalid", subject: "hi" }
  const request = () => engine.request({ kind: "send", title: "Send", preview, payload }, OPERATOR)

  it("cancels a pending request: no signature, audit event, event emitted, supersedeBy kept", async () => {
    const { id } = request()
    const cancelled = await engine.cancel(id, OPERATOR, { supersedeBy: "apr_replacement" })
    expect(cancelled.status).toBe("cancelled")
    expect(cancelled.supersedeBy).toBe("apr_replacement")
    expect(typeof cancelled.cancelledAt).toBe("string")
    expect(cancelled.decision).toBeUndefined()
    expect(existsSync(join(home, id, "signature.json"))).toBe(false)

    const log = readFileSync(join(home, "audit", "audit-log.jsonl"), "utf8")
    expect(log).toContain("approval.cancelled")
    expect(log).toContain("apr_replacement")
    const config = resolveApprovalsGovernanceConfig(home)
    expect(verifyChain(log, { secret: config.hmacSecret, genesisSeed: config.genesisSeed }).ok).toBe(true)

    const ev = events.find(e => e.type === "approval:cancelled")
    expect(ev).toMatchObject({ approvalId: id, supersedeBy: "apr_replacement" })
  })

  it("attributes the audit event to the requesting session, not a local human", async () => {
    const { id } = engine.request({ kind: "send", title: "Send", preview, payload }, { sessionId: "sess_abc" })
    await engine.cancel(id, { sessionId: "sess_abc" })
    const log = readFileSync(join(home, "audit", "audit-log.jsonl"), "utf8")
    expect(log).toContain('"actorKind":"agent"')
    expect(log).toContain("sess_abc")
  })

  it("is never consumable and can no longer be decided or ticketed", async () => {
    const { id } = request()
    await engine.cancel(id, OPERATOR)
    expect(() => engine.consume(id, OPERATOR, payload)).toThrowError(
      expect.objectContaining({ code: "approval_cancelled" }),
    )
    await expect(
      engine.decideByChannel(id, "approve", WEB_CLICK_CHANNEL, { ipAddress: "x", userAgent: "x" }),
    ).rejects.toBeInstanceOf(ApprovalNotPendingError)
    expect(() => engine.mintCardTicket(id)).toThrow(ApprovalNotPendingError)
  })

  it("wakes a waiter", async () => {
    const { id } = request()
    const waiting = engine.wait(id, 5000)
    await engine.cancel(id, OPERATOR)
    expect((await waiting)?.status).toBe("cancelled")
  })

  it("refuses a non-pending request and leaves the decision untouched", async () => {
    const { id } = request()
    await engine.decideByChannel(id, "deny", WEB_CLICK_CHANNEL, { ipAddress: "x", userAgent: "x" })
    await expect(engine.cancel(id, OPERATOR)).rejects.toMatchObject({ code: "approval_not_pending" })
    expect(engine.get(id)?.status).toBe("denied")
    expect(engine.get(id)?.cancelledAt).toBeUndefined()
  })

  it("refuses a caller that did not create the request", async () => {
    const { id } = request()
    await expect(engine.cancel(id, { sessionId: "sess_other" })).rejects.toMatchObject({ code: "not_requester" })
    expect(engine.get(id)?.status).toBe("pending")
    await expect(engine.cancel("apr_missing", OPERATOR)).rejects.toMatchObject({ code: "approval_not_found" })
  })

  it("survives a restart, and an older record without the new fields reads unchanged", async () => {
    const { id } = request()
    const { id: older } = request()
    await engine.cancel(id, OPERATOR, { supersedeBy: "apr_next" })
    const reborn = createApprovalsEngine({
      homeDir: home,
      sessionEvents: createSessionEventBus(),
      channels: [UI_CARD_CHANNEL, WEB_CLICK_CHANNEL],
    })
    expect(reborn.get(id)).toMatchObject({ status: "cancelled", supersedeBy: "apr_next" })
    expect(reborn.get(older)?.status).toBe("pending")
    expect(reborn.get(older)?.cancelledAt).toBeUndefined()
    reborn.dispose()
  })
})

describe("ApprovalsEngine: originSessionId (the session an approval is asked for)", () => {
  const payload = { to: "a@example.invalid", subject: "hi" }
  const OPERATOR = { operator: true } as const

  it("records the producer's origin session for an operator request, requestedBy unchanged", () => {
    const record = engine.request({ kind: "send", title: "Send", preview, payload, originSessionId: "sess_app1" }, OPERATOR)
    expect(record.originSessionId).toBe("sess_app1")
    expect(record.requestedBy).toEqual(OPERATOR)
  })

  it("a session requester always records its own id; it can not name another session", () => {
    const own = engine.request({ kind: "send", title: "Send", preview, payload }, requester)
    expect(own.originSessionId).toBe("sess_abc")
    const forged = engine.request(
      { kind: "send", title: "Send", preview, payload, originSessionId: "sess_someone_else" },
      requester,
    )
    expect(forged.originSessionId).toBe("sess_abc")
    expect(forged.requestedBy).toEqual(requester)
  })

  it("stays absent when no session is involved", () => {
    const record = engine.request({ kind: "send", title: "Send", preview, payload }, OPERATOR)
    expect(record.originSessionId).toBeUndefined()
    expect("originSessionId" in record).toBe(false)
  })

  it("does not widen consume or cancel: the operator still owns an app-opened request", async () => {
    const record = engine.request({ kind: "send", title: "Send", preview, payload, originSessionId: "sess_app1" }, OPERATOR)
    await expect(engine.cancel(record.id, { sessionId: "sess_app1" })).rejects.toMatchObject({ code: "not_requester" })
    const cancelled = await engine.cancel(record.id, OPERATOR)
    expect(cancelled.status).toBe("cancelled")
    expect(cancelled.originSessionId).toBe("sess_app1")
  })

  it("is persisted and survives a restart", () => {
    const record = engine.request({ kind: "send", title: "Send", preview, payload, originSessionId: "sess_app1" }, OPERATOR)
    const reborn = createApprovalsEngine({ homeDir: home, sessionEvents: createSessionEventBus(), channels: [UI_CARD_CHANNEL] })
    expect(reborn.get(record.id)?.originSessionId).toBe("sess_app1")
    reborn.dispose()
  })
})

describe("ApprovalsEngine: origin chain (resolveOrigin)", () => {
  const payload = { x: 1 }
  const chain = { parentSessionId: "sess_parent", rootSessionId: "sess_root", workflow: { id: "wf-a", runId: "run_1" } }

  it("resolves the chain of the origin session once, from the host, and freezes it", () => {
    const seen: string[] = []
    let answer: typeof chain | undefined = chain
    const withOrigin = createApprovalsEngine({
      homeDir: join(home, "with-origin"),
      sessionEvents: createSessionEventBus(),
      channels: [UI_CARD_CHANNEL],
      resolveOrigin: id => {
        seen.push(id)
        return answer
      },
    })
    const bySession = withOrigin.request({ kind: "send", title: "Send", preview, payload }, { sessionId: "sess_leaf" })
    const byApp = withOrigin.request(
      { kind: "send", title: "Send", preview, payload, originSessionId: "sess_leaf2" },
      { operator: true },
    )
    const noSession = withOrigin.request({ kind: "send", title: "Send", preview, payload }, { operator: true })
    expect(seen).toEqual(["sess_leaf", "sess_leaf2"])
    expect(bySession.origin).toEqual(chain)
    expect(byApp.origin).toEqual(chain)
    expect(noSession.origin).toBeUndefined()
    answer = undefined
    expect(withOrigin.get(bySession.id)?.origin).toEqual(chain)
    withOrigin.dispose()
    const reborn = createApprovalsEngine({ homeDir: join(home, "with-origin"), sessionEvents: createSessionEventBus() })
    expect(reborn.get(byApp.id)?.origin).toEqual(chain)
    reborn.dispose()
  })

  it("a failing lookup records no origin and never blocks the request", () => {
    const failing = createApprovalsEngine({
      homeDir: join(home, "failing-origin"),
      sessionEvents: createSessionEventBus(),
      channels: [UI_CARD_CHANNEL],
      resolveOrigin: () => {
        throw new Error("registry unavailable")
      },
    })
    const record = failing.request({ kind: "send", title: "Send", preview, payload }, { sessionId: "sess_leaf" })
    expect(record.status).toBe("pending")
    expect(record.originSessionId).toBe("sess_leaf")
    expect("origin" in record).toBe(false)
    failing.dispose()
  })
})

describe("ApprovalsEngine: default lifetime (approvals.defaultTtlMs)", () => {
  const OPERATOR = { operator: true } as const
  const payload = { x: 1 }
  const DAY = 24 * 60 * 60 * 1000

  /** A record stored by an older daemon: no `expiresAt` at all. */
  function writeLegacyPending(id: string, requestedAt: string): void {
    mkdirSync(join(home, id))
    writeFileSync(
      join(home, id, "request.json"),
      JSON.stringify({
        id,
        kind: "send",
        title: "Legacy",
        preview: {},
        payloadHash: payloadSha256(payload),
        status: "pending",
        requestedBy: { sessionId: "sess_old" },
        channels: ["ui_card"],
        requestedAt,
      }),
      "utf8",
    )
    writeFileSync(join(home, id, "payload.json"), canonicalPayloadFor(payload), "utf8")
  }

  it("gives a request without expiresAt requestedAt + 7 days by default", () => {
    const record = engine.request({ kind: "send", title: "Send", preview, payload }, OPERATOR)
    expect(Date.parse(record.expiresAt!) - Date.parse(record.requestedAt)).toBe(7 * DAY)
  })

  it("an explicit expiresAt always wins, even a later one", () => {
    const later = new Date(Date.now() + 30 * DAY).toISOString()
    const record = engine.request({ kind: "send", title: "Send", preview, payload, expiresAt: later }, OPERATOR)
    expect(record.expiresAt).toBe(later)
  })

  it("uses the configured lifetime, and 0 keeps the old behaviour (no expiry)", () => {
    const short = createApprovalsEngine({ homeDir: join(home, "short"), sessionEvents: createSessionEventBus(), defaultTtlMs: 60_000 })
    const r = short.request({ kind: "send", title: "Send", preview, payload }, OPERATOR)
    expect(Date.parse(r.expiresAt!) - Date.parse(r.requestedAt)).toBe(60_000)
    short.dispose()
    const off = createApprovalsEngine({ homeDir: join(home, "off"), sessionEvents: createSessionEventBus(), defaultTtlMs: 0 })
    const o = off.request({ kind: "send", title: "Send", preview, payload }, OPERATOR)
    expect(o.expiresAt).toBeUndefined()
    expect(off.get(o.id)?.status).toBe("pending")
    off.dispose()
  })

  it("a stored record without expiresAt older than the lifetime expires on the next read: event only, nothing signed", () => {
    const id = "apr_legacy_no_expiry"
    writeLegacyPending(id, new Date(Date.now() - 42 * DAY).toISOString())
    const bus = createSessionEventBus()
    const seen: SessionEvent[] = []
    bus.onAny(e => seen.push(e))
    const reborn = createApprovalsEngine({ homeDir: home, sessionEvents: bus, channels: [UI_CARD_CHANNEL] })
    const record = reborn.get(id)!
    expect(record.status).toBe("expired")
    expect(record.decision).toBeUndefined()
    expect(record.expiresAt).toBeUndefined()
    expect(seen.map(e => e.type)).toEqual(["approval:expired"])
    expect(existsSync(join(home, id, "signature.json"))).toBe(false)
    expect(existsSync(join(home, "audit", "audit-log.jsonl"))).toBe(false)
    // Persisted: a later daemon reads it expired too.
    const again = createApprovalsEngine({ homeDir: home, sessionEvents: createSessionEventBus() })
    expect(again.get(id)?.status).toBe("expired")
    again.dispose()
    reborn.dispose()
  })

  it("a recent stored record without expiresAt stays pending, and with the lifetime off any one does", () => {
    writeLegacyPending("apr_legacy_recent", new Date(Date.now() - DAY).toISOString())
    writeLegacyPending("apr_legacy_old", new Date(Date.now() - 42 * DAY).toISOString())
    const reborn = createApprovalsEngine({ homeDir: home, sessionEvents: createSessionEventBus(), defaultTtlMs: 0 })
    expect(reborn.get("apr_legacy_old")?.status).toBe("pending")
    reborn.dispose()
    const withDefault = createApprovalsEngine({ homeDir: home, sessionEvents: createSessionEventBus() })
    expect(withDefault.get("apr_legacy_recent")?.status).toBe("pending")
    withDefault.dispose()
  })
})

describe("ApprovalsEngine: operator cancel and cancel reason", () => {
  const OPERATOR = { operator: true } as const
  const payload = { x: 1 }
  const bySession = () => engine.request({ kind: "send", title: "Send", preview, payload }, { sessionId: "sess_abc" })

  it("the operator override cancels a session's pending request, with its reason on record, event and audit", async () => {
    const { id } = bySession()
    const cancelled = await engine.cancel(id, OPERATOR, { reason: "  left pending for weeks  ", operatorOverride: true })
    expect(cancelled.status).toBe("cancelled")
    expect(cancelled.cancelReason).toBe("left pending for weeks")
    expect(cancelled.requestedBy).toEqual({ sessionId: "sess_abc" })
    expect(cancelled.decision).toBeUndefined()
    expect(existsSync(join(home, id, "signature.json"))).toBe(false)
    expect(events.find(e => e.type === "approval:cancelled")).toMatchObject({ approvalId: id, reason: "left pending for weeks" })
    const log = readFileSync(join(home, "audit", "audit-log.jsonl"), "utf8")
    expect(log).toContain("left pending for weeks")
    expect(log).toContain('"byOperator":true')
    expect(log).toContain('"actorKind":"operator"')
  })

  it("without the override the operator still can not cancel a session's request", async () => {
    const { id } = bySession()
    await expect(engine.cancel(id, OPERATOR)).rejects.toMatchObject({ code: "not_requester" })
    expect(engine.get(id)?.status).toBe("pending")
  })

  it("a session can never use the override on another session's request", async () => {
    const { id } = bySession()
    await expect(engine.cancel(id, { sessionId: "sess_other" }, { operatorOverride: true })).rejects.toMatchObject({
      code: "not_requester",
    })
    expect(engine.get(id)?.status).toBe("pending")
  })

  it("the override never touches a decided request, and consume is unchanged", async () => {
    const { id } = bySession()
    await engine.decideByChannel(id, "deny", WEB_CLICK_CHANNEL, { ipAddress: "x", userAgent: "x" })
    await expect(engine.cancel(id, OPERATOR, { operatorOverride: true })).rejects.toMatchObject({ code: "approval_not_pending" })
    expect(engine.get(id)?.status).toBe("denied")
  })

  it("cuts a long reason and drops a blank one", async () => {
    const a = bySession()
    const long = await engine.cancel(a.id, { sessionId: "sess_abc" }, { reason: "x".repeat(800) })
    expect(long.cancelReason).toHaveLength(500)
    const b = bySession()
    const blank = await engine.cancel(b.id, { sessionId: "sess_abc" }, { reason: "   " })
    expect("cancelReason" in blank).toBe(false)
  })
})
