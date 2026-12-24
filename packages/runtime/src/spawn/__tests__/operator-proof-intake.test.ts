import { describe, expect, it } from "vitest"

import { resolveSpawnIntake } from "../session-spawn/spawn-steps-intake.js"
import type { SpawnContext } from "../session-spawn/spawn-context.js"
import { runWithProof } from "../../operator-proof/context.js"
import type { CallerProof } from "../../operator-proof/caller.js"
import { compactSessionItem } from "../../session-tools/helpers.js"
import type { SessionDescriptor } from "../../sessions/descriptor.js"

const OP = "operator:cto"
const rows: Record<string, { kind: string; operator?: string; operatorProved?: boolean }> = {
  parent_proved: { kind: "agent", operator: OP, operatorProved: true },
  parent_unproved: { kind: "agent", operator: OP, operatorProved: false },
  parent_legacy: { kind: "agent", operator: OP },
}

type Deps = { callerScope?: { ownerSessionId: string }; callerCredentialSessionId?: string }

function intake(input: Record<string, unknown>, deps: Deps = {}, proof?: CallerProof) {
  const ctx = { input: { adapter: "mock", cwd: "/tmp", ...input }, deps: { registry: { get: (id: string) => rows[id], list: () => [] }, ...deps } } as unknown as SpawnContext
  const run = () => resolveSpawnIntake(ctx)
  const result = proof ? runWithProof({ current: () => proof }, run) : run()
  return { result, ctx }
}

describe("resolveSpawnIntake: who proves the operator of a launch", () => {
  it("the operator proof with no session calling proves it", () => {
    const { result, ctx } = intake({ operator: OP }, {}, { kind: "operator" })
    expect(result).toBeUndefined()
    expect(ctx.recordedOperatorProved).toBe(true)
    expect((ctx.input.harnessWarnings ?? []).join("\n")).not.toContain("without proof")
  })

  it("a verified session (scope or session credential) with a proved parent operator proves the child's, the same operator only", () => {
    expect(intake({ operator: OP, callerSessionId: "parent_proved" }, { callerScope: { ownerSessionId: "parent_proved" } }).ctx.recordedOperatorProved).toBe(true)
    expect(intake({ operator: OP, callerSessionId: "parent_proved" }, { callerCredentialSessionId: "parent_proved" }).ctx.recordedOperatorProved).toBe(true)
    const other = intake({ operator: "operator:cfo", callerSessionId: "parent_proved" }, { callerScope: { ownerSessionId: "parent_proved" } })
    expect(other.result).toMatchObject({ ok: false, code: "delegation_denied" })
  })

  it.each([
    ["a session id the request only declared", { callerSessionId: "parent_proved" }, {}],
    ["an identity that does not match the declared session", { callerSessionId: "parent_proved" }, { callerScope: { ownerSessionId: "someone_else" } }],
    ["a verified session whose own operator is not proved", { callerSessionId: "parent_unproved" }, { callerScope: { ownerSessionId: "parent_unproved" } }],
    ["a verified session that predates the proof", { callerSessionId: "parent_legacy" }, { callerCredentialSessionId: "parent_legacy" }],
  ])("%s does not prove it: the launch goes on, with a warning", (_n, extra, deps) => {
    const { result, ctx } = intake({ operator: OP, ...extra }, deps)
    expect(result).toBeUndefined()
    expect(ctx.recordedOperator).toBe(OP)
    expect(ctx.recordedOperatorProved).toBe(false)
    expect((ctx.input.harnessWarnings ?? []).join("\n")).toContain("named without proof")
  })

  it("no operator named: nothing is recorded, nothing is warned", () => {
    const { ctx } = intake({}, {}, { kind: "operator" })
    expect(ctx.recordedOperator).toBeUndefined()
    expect(ctx.recordedOperatorProved).toBeUndefined()
  })
})

describe("compactSessionItem", () => {
  const row = (extra: Record<string, unknown>) => compactSessionItem({ id: "s", status: "running", ...extra } as unknown as SessionDescriptor)
  it("shows operatorProved beside the operator, false unless the row says true", () => {
    expect(row({ operator: OP, operatorProved: true })).toMatchObject({ operator: OP, operatorProved: true })
    expect(row({ operator: OP, operatorProved: false })).toMatchObject({ operatorProved: false })
    expect(row({ operator: OP })).toMatchObject({ operatorProved: false })
    expect(row({})).not.toHaveProperty("operatorProved")
  })
})
