/**
 * The user-settable execution modes an app tool call runs under, applied by
 * `authorizeAppTool`: `auto` runs without a prompt but honours the action
 * gate's ask verdict, `approve` always asks through the approval engine,
 * `bypass` runs without a prompt and ignores an ask verdict. An explicit deny
 * verdict from the action gate is applied in every mode. The mode is resolved
 * per call, so a change applies on the next call.
 */

import { describe, expect, it, vi } from "vitest"
import type { ToolHandle } from "@agentproto/tool"
import { authorizeAppTool, declareAppToolActions, type AppToolApprovals } from "../apps/tool-approval.js"
import { ActionRegistry, createActionGate, installActionGate, installedActionGate, type ActionGateMode } from "../permissions/action-gate.js"
import { resolveToolExecutionMode } from "../tool-mode/index.js"

const tool = (approval: ToolHandle["approval"], mutates: string[] = [], metadata?: Record<string, unknown>) =>
  ({ id: "entry", name: "Entry", version: "1.0.0", approval, mutates, metadata }) as unknown as ToolHandle

const toolWithId = (id: string, approval: ToolHandle["approval"], mutates: string[] = [], metadata?: Record<string, unknown>) =>
  ({ id, name: id, version: "1.0.0", approval, mutates, metadata }) as unknown as ToolHandle

const APP = "@test/app"

function memoryGate(mode: ActionGateMode, registry = new ActionRegistry()) {
  return createActionGate({ mode, registry })
}

const approvalsStub = () => {
  const request = vi.fn(() => ({ id: "approval-1", status: "approved" as const }))
  const wait = vi.fn()
  const consume = vi.fn()
  return { stub: { request, wait, consume } as unknown as AppToolApprovals, request, consume }
}

describe("authorizeAppTool: execution modes", () => {
  it("bypass: runs without a prompt and without consuming the approval engine", async () => {
    const { stub, request } = approvalsStub()
    const log = vi.fn()
    await expect(authorizeAppTool(tool("always"), APP, {}, { approvals: stub, mode: () => ({ mode: "bypass", source: "user-tool" }), log })).resolves.toBeUndefined()
    expect(request).not.toHaveBeenCalled()
    // Every call is journaled with the mode and its source.
    expect(log).toHaveBeenCalledWith(expect.stringContaining("mode=bypass"))
    expect(log).toHaveBeenCalledWith(expect.stringContaining("source=user-tool"))
    expect(log).toHaveBeenCalledWith(expect.stringContaining(`tool=app:${APP}/entry`))
  })

  it("bypass: ignores the action gate's ask verdict (a declared, effective action)", async () => {
    const registry = new ActionRegistry()
    registry.declare({ tool: `app:${APP}/entry`, action: "books:create", effect: "effect" })
    const { stub, request } = approvalsStub()
    await expect(authorizeAppTool(tool("always"), APP, {}, { approvals: stub, actionGate: memoryGate("enforce", registry), mode: () => ({ mode: "bypass", source: "user-tool" }) })).resolves.toBeUndefined()
    expect(request).not.toHaveBeenCalled()
  })

  it("bypass: an explicit deny verdict from the action gate is still applied", async () => {
    const { stub } = approvalsStub()
    // An unclassified, mutating call under an enforce gate is denied.
    await expect(authorizeAppTool(tool("always", ["data:write"]), APP, {}, { approvals: stub, actionGate: memoryGate("enforce"), mode: () => ({ mode: "bypass", source: "user-tool" }) })).rejects.toThrow(/unclassified/)
  })

  it("approve: asks through the approval engine even when the tool declares auto", async () => {
    const { stub, request, consume } = approvalsStub()
    await expect(authorizeAppTool(tool("auto"), APP, {}, { approvals: stub, mode: () => ({ mode: "approve", source: "user-tool" }) })).resolves.toBeUndefined()
    expect(request).toHaveBeenCalledTimes(1)
    expect(consume).toHaveBeenCalledTimes(1)
  })

  it("the resolved approver rides on the request opened to the engine", async () => {
    const { stub, request } = approvalsStub()
    await expect(authorizeAppTool(tool("always"), APP, {}, { approvals: stub, mode: () => ({ mode: "approve", approver: "agent", source: "user-tool" }) })).resolves.toBeUndefined()
    // The request is opened with the requester as a second argument.
    expect(request).toHaveBeenCalledWith(expect.objectContaining({ approver: "agent" }), expect.anything())
  })

  it("an approve line without approver opens the request with none: an absent record field reads as human", async () => {
    const { stub, request } = approvalsStub()
    await expect(authorizeAppTool(tool("always"), APP, {}, { approvals: stub, mode: () => ({ mode: "approve", source: "user-tool" }) })).resolves.toBeUndefined()
    expect(request).toHaveBeenCalledWith(expect.not.objectContaining({ approver: expect.anything() }), expect.anything())
  })

  it("auto: runs without a prompt even when the tool declares always", async () => {
    const { stub, request } = approvalsStub()
    await expect(authorizeAppTool(tool("always"), APP, {}, { approvals: stub, mode: () => ({ mode: "auto", source: "user-tool" }) })).resolves.toBeUndefined()
    expect(request).not.toHaveBeenCalled()
  })

  it("auto: honours the action gate's ask verdict by asking through the engine", async () => {
    const registry = new ActionRegistry()
    registry.declare({ tool: `app:${APP}/entry`, action: "books:create", effect: "effect" })
    const { stub, request } = approvalsStub()
    await expect(authorizeAppTool(tool("always"), APP, {}, { approvals: stub, actionGate: memoryGate("enforce", registry), mode: () => ({ mode: "auto", source: "user-tool" }) })).resolves.toBeUndefined()
    expect(request).toHaveBeenCalledTimes(1)
  })

  it("a user pin on the tool beats a pin on the action", async () => {
    const { stub, request } = approvalsStub()
    const mode = (input: { appId: string; toolId: string; action?: string }) =>
      resolveToolExecutionMode({ [`app:${APP}/entry`]: { mode: "auto" }, "action:books:create": { mode: "approve" } }, input)
    await expect(authorizeAppTool(tool("always"), APP, {}, { approvals: stub, mode })).resolves.toBeUndefined()
    expect(request).not.toHaveBeenCalled()
  })

  it("a pin on the action beats the tool's own default", async () => {
    const { stub, request } = approvalsStub()
    // The tool must declare the action for the action pin to apply.
    const mode = (input: { appId: string; toolId: string; action?: string }) =>
      resolveToolExecutionMode({ "action:books:create": { mode: "approve" } }, input)
    await expect(authorizeAppTool(tool("auto", [], { "agentproto.action": "books:create" }), APP, {}, { approvals: stub, mode })).resolves.toBeUndefined()
    expect(request).toHaveBeenCalledTimes(1)
  })

  it("a mode change applies on the next call, without reloading the app", async () => {
    const { stub, request } = approvalsStub()
    const modes: Record<string, { mode: "auto" | "approve" | "bypass" }> = { [`app:${APP}/entry`]: { mode: "approve" } }
    const mode = (input: { appId: string; toolId: string }) => resolveToolExecutionMode(modes, input)
    await expect(authorizeAppTool(tool("auto"), APP, {}, { approvals: stub, mode })).resolves.toBeUndefined()
    expect(request).toHaveBeenCalledTimes(1)
    // The next call reads the (changed) record again: no reload, no restart.
    modes[`app:${APP}/entry`] = { mode: "bypass" }
    await expect(authorizeAppTool(tool("auto"), APP, {}, { approvals: stub, mode })).resolves.toBeUndefined()
    expect(request).toHaveBeenCalledTimes(1)
  })

  it("a user mode beats a policy: tool's own class; without one the policy still fails closed", async () => {
    const { stub, request } = approvalsStub()
    await expect(authorizeAppTool(tool("policy:example"), APP, {}, { approvals: stub, mode: () => ({ mode: "approve", source: "user-tool" }) })).resolves.toBeUndefined()
    expect(request).toHaveBeenCalledTimes(1)
    await expect(authorizeAppTool(tool("policy:example"), APP, {}, { approvals: stub })).rejects.toThrow(/not configured/)
  })
})

describe("declareAppToolActions", () => {
  it("registers the action a TOOL.md declares, with its effect class", () => {
    installActionGate(createActionGate({ mode: "enforce", registry: new ActionRegistry() }))
    try {
      declareAppToolActions(APP, [
        toolWithId("post-entry", "auto", ["data:write"], { "agentproto.action": "books:create" }),
        toolWithId("list-books", "auto", [], { "agentproto.action": "books:read" }),
      ])
      const registry = installedActionGate()?.registry
      expect(registry?.lookup(`app:${APP}/post-entry`)).toMatchObject({ action: "books:create", effect: "effect" })
      expect(registry?.lookup(`app:${APP}/list-books`)).toMatchObject({ action: "books:read", effect: "none" })
    } finally {
      // Never leak the installed gate into another test in this file.
      installActionGate(undefined)
    }
  })

  it("registers nothing for a tool that declares no action", () => {
    const registry = new ActionRegistry()
    declareAppToolActions(APP, [tool("auto")])
    expect(registry.lookup(`app:${APP}/entry`)).toBeUndefined()
  })
})
