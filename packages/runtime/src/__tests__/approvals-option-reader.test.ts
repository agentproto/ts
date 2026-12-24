/** One reader for what an offered permission option says. An option of unclear meaning is never an agreement. */
import { describe, expect, it } from "vitest"
import { effectiveDecision, onlyAllowOnce, optionEffect, readOption, refusalOption } from "../approvals/call-gate/option-effect.js"
import { applyReachAnswer, permissionDedupeKey } from "../reach/index.js"

const O = (optionId: string, kind?: string) => ({ optionId, ...(kind !== undefined ? { kind } : {}) })

describe("readOption", () => {
  it.each([
    [O("a", "allow_once"), "allow_once"],
    [O("a", "allow_always"), "allow_always"],
    [O("a", "allow"), "allow_once"],
    [O("a", "reject_once"), "refuse"],
    [O("a", "reject_always"), "refuse"],
    [O("a", "deny"), "refuse"],
    [O("allow_once"), "allow_once"],
    [O("reject_once"), "refuse"],
    [O("proceed"), "unclear"],
    [O("yes", "yes"), "unclear"],
    [O("a", "weird"), "unclear"],
    [O("a", ""), "unclear"],
  ])("%j reads as %s", (option, reading) => {
    expect(readOption(option)).toBe(reading)
  })

  it("the one option sent for an approval is a plain allow-once; never an always or an unclear one", () => {
    expect(onlyAllowOnce([O("p"), O("always", "allow_always"), O("once", "allow_once")])?.optionId).toBe("once")
    expect(onlyAllowOnce([O("p"), O("always", "allow_always")])).toBeUndefined()
    expect(onlyAllowOnce([O("p", "yes")])).toBeUndefined()
    expect(refusalOption([O("p"), O("no", "reject_always"), O("n1", "reject_once")])?.optionId).toBe("n1")
    expect(refusalOption([O("p")])).toBeUndefined()
  })

  it("the checks that guard a grant still read an unclear option as one (the harness may take it as a yes)", () => {
    expect(optionEffect([O("proceed")], { decision: "approve" })).toBe("grant")
    expect(optionEffect([O("a", "allow_always")], { decision: "approve", scope: "always" })).toBe("grant-always")
    expect(optionEffect([O("n", "reject_once")], { decision: "deny" })).toBe("refuse")
    expect(effectiveDecision([O("n", "reject_once")], { optionId: "n" }, "approve")).toBe("deny")
  })
})

describe("a reach answer through the same reader", () => {
  const judges = (options: Array<{ optionId: string; kind?: string }>, sent: unknown[]) => ({
    permissions: {
      channels: ["telegram"],
      listPendingPermissions: () => [{ id: "p1", sessionId: "s", toolCallId: "p1", text: "?", options: options.map(o => ({ name: o.optionId, ...o })), requestedAt: "x" }],
      respondPermission: async (_id: string, input: unknown) => { sent.push(input); return { ok: true as const } },
    },
  }) as never
  it.each([
    ["allow_once", [O("allow_once", "allow_once")], true],
    ["allow_always", [O("allow_always", "allow_always")], true],
    ["reject_once", [O("reject_once", "reject_once")], true],
    ["proceed", [O("proceed")], false],
    ["weird", [O("weird", "weird")], false],
  ])("option %s: decided=%s", async (option, options, decided) => {
    const sent: unknown[] = []
    const r = await applyReachAnswer(judges(options, sent), { channel: "telegram" }, { dedupeKey: permissionDedupeKey("p1"), option, actor: { kind: "human", verifiedBy: "test" } } as never)
    expect(r.ok).toBe(decided)
    expect(sent).toHaveLength(decided ? 1 : 0)
  })
})
