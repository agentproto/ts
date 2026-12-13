import { describe, expect, it, vi } from "vitest"
import type { ToolHandle } from "@agentproto/tool"
import { authorizeAppTool, type AppToolApprovals } from "../apps/tool-approval.js"

const tool = (approval: ToolHandle["approval"], mutates: string[] = []) => ({ id: "sample.tool", name: "Sample", version: "1.0.0", approval, mutates }) as unknown as ToolHandle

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
    expect(JSON.stringify(request.mock.calls)).not.toContain("sensitive-value")
    expect(consume.mock.calls[0]?.[1]).toEqual({ sessionId: "s1" })
  })
})
