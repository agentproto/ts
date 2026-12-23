import { describe, expect, it } from "vitest"

import { BUILTIN_DETACH_NATIVE_TOOLS, BUILTIN_DETACH_WAIT_TOOLS, builtinDetachSetting, isBuiltinDetachTool, resolveDetach } from "./detach-config.js"
import type { DetachResolveInput, DetachRunTool } from "./types.js"

const table: Readonly<Record<string, DetachRunTool>> = {
  run_tool: { setting: { mode: "auto", afterMs: 7000 }, waits: a => a.wait === true },
  boom_tool: {
    setting: { mode: "auto" },
    waits: () => {
      throw new Error("boom")
    },
  },
}
const input = (o: Partial<DetachResolveInput> = {}): DetachResolveInput => ({
  targetId: "agentproto/run_tool",
  tool: "run_tool",
  callerSessionId: "s1",
  ...o,
})
const resolve = (i: DetachResolveInput) => resolveDetach(i, table)

describe("run table", () => {
  it("a tool outside the table resolves as before", () => {
    const i = input({ targetId: "agentproto/made_up_tool", tool: "made_up_tool", args: { wait: true } })
    expect(resolve(i)).toEqual(resolveDetach(i))
    expect(resolve(i)).toMatchObject({ mode: "never", layer: "host" })
    expect(isBuiltinDetachTool("made_up_tool", table)).toBe(false)
  })

  it("every existing built-in tool resolves the same with and without a run table", () => {
    const names = [...BUILTIN_DETACH_NATIVE_TOOLS, ...Object.keys(BUILTIN_DETACH_WAIT_TOOLS)]
    expect(names.length).toBeGreaterThan(0)
    for (const tool of names) {
      const i = input({ targetId: `agentproto/${tool}`, tool, args: { wait: true } })
      expect(resolve(i)).toEqual(resolveDetach(i, {}))
      expect(builtinDetachSetting(i.targetId, i.args, table)).toEqual(builtinDetachSetting(i.targetId, i.args, {}))
      expect(builtinDetachSetting(i.targetId, i.args, table)).toBeDefined()
      expect(isBuiltinDetachTool(tool, table)).toBe(true)
    }
  })

  it("covers the detach argument injection", () => {
    expect(isBuiltinDetachTool("run_tool", table)).toBe(true)
    expect(isBuiltinDetachTool("other", table)).toBe(false)
  })

  it("a waiting call gets the built-in setting, and the other layers still apply", () => {
    expect(resolve(input({ args: { wait: true } }))).toMatchObject({ mode: "auto", afterMs: 7000, layer: "builtin" })
    expect(resolve(input({ args: { wait: true }, config: { "agentproto/run_tool": { mode: "never" } } }))).toMatchObject({ mode: "never", layer: "config" })
    expect(resolve(input({ args: { wait: true }, session: { mode: "always" } }))).toMatchObject({ mode: "always", layer: "session" })
  })

  it("a call that does not wait stays synchronous under config and host default auto", () => {
    const cfg = { "agentproto/run_tool": { mode: "auto" as const } }
    expect(resolve(input({ args: { wait: false }, config: cfg }))).toMatchObject({ mode: "never", layer: "run-no-wait" })
    expect(resolve(input({ args: {}, hostDefault: { mode: "auto" } }))).toMatchObject({ mode: "never", layer: "run-no-wait" })
    expect(resolve(input({ args: {}, session: { mode: "auto" } }))).toMatchObject({ mode: "never", layer: "run-no-wait" })
    expect(resolve(input())).toMatchObject({ mode: "never", layer: "run-no-wait" })
  })

  it("the call itself can still ask on a call that does not wait", () => {
    expect(resolve(input({ args: {}, callArg: "always" }))).toMatchObject({ mode: "always", layer: "call" })
    expect(resolve(input({ args: {}, meta: "auto" }))).toMatchObject({ mode: "auto", layer: "meta" })
  })

  it("a predicate that throws counts as not waiting", () => {
    const r = resolveDetach(input({ targetId: "agentproto/boom_tool", tool: "boom_tool", args: { wait: true } }), table)
    expect(r).toMatchObject({ mode: "never", layer: "run-no-wait" })
    expect(builtinDetachSetting("agentproto/boom_tool", {}, table)).toBeUndefined()
  })

  it("the floor still comes first", () => {
    expect(resolve(input({ args: { wait: true }, callerWakeable: false }))).toMatchObject({ layer: "floor", reason: "unwakeable-caller" })
  })
})
