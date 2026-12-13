/**
 * Direct tests for `stageValidateVerdict` (decision-workflow-tools.ts): the
 * state each input folds into, the approval rule, the counters and the
 * preflight audit. The workflow-level tests reach this stage only through
 * full runs; these pin each branch with literal inputs.
 */
import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"

import { stageValidateVerdict, type ValidateStageInput } from "../review/decision-workflow-tools.js"

const PKG = join(dirname(fileURLToPath(import.meta.url)), "..", "..")
const POLICY = readFileSync(join(PKG, "workflows", "decision-route", "examples", "DECISION.md"), "utf8")

type Review = NonNullable<ValidateStageInput["review"]["review"]>

function input(over: {
  escalate?: ValidateStageInput["escalate"]
  select?: ValidateStageInput["select"]
  review?: ValidateStageInput["review"]
  runWorkspace?: string
} = {}): ValidateStageInput {
  return {
    policy: POLICY,
    escalate: over.escalate ?? {},
    select: over.select ?? { ready: true, binding: "local" },
    review: over.review ?? { started: true },
    ...(over.runWorkspace !== undefined ? { runWorkspace: over.runWorkspace } : {}),
  }
}

function done(verdict: string | null, lanes: Review["lanes"] = []): ValidateStageInput["review"] {
  return { started: true, review: { status: "done", verdict, lanes } }
}

function run(i: ValidateStageInput) {
  const out = stageValidateVerdict(i)
  if (!out.ok) throw new Error(`unexpected failure: ${out.error}`)
  return out
}

describe("stageValidateVerdict — preparation", () => {
  it("fails on an invalid policy", () => {
    const out = stageValidateVerdict({ ...input(), policy: "not a policy" })
    expect(out.ok).toBe(false)
    expect(out).toMatchObject({ step: "validate-verdict", error: "invalid DECISION.md policy" })
  })
  it("fails on an unknown profile", () => {
    const out = stageValidateVerdict({ ...input(), profile: "nope" })
    expect(out.ok).toBe(false)
  })
})

describe("stageValidateVerdict — states", () => {
  it("approves only a done review with a pass verdict", () => {
    const out = run(input({ review: done("pass") }))
    expect(out.state).toBe("completed")
    expect(out.approved).toBe(true)
    expect(out.reason).toBe("review verdict pass")
    expect(out.verdict).toBe("pass")
    expect(out.binding).toBe("local")
  })

  it("a block verdict completes without approval", () => {
    const out = run(input({ review: done("block") }))
    expect(out.state).toBe("completed")
    expect(out.approved).toBe(false)
  })

  it("shadow mode wins over everything", () => {
    const out = run(input({ select: { ready: false }, review: { mode: "shadow", started: false } }))
    expect(out.state).toBe("shadow")
    expect(out.reason).toBe("shadow mode")
    expect(out.approved).toBe(false)
  })

  it("an unready selection is refused with its reason", () => {
    const out = run(input({ select: { ready: false, reason: "no binding" }, review: done("pass") }))
    expect(out.state).toBe("refused")
    expect(out.reason).toBe("no binding")
    expect(out.approved).toBe(false)
  })

  it("an escalation waiting on a human is its own state", () => {
    const out = run(
      input({
        escalate: { escalation: { attempted: true, status: "failed", wait: "human-input-required" } as never },
        review: done("pass"),
      }),
    )
    expect(out.state).toBe("human-input-required")
    expect(out.reason).toBe("the escalation session asked for human input")
    expect(out.trace.wait).toBe("human-input-required")
  })

  it("a review that did not start fails", () => {
    const out = run(input({ review: { started: false } }))
    expect(out.state).toBe("failed")
    expect(out.reason).toBe("review did not start")
  })

  it("deadline and cancellation are named", () => {
    expect(run(input({ review: { started: true, state: "deadline" } })).state).toBe("timeout")
    expect(run(input({ review: { started: true, state: "cancelled" } })).state).toBe("cancelled")
  })

  it("a failed run fails", () => {
    const out = run(input({ review: { started: true, review: { status: "failed" } } }))
    expect(out.state).toBe("failed")
    expect(out.reason).toBe("review run failed")
  })

  it("a skipped lane with an unavailable provider is provider-unavailable", () => {
    const out = run(
      input({
        review: {
          started: true,
          review: { status: "running", lanes: [{ id: "l1", status: "skipped", recovery: { outcome: "unavailable" } }] },
        },
      }),
    )
    expect(out.state).toBe("provider-unavailable")
    expect(out.recoveryCount).toBe(1)
    expect(out.unrecoveredLanes).toEqual([{ id: "l1", outcome: "unavailable" }])
  })

  it("a timed-out lane is a timeout", () => {
    const out = run(input({ review: { started: true, review: { status: "running", lanes: [{ id: "l1", status: "timeout" }] } } }))
    expect(out.state).toBe("timeout")
  })

  it("anything else is incomplete", () => {
    expect(run(input({ review: done("incomplete") })).reason).toBe("review verdict incomplete")
    const out = run(input({ review: { started: true, review: { status: "running" } } }))
    expect(out.state).toBe("incomplete")
    expect(out.reason).toBe("review did not settle")
  })
})

describe("stageValidateVerdict — counters, audit and trace", () => {
  it("sums fallbacks and lists unrecovered recoveries", () => {
    const out = run(
      input({
        review: done("pass", [
          { id: "a", status: "pass", fallbacks: 2, recovery: { outcome: "recovered" } },
          { id: "b", status: "pass", fallbacks: 1, recovery: { outcome: "insufficient_evidence" } },
          { id: "c", status: "pass" },
        ]),
      }),
    )
    expect(out.fallbackCount).toBe(3)
    expect(out.recoveryCount).toBe(2)
    expect(out.unrecoveredLanes).toEqual([{ id: "b", outcome: "insufficient_evidence" }])
    expect(out.trace).toMatchObject({ fallbackCount: 3, recoveryCount: 2, note: "review verdict pass" })
  })

  it("an agent lane on a preset outside the preflighted set is a profile violation", () => {
    const out = run(
      input({
        select: {
          ready: true,
          targets: [{ check: "c", role: "preset", preset: "ok-preset", ok: true }],
        },
        review: done("pass", [{ id: "lane-x", kind: "agent", status: "pass", preset: "other-preset" }]),
      }),
    )
    expect(out.state).toBe("failed")
    expect(out.approved).toBe(false)
    expect(out.violations).toEqual(['lane lane-x ran on preset "other-preset", which was not preflighted'])
    expect(out.reason).toBe('profile violation: lane lane-x ran on preset "other-preset", which was not preflighted')
  })

  it("skipped and non-agent lanes are not audited", () => {
    const out = run(
      input({
        select: { ready: true, targets: [{ check: "c", role: "preset", preset: "ok-preset", ok: true }] },
        review: done("pass", [
          { id: "s", kind: "agent", status: "skipped", preset: "other" },
          { id: "k", kind: "check", status: "pass", preset: "other" },
        ]),
      }),
    )
    expect(out.violations).toEqual([])
    expect(out.approved).toBe(true)
  })

  it("echoes the decision and derives the run id from the workspace", () => {
    const out = run(
      input({
        escalate: { decision: { choice: "standard", status: "decided", source: "rule" } as never },
        review: done("pass"),
        runWorkspace: "/runs/run-42/scratch",
      }),
    )
    expect(out.choice).toBe("standard")
    expect(out.decisionStatus).toBe("decided")
    expect(out.decisionSource).toBe("rule")
    expect(out.escalation).toBeNull()
    expect(out.trace).toMatchObject({
      workflow: "decision-route",
      runId: "run-42",
      step: "validate-verdict",
      profile: "local-free",
      entitlement: "free-only",
      decisionSource: "rule",
      wait: "none",
    })
  })
})
