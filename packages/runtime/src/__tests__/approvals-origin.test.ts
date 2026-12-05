/**
 * `resolveApprovalOrigin` (approvals/origin.ts): the origin chain the daemon
 * freezes on an approval, read from the sessions registry only.
 */

import { describe, expect, it } from "vitest"

import { resolveApprovalOrigin, type OriginSessionView } from "../approvals/origin.js"

function lookup(rows: Record<string, OriginSessionView>): (id: string) => OriginSessionView | undefined {
  return id => rows[id]
}

describe("resolveApprovalOrigin", () => {
  it("unknown session, or a root outside any workflow or cron: nothing", () => {
    expect(resolveApprovalOrigin("sess_ghost", lookup({}))).toBeUndefined()
    expect(resolveApprovalOrigin("sess_root", lookup({ sess_root: { origin: "cli" } }))).toBeUndefined()
  })

  it("records the direct parent and the top of the lineage", () => {
    const get = lookup({
      sess_root: {},
      sess_mid: { parentSessionId: "sess_root" },
      sess_leaf: { parentSessionId: "sess_mid" },
    })
    expect(resolveApprovalOrigin("sess_leaf", get)).toEqual({ parentSessionId: "sess_mid", rootSessionId: "sess_root" })
    expect(resolveApprovalOrigin("sess_mid", get)).toEqual({ parentSessionId: "sess_root", rootSessionId: "sess_root" })
  })

  it("a gone parent row still counts as the furthest known ancestor", () => {
    const get = lookup({ sess_leaf: { parentSessionId: "sess_gone" } })
    expect(resolveApprovalOrigin("sess_leaf", get)).toEqual({ parentSessionId: "sess_gone", rootSessionId: "sess_gone" })
  })

  it("takes the workflow run from the nearest step session in the lineage", () => {
    const get = lookup({
      sess_step: { origin: "workflow", meta: { workflowId: "wf-release", workflowRunId: "run_1", workflowStepId: "draft" } },
      sess_child: { parentSessionId: "sess_step" },
    })
    expect(resolveApprovalOrigin("sess_step", get)).toEqual({ workflow: { id: "wf-release", runId: "run_1" } })
    expect(resolveApprovalOrigin("sess_child", get)).toEqual({
      parentSessionId: "sess_step",
      rootSessionId: "sess_step",
      workflow: { id: "wf-release", runId: "run_1" },
    })
  })

  it("takes the cron job from a cron:<jobId> origin, never from a bare cron label", () => {
    const get = lookup({
      sess_cron: { origin: "cron:nightly-digest" },
      sess_child: { parentSessionId: "sess_cron" },
      sess_command: { origin: "cron" },
    })
    expect(resolveApprovalOrigin("sess_cron", get)).toEqual({ cron: { id: "nightly-digest" } })
    expect(resolveApprovalOrigin("sess_child", get)).toMatchObject({ cron: { id: "nightly-digest" } })
    expect(resolveApprovalOrigin("sess_command", get)).toBeUndefined()
  })

  it("survives a cyclic registry", () => {
    const get = lookup({ sess_a: { parentSessionId: "sess_b" }, sess_b: { parentSessionId: "sess_a" } })
    expect(resolveApprovalOrigin("sess_a", get)).toEqual({ parentSessionId: "sess_b", rootSessionId: "sess_b" })
  })
})
