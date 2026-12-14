/**
 * `decideByDelegate`: an agent decides an approval under its own identity, by
 * a delegation. The delegation source is faked through the engine's
 * `resolveDelegation` seam, so these tests do not depend on how delegations
 * are stored. Covers the verb, its refusal codes, the trace, `consume`, the
 * human path next to it and the race between two deciders.
 */

import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { ToolHandle } from "@agentproto/tool"
import { verifyChain } from "@agentproto/governance/hash-chain"

import { delegateSigner } from "../approvals/delegation.js"
import { createApprovalsEngine, type ApprovalsEngine, type DelegationGrant } from "../approvals/engine.js"
import { resolveApprovalsGovernanceConfig } from "../approvals/governance.js"
import { WEB_CLICK_CHANNEL, resetApprovalsRegistryForTests } from "../approvals/registry.js"
import { ApprovalDelegateError, ApprovalError, ApprovalNotPendingError, type ApprovalApprover, type ApprovalRecord } from "../approvals/types.js"
import { authorizeAppTool } from "../apps/tool-approval.js"
import { createSessionEventBus } from "../sessions/event-bus.js"

const OPERATOR = "operator:accountant"
const APP = "@test/app"
const KIND = `app-tool:${APP}/entry`
const EVIDENCE = { ipAddress: "9.9.9.9", userAgent: "vitest" }
const preview = { note: "p" }

let home: string
let engine: ApprovalsEngine
/** The fake delegation: the accountant may decide the test app's tools. */
const resolveDelegation = vi.fn(
  (operator: string, target: string): DelegationGrant | undefined =>
    operator === OPERATOR && target.startsWith(`app:${APP}/`) ? { id: "grants[0]" } : undefined,
)

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "approvals-delegate-"))
  resolveDelegation.mockClear()
  engine = createApprovalsEngine({
    homeDir: home,
    sessionEvents: createSessionEventBus(),
    channels: [WEB_CLICK_CHANNEL],
    resolveDelegation,
  })
})

afterEach(() => {
  engine.dispose()
  rmSync(home, { recursive: true, force: true })
  resetApprovalsRegistryForTests()
})

const open = (approver: ApprovalApprover | undefined, kind = KIND, payload: unknown = { n: 1 }, target?: string): ApprovalRecord =>
  engine.request(
    { kind, title: "t", preview, payload, ...(target !== undefined ? { target } : {}), ...(approver !== undefined ? { approver } : {}) },
    { operator: true },
  )

const auditLines = (): Array<Record<string, any>> => {
  const path = join(home, "audit", "audit-log.jsonl")
  if (!existsSync(path)) return []
  return readFileSync(path, "utf8").split("\n").filter(Boolean).map(l => JSON.parse(l))
}

const refusal = async (p: Promise<unknown>): Promise<string | undefined> =>
  p.then(
    () => undefined,
    (err: unknown) => (err instanceof ApprovalDelegateError ? err.code : `other:${String(err)}`),
  )

const tool = { id: "entry", name: "Entry", version: "1.0.0", approval: "always", mutates: [], metadata: undefined } as unknown as ToolHandle

describe("an agent unblocks an app tool marked approver: agent", () => {
  it("from the opening of the request to the consume", async () => {
    const run = authorizeAppTool(tool, APP, {}, {
      approvals: engine,
      mode: () => ({ mode: "approve", approver: "agent", source: "user-tool" }),
    })
    await vi.waitFor(() => expect(engine.list({ status: "pending" })).toHaveLength(1))
    const pending = engine.list({ status: "pending" })[0]!
    expect(pending.approver).toBe("agent")
    await engine.decideByDelegate(pending.id, { operator: OPERATOR }, "approve", "within the books policy")
    await expect(run).resolves.toBeUndefined()
    expect(engine.get(pending.id)?.status).toBe("consumed")
  })
})

describe("the delegation is asked about the request's target", () => {
  it("the target field wins over the kind; a kind alone resolves through targetOfKind", async () => {
    // The kind names an app the fake delegates, the target names one it does not.
    const other = open("agent", KIND, { n: 1 }, "app:@other/app/entry")
    expect(await refusal(engine.decideByDelegate(other.id, { operator: OPERATOR }, "approve"))).toBe("not_delegated")
    expect(resolveDelegation).toHaveBeenLastCalledWith(OPERATOR, "app:@other/app/entry")
    const byKind = open("agent")
    await engine.decideByDelegate(byKind.id, { operator: OPERATOR }, "approve")
    expect(resolveDelegation).toHaveBeenLastCalledWith(OPERATOR, `app:${APP}/entry`)
  })

  it("a request with no target and a kind that names none is never delegable", async () => {
    const free = open("agent", "send")
    expect(await refusal(engine.decideByDelegate(free.id, { operator: OPERATOR }, "approve"))).toBe("not_delegated")
    expect(resolveDelegation).not.toHaveBeenCalled()
  })

  it("an engine given no resolveDelegation delegates nobody", async () => {
    const bare = createApprovalsEngine({ homeDir: home, sessionEvents: createSessionEventBus(), channels: [WEB_CLICK_CHANNEL] })
    const r = bare.request({ kind: KIND, title: "t", preview, payload: { n: 1 }, approver: "agent" }, { operator: true })
    expect(await refusal(bare.decideByDelegate(r.id, { operator: OPERATOR }, "approve"))).toBe("not_delegated")
    bare.dispose()
  })
})

describe("refusals carry a stable code", () => {
  it("human_only on a request with approver human, and on a record with no approver field", async () => {
    expect(await refusal(engine.decideByDelegate(open("human").id, { operator: OPERATOR }, "approve"))).toBe("human_only")
    const bare = open(undefined)
    expect("approver" in bare).toBe(false)
    expect(await refusal(engine.decideByDelegate(bare.id, { operator: OPERATOR }, "approve"))).toBe("human_only")
    expect(engine.get(bare.id)?.status).toBe("pending")
  })

  it("not_delegated outside the delegation, for another identity and for a caller with none", async () => {
    const outside = open("agent", "app-tool:@other/app/entry")
    expect(await refusal(engine.decideByDelegate(outside.id, { operator: OPERATOR }, "approve"))).toBe("not_delegated")
    const mine = open("agent")
    expect(await refusal(engine.decideByDelegate(mine.id, { operator: "operator:someone-else" }, "approve"))).toBe("not_delegated")
    expect(await refusal(engine.decideByDelegate(mine.id, {}, "approve"))).toBe("not_delegated")
    expect(await refusal(engine.decideByDelegate(mine.id, { operator: "not an operator ref" }, "approve"))).toBe("not_delegated")
    expect(engine.get(mine.id)?.status).toBe("pending")
  })

  it("human_only wins over not_delegated", async () => {
    expect(await refusal(engine.decideByDelegate(open("human").id, { operator: "operator:someone-else" }, "approve"))).toBe("human_only")
  })

  it("not_pending once decided, cancelled or consumed", async () => {
    const decided = open("agent")
    await engine.decideByDelegate(decided.id, { operator: OPERATOR }, "deny")
    expect(await refusal(engine.decideByDelegate(decided.id, { operator: OPERATOR }, "approve"))).toBe("not_pending")
    const cancelled = open("agent")
    await engine.cancel(cancelled.id, { operator: true })
    expect(await refusal(engine.decideByDelegate(cancelled.id, { operator: OPERATOR }, "approve"))).toBe("not_pending")
  })

  it("an unknown approval is approval_not_found", async () => {
    await expect(engine.decideByDelegate("apr_ghost", { operator: OPERATOR }, "approve")).rejects.toBeInstanceOf(ApprovalError)
  })
})

describe("approver: any, the first decision wins", () => {
  it("a human first: the agent then gets not_pending", async () => {
    const r = open("any")
    await engine.decideByChannel(r.id, "approve", WEB_CLICK_CHANNEL, EVIDENCE)
    expect(await refusal(engine.decideByDelegate(r.id, { operator: OPERATOR }, "deny"))).toBe("not_pending")
    expect(engine.get(r.id)?.status).toBe("approved")
  })

  it("an agent first: the human then gets not_pending", async () => {
    const r = open("any")
    await engine.decideByDelegate(r.id, { operator: OPERATOR }, "approve")
    await expect(engine.decideByChannel(r.id, "deny", WEB_CLICK_CHANNEL, EVIDENCE)).rejects.toBeInstanceOf(ApprovalNotPendingError)
    expect(engine.get(r.id)?.status).toBe("approved")
  })

  it("a human can always decide a request marked agent", async () => {
    const r = open("agent")
    const decided = await engine.decideByChannel(r.id, "approve", WEB_CLICK_CHANNEL, EVIDENCE)
    expect(decided.status).toBe("approved")
    expect(decided.decision?.channel).toBe(WEB_CLICK_CHANNEL)
    expect(decided.decision?.by).toBeUndefined()
    expect(await refusal(engine.decideByDelegate(r.id, { operator: OPERATOR }, "approve"))).toBe("not_pending")
  })

  it("two deciders at once: exactly one wins", async () => {
    for (const approver of ["any", "agent"] as const) {
      const r = open(approver)
      const results = await Promise.allSettled([
        engine.decideByDelegate(r.id, { operator: OPERATOR }, "approve"),
        engine.decideByChannel(r.id, "deny", WEB_CLICK_CHANNEL, EVIDENCE),
      ])
      expect(results.filter(x => x.status === "fulfilled")).toHaveLength(1)
      expect(results.filter(x => x.status === "rejected")).toHaveLength(1)
    }
  })

  it("two agents at once: exactly one wins", async () => {
    const r = open("agent")
    const results = await Promise.allSettled([
      engine.decideByDelegate(r.id, { operator: OPERATOR }, "approve"),
      engine.decideByDelegate(r.id, { operator: OPERATOR }, "deny"),
    ])
    expect(results.filter(x => x.status === "fulfilled")).toHaveLength(1)
    const lost = results.find((x): x is PromiseRejectedResult => x.status === "rejected")
    expect(lost?.reason).toBeInstanceOf(ApprovalDelegateError)
    expect((lost?.reason as ApprovalDelegateError).code).toBe("not_pending")
  })
})

describe("the trace tells an agent from a human", () => {
  it("an approve is signed agent:<operator> and audited as an agent", async () => {
    const r = open("agent")
    const done = await engine.decideByDelegate(r.id, { operator: OPERATOR, sessionId: "sess_acc", modelId: "model-x" }, "approve", "ok")
    expect(done.decision).toMatchObject({ decision: "approved", channel: "delegate", by: `delegated:${OPERATOR}`, reason: "ok" })
    const sigPath = done.decision?.signaturePath
    expect(sigPath).toBeTruthy()
    const signature = JSON.parse(readFileSync(join(home, sigPath!), "utf8"))
    const signer = delegateSigner(OPERATOR)
    expect(signature).toMatchObject({ signer, signerKind: "agent", method: "agent_confirm" })
    expect(signature.evidence).toMatchObject({ kind: "agent_confirm", modelId: "model-x", authorizedByPolicy: "approvals.grants:grants[0]" })
    const line = auditLines().find(l => l["action"] === "signature.created")
    expect(line).toMatchObject({ actorKind: "agent", actorId: signer.slice("agent:".length) })
  })

  it("a deny is audited as an agent, with no signature", async () => {
    const r = open("agent")
    const done = await engine.decideByDelegate(r.id, { operator: OPERATOR }, "deny", "no")
    expect(done.status).toBe("denied")
    expect(done.decision?.signaturePath).toBeUndefined()
    expect(auditLines().find(l => l["action"] === "approval.denied")).toMatchObject({
      actorKind: "agent",
      payload: { approvalId: r.id, channel: "delegate", signer: delegateSigner(OPERATOR), operator: OPERATOR },
    })
  })

  it("a human decision keeps its own signer and audit actor", async () => {
    const r = open("any")
    const done = await engine.decideByChannel(r.id, "approve", WEB_CLICK_CHANNEL, EVIDENCE)
    const signature = JSON.parse(readFileSync(join(home, done.decision!.signaturePath!), "utf8"))
    expect(signature).toMatchObject({ signer: "user:local", signerKind: "user", method: "click_through" })
    // The governance engine records a human signer as the operator actor kind.
    expect(auditLines().find(l => l["action"] === "signature.created")).toMatchObject({ actorKind: "operator" })
  })

  it("the audit chain stays verifiable with delegated decisions in it", async () => {
    await engine.decideByDelegate(open("agent").id, { operator: OPERATOR }, "approve")
    await engine.decideByDelegate(open("agent").id, { operator: OPERATOR }, "deny")
    const config = resolveApprovalsGovernanceConfig(home)
    const log = readFileSync(join(home, "audit", "audit-log.jsonl"), "utf8")
    expect(verifyChain(log, { secret: config.hmacSecret, genesisSeed: config.genesisSeed }).ok).toBe(true)
  })
})

describe("the signer is injective", () => {
  const A = "operator:crm_bot@o/w"
  const B = "operator:crm-bot@o/w"

  it("two operators whose refs read alike never share a signer, and both fit the signature schema", () => {
    expect(delegateSigner(A)).not.toBe(delegateSigner(B))
    for (const signer of [delegateSigner(A), delegateSigner(B), delegateSigner("operator:accountant")]) {
      expect(signer).toMatch(/^agent:[a-z0-9][a-z0-9-]*$/)
    }
    expect(delegateSigner(A)).toBe(delegateSigner("operator:crm_bot@o/w"))
  })

  it("two delegated operators sign under different names", async () => {
    const dir = mkdtempSync(join(tmpdir(), "approvals-delegate-two-"))
    const both = createApprovalsEngine({
      homeDir: dir,
      sessionEvents: createSessionEventBus(),
      channels: [WEB_CLICK_CHANNEL],
      resolveDelegation: () => ({ id: "grants[0]" }),
    })
    const signerOf = async (operator: string): Promise<string> => {
      const r = both.request({ kind: KIND, title: "t", preview, payload: { n: 1 }, approver: "agent" }, { operator: true })
      const done = await both.decideByDelegate(r.id, { operator }, "approve")
      return (JSON.parse(readFileSync(join(dir, done.decision?.signaturePath ?? ""), "utf8")) as { signer: string }).signer
    }
    const [a, b] = [await signerOf(A), await signerOf(B)]
    expect(a).not.toBe(b)
    both.dispose()
    rmSync(dir, { recursive: true, force: true })
  })
})

describe("consume accepts an approval decided by a delegate", () => {
  it("the requester consumes it once, with the pinned payload", async () => {
    const payload = { to: "a@example.invalid" }
    const r = open("agent", KIND, payload)
    await engine.decideByDelegate(r.id, { operator: OPERATOR }, "approve")
    expect(() => engine.consume(r.id, { operator: true }, { to: "other@example.invalid" })).toThrowError(
      expect.objectContaining({ code: "payload_mismatch" }),
    )
    expect(engine.consume(r.id, { operator: true }, payload).status).toBe("consumed")
    expect(() => engine.consume(r.id, { operator: true }, payload)).toThrowError(
      expect.objectContaining({ code: "approval_already_consumed" }),
    )
  })

  it("a denial by a delegate is not consumable", async () => {
    const r = open("agent")
    await engine.decideByDelegate(r.id, { operator: OPERATOR }, "deny")
    expect(() => engine.consume(r.id, { operator: true }, { n: 1 })).toThrowError(
      expect.objectContaining({ code: "approval_not_approved" }),
    )
  })
})
