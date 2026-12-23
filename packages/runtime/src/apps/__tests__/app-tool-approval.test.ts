import { describe, expect, it, vi } from "vitest"
import type { ToolHandle } from "@agentproto/tool"
import { authorizeAppTool, defaultToolApprovalPolicy, type AppToolApprovals, type ToolApprovalPolicy } from "../tool-approval.js"
import { resolveToolExecutionMode, type ToolModeResolver, type ToolModeResolverInput } from "../../tool-mode/index.js"
import type { ActionGate } from "../../permissions/action-gate.js"

const tool = (approval: ToolHandle["approval"], mutates: string[] = []) => ({ id: "sample.tool", name: "Sample", version: "1.0.0", approval, mutates }) as unknown as ToolHandle

/** A mode resolver backed by a settings record, the same shape `tools.modes` holds. */
const modes = (record: Record<string, { mode: string }>): ToolModeResolver => (input: ToolModeResolverInput) => resolveToolExecutionMode(record as never, input)

const idleGate = (bypassed: () => void = () => {}) =>
  ({ mode: "observe", registry: { lookup: () => undefined }, decide: () => ({ verdict: "allow", mode: "observe", wouldDeny: false }), bypassed }) as unknown as ActionGate

const allow = (): ToolApprovalPolicy => () => "allow"
const ask = (): ToolApprovalPolicy => () => "approve"

describe("bundled tool approval", () => {
  it("does not ask for approval for auto and non-mutating on-mutate", async () => {
    await expect(authorizeAppTool(tool("auto"), "@test/app", {}, {})).resolves.toBeUndefined()
    await expect(authorizeAppTool(tool("on-mutate"), "@test/app", {}, {})).resolves.toBeUndefined()
  })
  it("fails closed for mutating calls, unknown policies and missing approvals", async () => {
    await expect(authorizeAppTool(tool("on-mutate", ["data:write"]), "@test/app", {}, {})).rejects.toThrow(/approval engine/)
    await expect(authorizeAppTool(tool("policy:example"), "@test/app", {}, {})).rejects.toThrow(/policy.*not configured/)
    await expect(authorizeAppTool(tool("policy:example"), "@test/app", {}, { policy: () => "deny" })).rejects.toThrow(/refused/)
  })
  it("refuses a denied approval without consuming it", async () => {
    const request = vi.fn(() => ({ id: "a", status: "pending" }))
    const wait = vi.fn(async () => ({ id: "a", status: "denied" }))
    const consume = vi.fn()
    const approvals = { request, wait, consume } as unknown as AppToolApprovals
    await expect(authorizeAppTool(tool("always"), "@test/app", {}, { approvals })).rejects.toThrow(/denied/)
    expect(consume).not.toHaveBeenCalled()
  })
  it("hands the driver a receipt only after the native approval was consumed", async () => {
    const request = () => ({ id: "apr_key", status: "pending" as const })
    const wait = async () => ({ id: "apr_key", status: "approved" as const })
    const consume = vi.fn()
    const onApproved = vi.fn()
    const approvals = { request, wait, consume }
    await authorizeAppTool(tool("policy:access-approve"), "@example/console", {}, { approvals, policy: ask(), onApproved })
    expect(onApproved).toHaveBeenCalledOnce()
    expect(onApproved).toHaveBeenCalledWith("apr_key")
    expect(onApproved.mock.invocationCallOrder[0]).toBeGreaterThan(consume.mock.invocationCallOrder[0]!)
    onApproved.mockClear()
    consume.mockImplementationOnce(() => { throw new Error("approval already consumed") })
    await expect(authorizeAppTool(tool("policy:access-approve"), "@example/console", {}, { approvals, policy: ask(), onApproved })).rejects.toThrow("approval already consumed")
    expect(onApproved).not.toHaveBeenCalled()
  })

  it("refuses cancellation while waiting without consuming approval", async () => {
    const controller = new AbortController()
    const consume = vi.fn()
    const approvals = { request: () => ({ id: "a", status: "pending" }), wait: () => new Promise(() => {}), consume } as unknown as AppToolApprovals
    const result = authorizeAppTool(tool("always"), "@test/app", {}, { approvals, signal: controller.signal })
    controller.abort()
    await expect(result).rejects.toThrow(/cancelled/)
    expect(consume).not.toHaveBeenCalled()
  })
  it("pins the input, requester and policy before consuming approval", async () => {
    const args = { token: "sensitive-value", count: 1 }
    let payload: unknown
    const request = vi.fn((input: { payload: unknown }) => { payload = input.payload; return { id: "a", status: "pending" } })
    const wait = vi.fn(async () => { args.count = 2; return { id: "a", status: "approved" } })
    const consume = vi.fn((_id: string, _requester: unknown, current: unknown) => { if (JSON.stringify(current) !== JSON.stringify(payload)) throw new Error("payload changed") })
    const approvals = { request, wait, consume } as unknown as AppToolApprovals
    await expect(authorizeAppTool(tool("policy:example"), "@test/app", args, { approvals, callerSessionId: "s1", policy: () => "approve" })).rejects.toThrow(/payload changed/)
    // What is stored (the digest and the legacy preview) never holds the value. The real arguments reach the
    // engine only as the card input, which the engine masks and never stores (see approvals-readable-card.test.ts).
    const sent = request.mock.calls[0]![0] as { payload: unknown; preview: unknown }
    expect(JSON.stringify([sent.payload, sent.preview])).not.toContain("sensitive-value")
    expect(consume.mock.calls[0]?.[1]).toEqual({ sessionId: "s1" })
  })

  describe("a tools.modes line on the policy target wins over the policy's answer", () => {
    const approaches = { request: vi.fn(() => ({ id: "a", status: "pending" })), wait: vi.fn(async () => ({ id: "a", status: "approved" })), consume: vi.fn() }
    const approvals = () => approaches as unknown as AppToolApprovals

    it("an approve line asks a human even when the policy allows", async () => {
      const request = vi.fn(() => ({ id: "a", status: "pending" }))
      const wait = vi.fn(async () => ({ id: "a", status: "approved" }))
      const consume = vi.fn()
      const app = { request, wait, consume } as unknown as AppToolApprovals
      await expect(
        authorizeAppTool(tool("policy:example"), "@test/app", {}, { approvals: app, policy: allow(), mode: modes({ "policy:example": { mode: "approve" } }) }),
      ).resolves.toBeUndefined()
      expect(request).toHaveBeenCalledOnce()
      expect(consume).toHaveBeenCalledOnce()
    })

    it("a bypass line runs the call even when the policy would ask, and the bypass is journalled", async () => {
      const bypassed = vi.fn()
      const request = vi.fn()
      await expect(
        authorizeAppTool(tool("policy:example"), "@test/app", {}, {
          approvals: approvals(),
          policy: ask(),
          actionGate: idleGate(bypassed),
          mode: modes({ "policy:example": { mode: "bypass" } }),
        }),
      ).resolves.toBeUndefined()
      expect(request).not.toHaveBeenCalled()
      expect(bypassed).toHaveBeenCalledOnce()
    })

    it("without a line the policy's answer stays the default: allow runs the call", async () => {
      await expect(
        authorizeAppTool(tool("policy:example"), "@test/app", {}, { approvals: approvals(), policy: allow(), mode: modes({}) }),
      ).resolves.toBeUndefined()
      expect(approaches.request).not.toHaveBeenCalled()
    })

    it("without a line the policy's answer stays the default: approve asks", async () => {
      const request = vi.fn(() => ({ id: "a", status: "pending" }))
      const wait = vi.fn(async () => ({ id: "a", status: "approved" }))
      const consume = vi.fn()
      await expect(
        authorizeAppTool(tool("policy:example"), "@test/app", {}, { approvals: { request, wait, consume } as unknown as AppToolApprovals, policy: ask(), mode: modes({}) }),
      ).resolves.toBeUndefined()
      expect(request).toHaveBeenCalledOnce()
      expect(consume).toHaveBeenCalledOnce()
    })

    it("a bypass line still applies an explicit deny verdict from the action gate", async () => {
      const gate = {
        mode: "observe",
        registry: { lookup: () => undefined },
        decide: () => ({ verdict: "deny", reason: "denied by grant", mode: "observe", wouldDeny: false }),
        bypassed: vi.fn(),
      } as unknown as ActionGate
      await expect(
        authorizeAppTool(tool("policy:example"), "@test/app", {}, { approvals: approvals(), policy: ask(), actionGate: gate, mode: modes({ "policy:example": { mode: "bypass" } }) }),
      ).rejects.toThrow(/denied by grant/)
      expect(gate.bypassed).not.toHaveBeenCalled()
    })

    it("a policy tool with no supplied policy is refused outright; the daemon's supplied default asks a human, never runs directly", async () => {
      // The refusal a caller sees when it passes no policy (fail closed).
      await expect(
        authorizeAppTool(tool("policy:example"), "@test/app", {}, { approvals: approvals() }),
      ).rejects.toThrow(/not configured/)
      // The daemon passes `defaultToolApprovalPolicy` at every approval site;
      // that wiring is what turns the refusal into a human approval.
      expect(defaultToolApprovalPolicy("example", tool("policy:example"), {}, "@test/app")).toBe("approve")
      const request = vi.fn(() => ({ id: "a", status: "pending" }))
      const wait = vi.fn(async () => ({ id: "a", status: "approved" }))
      const consume = vi.fn()
      await expect(
        authorizeAppTool(tool("policy:example"), "@test/app", {}, { approvals: { request, wait, consume } as unknown as AppToolApprovals, policy: defaultToolApprovalPolicy, mode: modes({}) }),
      ).resolves.toBeUndefined()
      expect(request).toHaveBeenCalledOnce()
      expect(consume).toHaveBeenCalledOnce()
    })
  })
})
