/**
 * Dashboard pane rendering lives in `commands/sessions/detail-render.ts`;
 * `commands/sessions.ts` re-exports `renderDetail`. Direct tests of the moved
 * pure helpers (outputs read off the code), plus the re-export identity.
 */
import { describe, it, expect } from "vitest"
import * as render from "../commands/sessions/detail-render.js"
import * as sessions from "../commands/sessions.js"

describe("commands/sessions/detail-render.ts", () => {
  it("renderDetail is re-exported unchanged from commands/sessions.ts", () => {
    expect(sessions.renderDetail).toBe(render.renderDetail)
  })

  it("stripAnsi removes SGR escapes only", () => {
    expect(render.stripAnsi("\x1b[1mbold\x1b[0m plain")).toBe("bold plain")
  })

  it("padEndVisible pads by visible width", () => {
    expect(render.padEndVisible("\x1b[2mab\x1b[0m", 4)).toBe("\x1b[2mab\x1b[0m  ")
    expect(render.padEndVisible("abcd", 2)).toBe("abcd")
  })

  it("truncateAnsi cuts with an ellipsis only when too wide", () => {
    expect(render.truncateAnsi("abc", 5)).toBe("abc")
    expect(render.truncateAnsi("abcdef", 4)).toBe("abc…")
  })

  it("fitRow justifies, drops the right side, then truncates", () => {
    expect(render.fitRow("ab", "cd", 6)).toBe("ab  cd")
    expect(render.fitRow("abcd", "xyz", 6)).toBe("abcd  ")
    expect(render.fitRow("abcdefgh", "x", 4)).toBe("abc…")
  })

  it("shortKey compacts *ResumeId keys", () => {
    expect(render.shortKey("claudeResumeId")).toBe("claude id")
    expect(render.shortKey("other")).toBe("other")
  })

  it("summariseEvent one-lines known events", () => {
    expect(render.summariseEvent({ type: "session-spawn", id: "s1" })).toBe("spawn s1")
    expect(render.summariseEvent({ type: "session-exit", id: "s1", exitCode: 0 })).toBe("exit s1 (0)")
    expect(render.summariseEvent({ type: "boot", workspace: "/a/b/proj" })).toBe("boot · proj")
    expect(render.summariseEvent({ type: "custom" })).toBe("custom")
    expect(render.summariseEvent({})).toBe("?")
  })

  it("renderDetail shows the empty state padded to height", () => {
    const c = { bold: "", reset: "", dim: "" } as Record<string, string>
    const out = render.renderDetail(undefined, 40, 5, c, undefined)
    expect(out).toEqual(["DETAIL", "", "  no session selected", "", ""])
  })
})
