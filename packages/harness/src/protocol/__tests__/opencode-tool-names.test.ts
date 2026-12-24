import { describe, expect, it } from "vitest"
import { readFileSync } from "node:fs"
import { opencodeToolNames } from "../opencode-tool-names.js"
import { createToolCallAnnouncements, resolvePermissionToolName } from "../permission-tool-name.js"

type Frame = { announcement: { sessionId: string; update: Record<string, unknown> }; request: { sessionId: string; toolCall: Record<string, unknown> } }
const FRAMES = JSON.parse(readFileSync(new URL("../../../../runtime/src/approvals/__tests__/fixtures/opencode-permission-frames.json", import.meta.url), "utf8")) as Record<string, Frame>
const TOOLS = ["shell", "write", "edit", "webfetch", "srv_ok"] as const

/** The proved name of a request, the way the arm reads it. */
function proved(frame: Frame, o: { complete: boolean; announce?: "same" | "absent" | "other"; requestName?: string | null; harness?: "opencode" | "other" }): string | undefined {
  const a = createToolCallAnnouncements(undefined, o.harness === "other" ? undefined : opencodeToolNames({ namesComplete: o.complete }))
  const announce = o.announce ?? "same"
  if (announce !== "absent") a.observeUpdate({ sessionId: frame.announcement.sessionId, update: { ...frame.announcement.update, ...(announce === "other" ? { name: "other_tool" } : {}) } })
  const toolCall = { ...frame.request.toolCall, ...(o.requestName === null ? { name: undefined } : o.requestName !== undefined ? { name: o.requestName } : {}) }
  return resolvePermissionToolName({ sessionId: frame.request.sessionId, toolCall }, a)
}
const declared = (frame: Frame): string | undefined => opencodeToolNames({ namesComplete: false }).fromRequest(frame.request.toolCall)

describe("the tool of an OpenCode permission request (recorded frames of 2.6.7)", () => {
  it.each(TOOLS)("%s: the request's own name is always carried as declared, whatever is proved", tool => {
    expect(declared(FRAMES[tool]!)).toBe(tool)
  })

  // announcement x names known
  const table = (["same", "absent", "other"] as const).flatMap(announce => TOOLS.map(tool => ({ announce, tool })))
  it.each(table.map(c => [`${c.tool}, announcement ${c.announce}`, c] as const))("while the set of names is not known, nothing is proved: %s", (_label, c) => {
    expect(proved(FRAMES[c.tool]!, { complete: false, announce: c.announce })).toBeUndefined()
  })
  it.each(table.map(c => [`${c.tool}, announcement ${c.announce}`, c] as const))("once the set is known, a name is proved only when the announcement and the request agree: %s", (_label, c) => {
    expect(proved(FRAMES[c.tool]!, { complete: true, announce: c.announce })).toBe(c.announce === "same" ? c.tool : undefined)
  })
  it("a missing or empty request name is never proved nor declared", () => {
    for (const requestName of [null, ""]) {
      expect(proved(FRAMES.shell!, { complete: true, requestName })).toBeUndefined()
    }
    expect(declared({ ...FRAMES.shell!, request: { ...FRAMES.shell!.request, toolCall: { ...FRAMES.shell!.request.toolCall, name: "" } } })).toBeUndefined()
  })
  it("a request that differs from its announcement is not proved, but its own name is still declared", () => {
    expect(proved(FRAMES.shell!, { complete: true, requestName: "write" })).toBeUndefined()
    expect(declared({ ...FRAMES.shell!, request: { ...FRAMES.shell!.request, toolCall: { ...FRAMES.shell!.request.toolCall, name: "write" } } })).toBe("write")
  })

  it("control: any other harness is read exactly as before (the meta name; the name field is ignored)", () => {
    expect(proved(FRAMES.shell!, { complete: true, harness: "other" })).toBeUndefined()
    const a = createToolCallAnnouncements()
    a.observeUpdate({ sessionId: "s", update: { sessionUpdate: "tool_call", toolCallId: "c", name: "shell", _meta: { claudeCode: { toolName: "Bash" } } } })
    expect(resolvePermissionToolName({ sessionId: "s", toolCall: { toolCallId: "c", name: "write" } as never }, a)).toBe("Bash")
    expect(a.dialect).toBeUndefined()
  })
})
