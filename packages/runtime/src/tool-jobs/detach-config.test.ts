import { describe, expect, it } from "vitest"

import { BUILTIN_DETACH_WAIT_TOOLS, builtinDetachSetting, clampAfterMs, floorReason, isBuiltinDetachTool, resolveDetach, runToolCancelNote } from "./detach-config.js"
import { HOST_DETACH_DEFAULT, type DetachResolveInput } from "./types.js"

const base = (o: Partial<DetachResolveInput> = {}): DetachResolveInput => ({
  targetId: "agentproto/command_execute",
  tool: "command_execute",
  callerSessionId: "s1",
  ...o,
})

describe("floor: callers and mounts the daemon cannot serve", () => {
  it("an unwakeable caller and a mount without tool_job_get stay synchronous whatever is configured", () => {
    const config = { "agentproto/command_execute": { mode: "always" as const } }
    expect(resolveDetach(base({ config, callArg: "always", callerWakeable: false }))).toMatchObject({ mode: "never", layer: "floor", reason: "unwakeable-caller" })
    expect(resolveDetach(base({ config, callArg: "always", jobToolsAvailable: false }))).toMatchObject({ mode: "never", layer: "floor", reason: "no-job-tools" })
    expect(resolveDetach(base({ config, callerWakeable: true, jobToolsAvailable: true }))).toMatchObject({ mode: "always" })
  })
})

describe("resolveDetach", () => {
  it("the host default of this slice is never", () => {
    expect(HOST_DETACH_DEFAULT.mode).toBe("never")
    const r = resolveDetach(base({ targetId: "agentproto/file_read", tool: "file_read" }))
    expect(r).toMatchObject({ mode: "never", layer: "host", afterMs: 15_000 })
  })

  it("the long-work list is auto by built-in default, and only that list", () => {
    for (const t of ["mcp_imported_call", "app_tool_call", "command_execute"]) {
      expect(resolveDetach(base({ targetId: `agentproto/${t}`, tool: t }))).toMatchObject({ mode: "auto", layer: "builtin" })
    }
    // Tools with their own wait / waitMs / *_status contract or a run id are not in the list.
    for (const t of ["review_run", "cron_run", "app_call", "branch_gc", "worktree_gc", "session_gc", "sandbox_checkpoint_gc", "session_wrapup_plan", "session_wrapup_apply"]) {
      expect(resolveDetach(base({ targetId: `agentproto/${t}`, tool: t }))).toMatchObject({ mode: "never", layer: "host" })
    }
    expect(builtinDetachSetting("app:crm/export")).toEqual({ mode: "auto" })
    expect(builtinDetachSetting("crm/export")).toBeUndefined()
  })

  it("order: call arg, meta, session, config, builtin, host", () => {
    const config = { "agentproto/command_execute": { mode: "never" as const, afterMs: 5_000 } }
    expect(resolveDetach(base({ config })).layer).toBe("config")
    expect(resolveDetach(base({ config, session: { mode: "always" } })).layer).toBe("session")
    expect(resolveDetach(base({ config, session: { mode: "always" }, meta: "never" })).layer).toBe("meta")
    expect(resolveDetach(base({ config, session: { mode: "always" }, meta: "never", callArg: "auto" }))).toMatchObject({ layer: "call", mode: "auto" })
  })

  it("a mode-only layer inherits afterMs from the next layer; always is 0; afterMs is clamped", () => {
    const config = { "agentproto/command_execute": { mode: "auto" as const, afterMs: 30_000 } }
    expect(resolveDetach(base({ config, callArg: "auto" })).afterMs).toBe(30_000)
    expect(resolveDetach(base({ config, callArg: "always" })).afterMs).toBe(0)
    expect(resolveDetach(base({ config: { "agentproto/command_execute": { mode: "auto", afterMs: 999_999 } } })).afterMs).toBe(45_000)
    expect(clampAfterMs(10)).toBe(1_000)
    expect(clampAfterMs(Number.NaN)).toBe(15_000)
  })

  it("exact config id beats a wildcard; the longest wildcard wins", () => {
    const config = {
      "crm/*": { mode: "never" as const },
      "crm/export*": { mode: "always" as const },
      "crm/export_all": { mode: "auto" as const },
    }
    const r = (t: string) => resolveDetach(base({ targetId: `crm/${t}`, tool: t, config })).mode
    expect(r("export_all")).toBe("auto")
    expect(r("export_x")).toBe("always")
    expect(r("other")).toBe("never")
  })

  it("an app target wildcard in config applies", () => {
    const config = { "app:crm/*": { mode: "never" as const } }
    expect(resolveDetach(base({ targetId: "app:crm/export", tool: "export", config }))).toMatchObject({ mode: "never", layer: "config" })
  })
})

describe("the floor", () => {
  it("no caller session resolves to synchronous whatever the config, call or meta says", () => {
    const r = resolveDetach(base({ callerSessionId: undefined, callArg: "always", meta: "always", session: { mode: "always" }, config: { "agentproto/command_execute": { mode: "always" } }, hostDefault: { mode: "always" } }))
    expect(r).toMatchObject({ mode: "never", layer: "floor", reason: "no-caller" })
    expect(resolveDetach(base({ callerSessionId: "" })).reason).toBe("no-caller")
  })

  it.each([
    ["tool_job_get", "tool-job-tool"],
    ["tool_job_list", "tool-job-tool"],
    ["tool_job_cancel", "tool-job-tool"],
    ["approval_consume", "approval-resolution"],
    ["permissions_respond", "approval-resolution"],
  ])("a config entry (exact or wildcard) cannot detach %s", (tool, reason) => {
    for (const config of [{ [`agentproto/${tool}`]: { mode: "always" as const } }, { "agentproto/*": { mode: "always" as const } }]) {
      const r = resolveDetach(base({ targetId: `agentproto/${tool}`, tool, config, callArg: "always", session: { mode: "always" } }))
      expect(r).toMatchObject({ mode: "never", layer: "floor", reason })
    }
  })

  it("agent_start / agent_prompt answered as a task, output schema, ui result, input-required", () => {
    const a = (o: Partial<DetachResolveInput>) => floorReason(base({ targetId: "agentproto/agent_start", tool: "agent_start", ...o }))
    expect(a({ answeredAsTask: true })).toBe("agent-task")
    expect(a({})).toBeUndefined()
    expect(floorReason(base({ hasOutputSchema: true }))).toBe("output-schema")
    expect(floorReason(base({ hasUiResult: true }))).toBe("ui-resource")
    expect(floorReason(base({ inputRequired: true }))).toBe("input-required")
  })

  it("an imported tool that shares a floor tool's name is not in the floor", () => {
    expect(floorReason(base({ targetId: "crm/approval_consume", tool: "approval_consume" }))).toBeUndefined()
  })

  it("the 16-open-jobs cap forces synchronous", () => {
    expect(resolveDetach(base({ openJobCount: 15 })).mode).toBe("auto")
    expect(resolveDetach(base({ openJobCount: 16, callArg: "always" }))).toMatchObject({ mode: "never", reason: "job-cap" })
  })
})

describe("built-in wait tools table", () => {
  it("holds approval_wait, auto after ten seconds; the host default stays never", () => {
    expect(BUILTIN_DETACH_WAIT_TOOLS["approval_wait"]).toEqual({ mode: "auto", afterMs: 10000 })
    expect(isBuiltinDetachTool("approval_wait")).toBe(true)
    expect(builtinDetachSetting("agentproto/approval_wait")).toEqual({ mode: "auto", afterMs: 10000 })
  })

  it("lists session_monitor at auto after 10 s, and the host default stays never", () => {
    expect(BUILTIN_DETACH_WAIT_TOOLS.session_monitor).toEqual({ mode: "auto", afterMs: 10_000 })
    expect(builtinDetachSetting("agentproto/session_monitor")).toEqual({ mode: "auto", afterMs: 10_000 })
    expect(isBuiltinDetachTool("session_monitor")).toBe(true)
  })

  it("lists inbox_wait as auto after 10 s, and the host default stays never", () => {
    expect(BUILTIN_DETACH_WAIT_TOOLS.inbox_wait).toEqual({ mode: "auto", afterMs: 10000 })
    expect(isBuiltinDetachTool("inbox_wait")).toBe(true)
    expect(builtinDetachSetting("agentproto/inbox_wait")).toEqual({ mode: "auto", afterMs: 10000 })
    expect(isBuiltinDetachTool("command_execute")).toBe(true)
    expect(isBuiltinDetachTool("file_read")).toBe(false)
  })

  it("never reads an inherited key as a built-in tool", () => {
    for (const key of ["constructor", "toString", "__proto__", "hasOwnProperty"]) {
      expect(isBuiltinDetachTool(key)).toBe(false)
      expect(builtinDetachSetting(`agentproto/${key}`)).toBeUndefined()
    }
  })

  it("agent_start is in the run table: auto only for a call that waits with a prompt", () => {
    const call = (args: Record<string, unknown>, o: Partial<DetachResolveInput> = {}) =>
      resolveDetach({ targetId: "agentproto/agent_start", tool: "agent_start", callerSessionId: "s1", args, ...o })
    expect(isBuiltinDetachTool("agent_start")).toBe(true)
    expect(call({ wait: true, prompt: "go" })).toMatchObject({ mode: "auto", afterMs: 15_000, layer: "builtin" })
    expect(call({ wait: true })).toMatchObject({ mode: "never", layer: "run-no-wait" })
    expect(call({ wait: false, prompt: "go" }, { hostDefault: { mode: "auto" } })).toMatchObject({ mode: "never", layer: "run-no-wait" })
    expect(call({ wait: true, prompt: "go" }, { answeredAsTask: true })).toMatchObject({ layer: "floor", reason: "agent-task" })
    expect(call({ wait: true, prompt: "go" }, { config: { "agentproto/agent_start": { mode: "never" } } })).toMatchObject({ mode: "never", layer: "config" })
  })
})

describe("run table: device_prompt and app_run", () => {
  const input = (tool: string, args: Record<string, unknown>, o: Partial<DetachResolveInput> = {}): DetachResolveInput => ({
    targetId: `agentproto/${tool}`,
    tool,
    callerSessionId: "s1",
    args,
    ...o,
  })

  it("device_prompt waits only with wait: true", () => {
    expect(resolveDetach(input("device_prompt", { wait: true }))).toMatchObject({ mode: "auto", layer: "builtin" })
    expect(resolveDetach(input("device_prompt", {}))).toMatchObject({ mode: "never", layer: "run-no-wait" })
    expect(resolveDetach(input("device_prompt", { wait: false }, { hostDefault: { mode: "auto" } }))).toMatchObject({ mode: "never", layer: "run-no-wait" })
  })

  it("app_run waits only for a sequence that does not say wait: false", () => {
    expect(resolveDetach(input("app_run", { sequence: ["a"] }))).toMatchObject({ mode: "auto", layer: "builtin" })
    expect(resolveDetach(input("app_run", { sequence: ["a"], wait: true }))).toMatchObject({ mode: "auto", layer: "builtin" })
    expect(resolveDetach(input("app_run", { sequence: ["a"], wait: false }))).toMatchObject({ mode: "never", layer: "run-no-wait" })
    expect(resolveDetach(input("app_run", { agents: ["a"] }, { hostDefault: { mode: "auto" } }))).toMatchObject({ mode: "never", layer: "run-no-wait" })
    expect(resolveDetach(input("app_run", { sequence: "a" }))).toMatchObject({ mode: "never", layer: "run-no-wait" })
  })

  it("both get the optional detach argument and stay synchronous without a caller", () => {
    expect(isBuiltinDetachTool("device_prompt")).toBe(true)
    expect(isBuiltinDetachTool("app_run")).toBe(true)
    expect(resolveDetach(input("app_run", { sequence: ["a"] }, { callerSessionId: undefined }))).toMatchObject({ layer: "floor", reason: "no-caller" })
  })
})

describe("runToolCancelNote", () => {
  it("answers for a waiting run tool only", () => {
    expect(runToolCancelNote("device_prompt", { wait: true })).toMatch(/Nothing was sent to the host/)
    expect(runToolCancelNote("device_prompt", {})).toBeUndefined()
    expect(runToolCancelNote("app_run", { sequence: ["a"] })).toMatch(/No further agent/)
    expect(runToolCancelNote("app_run", { sequence: ["a"], wait: false })).toBeUndefined()
    expect(runToolCancelNote("command_execute", { wait: true })).toBeUndefined()
  })
})
