/**
 * Who the owner is, from the configuration the host reads (`approvals.humanTelegramIds`) through the
 * host's own surface resolution and trust options, then through the real HTTP handler: an actor id
 * reaches the engine only from a surface that verified it, never from a request body.
 */

import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Readable } from "node:stream"
import type { IncomingMessage, ServerResponse } from "node:http"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

import type { ApprovalsConfig } from "../config/config.js"
import { createApprovalsEngine, type ApprovalsEngine, type ApprovalRequestInput } from "../approvals/engine.js"
import { handleApprovals, type ApprovalsHttpAuth } from "../approvals/http.js"
import { ownerProofFromHumans } from "../approvals/owner-proof.js"
import { resolveApprovalSurfaces } from "../approvals/surfaces.js"
import { approvalTrustOptions, telegramApprovalSurfaces } from "../reach/telegram-approval-surfaces.js"
import { createSessionEventBus } from "../sessions/event-bus.js"

let home: string
/** Whether the stored bot token of the link's alias can be read. */
let botToken = true
let engine: ApprovalsEngine | undefined

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "approvals-owner-"))
  botToken = true
})
afterEach(() => {
  engine?.dispose()
  engine = undefined
  rmSync(home, { recursive: true, force: true })
})

/** The engine as the host builds it from a configuration. */
async function hostEngine(config: ApprovalsConfig): Promise<ApprovalsEngine> {
  const wiring = await resolveApprovalSurfaces(config, join(home, "config.json"), [telegramApprovalSurfaces])
  engine = createApprovalsEngine({
    homeDir: join(home, "approvals"),
    sessionEvents: createSessionEventBus(),
    channels: wiring.channels,
    ...approvalTrustOptions({ ...wiring, botTokenReadable: () => botToken }),
  })
  return engine
}

const personal = (): ApprovalRequestInput => ({
  kind: "send",
  title: "send",
  preview: {},
  payload: { to: "x" },
  intake: { operationId: "op_wiring", personal: true },
})

describe("the owner, from the configuration", () => {
  it("one declared human is the owner, on the Telegram channel only", async () => {
    const e = await hostEngine({ humanTelegramIds: ["42"], uiBaseUrl: "https://ui.example" })
    const record = e.request(personal(), { sessionId: "sess_a" })
    expect(record.personal).toBe(true)
    expect(record.channels).toEqual(["telegram"])
    await expect(e.decideByChannel(record.id, "approve", "telegram", { ipAddress: "x", userAgent: "x" })).rejects.toMatchObject({ code: "personal_only" })
    await expect(e.decideByChannel(record.id, "approve", "telegram", { ipAddress: "x", userAgent: "x", actorId: "7" })).rejects.toMatchObject({ code: "personal_only" })
    expect((await e.decideByChannel(record.id, "approve", "telegram", { ipAddress: "x", userAgent: "x", actorId: "42" })).status).toBe("approved")
  })

  it("none or several declared humans give no owner: the personal request is refused and says what to set", async () => {
    for (const config of [{}, { humanTelegramIds: ["42", "43"] }]) {
      const e = await hostEngine(config)
      expect(() => e.request(personal(), { sessionId: "sess_a" })).toThrowError(/approvals\.humanTelegramIds/)
      expect(e.list()).toHaveLength(0)
      e.dispose()
    }
  })

  const cards = { telegramApprovalCards: true, permissionTelegramChatId: "1" }

  it("an owner who cannot answer on the channel gets no proof: refused, naming both keys to set", async () => {
    // Native cards on, but the owner is not among the users whose tap is accepted: every tap of theirs is refused.
    const e = await hostEngine({ humanTelegramIds: ["42"], ...cards, permissionTelegramUserIds: ["7"] })
    expect(() => e.request(personal(), { sessionId: "sess_a" })).toThrowError(/approvals\.permissionTelegramUserIds.*approvals\.uiBaseUrl/)
    e.dispose()
    // The owner listed for the cards: they answer on the card.
    const onCard = await hostEngine({ humanTelegramIds: ["42"], ...cards, permissionTelegramUserIds: ["42"] })
    expect(onCard.request(personal(), { sessionId: "sess_a" }).personal).toBe(true)
    onCard.dispose()
    // Not on the cards, but the verified approval link can answer (the page is configured): the proof stays.
    const onLink = await hostEngine({ humanTelegramIds: ["42"], ...cards, permissionTelegramUserIds: ["7"], uiBaseUrl: "https://ui.example" })
    expect(onLink.request(personal(), { sessionId: "sess_a" }).personal).toBe(true)
    onLink.dispose()
    // Approval links on, no page and no card for them: nothing can reach the owner.
    const none = await hostEngine({ humanTelegramIds: ["42"] })
    expect(() => none.request(personal(), { sessionId: "sess_a" })).toThrowError(/approvals\.humanTelegramIds/)
  })

  it("the approval link proves the owner only when the stored bot token can be read: the link is verified against it", async () => {
    botToken = false
    const e = await hostEngine({ humanTelegramIds: ["42"], uiBaseUrl: "https://ui.example" })
    expect(() => e.request(personal(), { sessionId: "sess_a" })).toThrowError(/bot token/)
    e.dispose()
    // A card the owner can tap does not need the token for the link.
    const onCard = await hostEngine({ humanTelegramIds: ["42"], telegramApprovalCards: true, permissionTelegramChatId: "1", permissionTelegramUserIds: ["42"], uiBaseUrl: "https://ui.example" })
    expect(onCard.request(personal(), { sessionId: "sess_a" }).personal).toBe(true)
  })

  it("an owner on a channel that is not enabled leaves nobody to answer: refused at the opening", () => {
    engine = createApprovalsEngine({
      homeDir: join(home, "approvals"),
      sessionEvents: createSessionEventBus(),
      channels: ["web_click"],
      owner: ownerProofFromHumans(["42"], "telegram")!,
    })
    expect(() => engine!.request(personal(), { sessionId: "sess_a" })).toThrowError(/cannot tell who the owner is/)
  })

  it("the same human id on another channel is not the owner", () => {
    const proof = ownerProofFromHumans(["42"], "telegram")!
    expect(proof.isOwner("telegram", "42")).toBe(true)
    expect(proof.isOwner("web_click", "42")).toBe(false)
    expect(proof.isOwner("telegram", undefined)).toBe(false)
    expect(ownerProofFromHumans(["42", "42"], "telegram")).toBeDefined()
    expect(ownerProofFromHumans([], "telegram")).toBeUndefined()
  })
})

describe("an actor id never comes from a request body", () => {
  function fakeReq(url: string, body: unknown, headers: Record<string, string>): IncomingMessage {
    const req = Readable.from([Buffer.from(JSON.stringify(body), "utf8")]) as unknown as IncomingMessage
    Object.assign(req, { method: "POST", url, headers, socket: { remoteAddress: "127.0.0.1" } })
    return req
  }

  async function post(auth: ApprovalsHttpAuth, id: string, body: unknown, path = `/approvals/${id}/decision/telegram`) {
    const out: { status?: number; body?: string } = {}
    const res = {
      writeHead(status: number) {
        out.status = status
        return res
      },
      getHeader: () => undefined,
      end(text?: string) {
        out.body = text
      },
    }
    await handleApprovals(fakeReq(path, body, { authorization: "Bearer s3cret" }), res as unknown as ServerResponse, path, engine!, auth)
    return { status: out.status, body: JSON.parse(out.body ?? "null") as Record<string, unknown> }
  }

  it("a body that names the owner decides nothing without the surface's own verification", async () => {
    const e = await hostEngine({ humanTelegramIds: ["42"], uiBaseUrl: "https://ui.example" })
    const record = e.request(personal(), { sessionId: "sess_a" })
    const body = { decision: "approve", actorId: "42", userId: "42", from: { id: 42 } }
    // A surface with no verifier carries no actor, whatever the body says.
    const none = await post({ token: "t", webOrigins: [], adapterSurfaces: [{ channel: "telegram", secret: "s3cret" }] }, record.id, body)
    expect(none.status).toBe(403)
    expect(none.body.error).toBe("personal_only")
    // A verifier that names someone else: that someone else is the actor.
    const other = await post({ token: "t", webOrigins: [], adapterSurfaces: [{ channel: "telegram", secret: "s3cret", verifyActor: () => "7" }] }, record.id, body)
    expect(other.body.error).toBe("personal_only")
    expect(e.get(record.id)?.status).toBe("pending")
    // The verifier proves the owner: the decision goes through.
    const owner = await post({ token: "t", webOrigins: [], adapterSurfaces: [{ channel: "telegram", secret: "s3cret", verifyActor: () => "42" }] }, record.id, {
      decision: "approve",
    })
    expect(owner.status).toBe(200)
    expect(e.get(record.id)?.status).toBe("approved")
  })

  it("the daemon-token route carries no actor, so it never answers a personal request", async () => {
    const e = await hostEngine({ humanTelegramIds: ["42"], uiBaseUrl: "https://ui.example", webOrigins: ["https://ui.example"] })
    const record = e.request(personal(), { sessionId: "sess_a" })
    const out: { status?: number } = {}
    const res = { writeHead: (s: number) => ((out.status = s), res), getHeader: () => undefined, end: () => {} }
    const path = `/approvals/${record.id}/decision`
    await handleApprovals(
      fakeReq(path, { decision: "approve", actorId: "42" }, { origin: "https://ui.example", authorization: "Bearer t" }),
      res as unknown as ServerResponse,
      path,
      e,
      { token: "t", webOrigins: ["https://ui.example"] },
    )
    // The record is for the owner's channel only, and the daemon token is not that channel.
    expect(out.status).toBeGreaterThanOrEqual(400)
    expect(e.get(record.id)?.status).toBe("pending")
  })
})
