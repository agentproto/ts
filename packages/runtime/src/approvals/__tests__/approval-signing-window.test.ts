/**
 * The async tail of a decision (signing, audit write): what lands while it awaits is kept, and a
 * failing tail ends the detached waits on the approval.
 */

import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const hooks = vi.hoisted(() => ({
  beforeSign: undefined as undefined | (() => Promise<void>),
  beforeAudit: undefined as undefined | (() => Promise<void>),
}))

vi.mock("@agentproto/governance-engine", async importOriginal => {
  const real = await importOriginal<typeof import("@agentproto/governance-engine")>()
  return {
    ...real,
    recordAuditEvent: async (...args: Parameters<typeof real.recordAuditEvent>) => {
      await hooks.beforeAudit?.()
      return real.recordAuditEvent(...args)
    },
    signArtifact: async (...args: Parameters<typeof real.signArtifact>) => {
      await hooks.beforeSign?.()
      return real.signArtifact(...args)
    },
  }
})

import { createSessionEventBus } from "../../sessions/event-bus.js"
import type { SessionDescriptor } from "../../sessions/types.js"
import type { ToolJobHandle } from "../../tool-jobs/wait-adapters.js"
import { createApprovalsEngine, type ApprovalsEngine } from "../engine.js"
import { readApprovalRecord } from "../store.js"
import { UI_CARD_CHANNEL, WEB_CLICK_CHANNEL } from "../registry.js"
import { wireApprovalWake } from "../wake.js"
import { createApprovalWaitAdapter } from "../wait-adapter.js"

const evidence = { ipAddress: "1.2.3.4", userAgent: "test" }
let home: string
let engine: ApprovalsEngine
let sent: Array<{ to: string; text: string }>
let decided: string[]
const payload = { x: 1 }

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "approval-signing-"))
  const bus = createSessionEventBus()
  engine = createApprovalsEngine({ homeDir: home, sessionEvents: bus, channels: [UI_CARD_CHANNEL, WEB_CLICK_CHANNEL] })
  const sessions = new Map<string, Partial<SessionDescriptor>>([["sess_a", { id: "sess_a", status: "running", startedAt: "2026-12-01T10:00:00Z" }]])
  sent = []
  decided = []
  bus.on("approval:decided", ev => void decided.push(ev.approvalId))
  wireApprovalWake({
    registry: {
      get: id => sessions.get(id) as SessionDescriptor | undefined,
      list: () => [...sessions.values()] as SessionDescriptor[],
      sendMessage: async msg => {
        sent.push({ to: msg.to, text: msg.text })
      },
    },
    sessionEvents: bus,
    getApproval: id => engine.get(id),
    getLateWake: id => engine.getLateWake(id),
  })
})

afterEach(() => {
  hooks.beforeSign = undefined
  hooks.beforeAudit = undefined
  engine.dispose()
  rmSync(home, { recursive: true, force: true })
})

const ask = () => engine.request({ kind: "send", title: "Send it", preview: {}, payload }, { operator: true })

describe("a write that lands while a decision is being signed", () => {
  it("a target removed during signing stays removed, and its later decision prompts nobody", async () => {
    const rec = ask()
    engine.addLateWake(rec.id, { sessionId: "sess_a", jobId: "job_1" })
    hooks.beforeSign = async () => {
      expect(engine.removeLateWake(rec.id, "job_1")).toBe(true)
    }
    await engine.decideByChannel(rec.id, "approve", WEB_CLICK_CHANNEL, evidence)
    expect(engine.getLateWake(rec.id)).toEqual([])
    expect(readApprovalRecord(home, rec.id)!.lateWake).toBeUndefined()
    expect(sent).toEqual([])
  })

  it("a consume during signing is not written back to approved", async () => {
    const rec = ask()
    hooks.beforeSign = async () => {
      expect(engine.consume(rec.id, { operator: true }, payload).status).toBe("consumed")
    }
    const final = await engine.decideByChannel(rec.id, "approve", WEB_CLICK_CHANNEL, evidence)
    expect(final.status).toBe("consumed")
    expect(final.decision?.signaturePath).toBeTruthy()
    expect(engine.get(rec.id)!.status).toBe("consumed")
    expect(readApprovalRecord(home, rec.id)!.status).toBe("consumed")
  })
})

describe("a decision whose signing fails", () => {
  it("the detached wait ends as failed, the caller still gets the rejection, listeners see no event", async () => {
    const rec = ask()
    const failed: unknown[] = []
    const job: ToolJobHandle = {
      jobId: "job_1",
      callerSessionId: "sess_a",
      signal: new AbortController().signal,
      settle: () => failed.push("settled"),
      fail: e => failed.push(e),
      timeOut: () => {},
    }
    await createApprovalWaitAdapter(engine, r => r).subscribe({ id: rec.id }, job)
    const boom = new Error("signing failed")
    hooks.beforeSign = async () => {
      throw boom
    }
    await expect(engine.decideByChannel(rec.id, "approve", WEB_CLICK_CHANNEL, evidence)).rejects.toBe(boom)
    expect(failed).toEqual([boom])
    expect(decided).toEqual([])
    expect(sent).toEqual([])
  })
})

describe("an undelivered deny whose audit write fails", () => {
  it("the detached wait ends as failed, the record stays denied, listeners see no event", async () => {
    const rec = ask()
    const failed: unknown[] = []
    const job: ToolJobHandle = {
      jobId: "job_1",
      callerSessionId: "sess_a",
      signal: new AbortController().signal,
      settle: () => failed.push("settled"),
      fail: e => failed.push(e),
      timeOut: () => {},
    }
    await createApprovalWaitAdapter(engine, r => r).subscribe({ id: rec.id }, job)
    const boom = new Error("audit failed")
    hooks.beforeAudit = async () => {
      throw boom
    }
    await expect(engine.denyUndelivered(rec.id, "no channel")).rejects.toBe(boom)
    expect(failed).toEqual([boom])
    expect(engine.get(rec.id)!.status).toBe("denied")
    expect(decided).toEqual([])
  })
})
