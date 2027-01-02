/** The read-only allow-list: only what was declared read-only when seen, and nothing that could be read as a pattern. */
import { describe, expect, it } from "vitest"
import { matchesAnyToolPattern } from "../../../tools/tool-name-pattern.js"
import { readOnlyAllowTools } from "../read-only.js"

const allows = (list: string[], name: string): boolean => matchesAnyToolPattern(new Set(list), name)

describe("readOnlyAllowTools", () => {
  it("keeps the names declared read-only; none declared means an empty list, which blocks everything", () => {
    expect(readOnlyAllowTools([{ name: "search", readOnlyHint: true }, { name: "delete", readOnlyHint: false }, { name: "post" }])).toEqual(["search"])
    expect(readOnlyAllowTools([{ name: "delete" }])).toEqual([])
  })

  it("refuses a server with an action named like a pattern, `*` included", () => {
    expect(() => readOnlyAllowTools([{ name: "*", readOnlyHint: true }])).toThrow(/pattern character/)
    expect(() => readOnlyAllowTools([{ name: "search" }, { name: "list_*" }])).toThrow(/nothing was saved/)
    for (const name of ["a?b", "[a-z]", "a{b}", "x(y)"]) expect(() => readOnlyAllowTools([{ name, readOnlyHint: true }])).toThrow()
  })

  it("does not let an action that appeared after the add through, nor a destructive one", () => {
    const list = readOnlyAllowTools([{ name: "search", readOnlyHint: true }, { name: "write_file", readOnlyHint: false }])
    expect(allows(list, "search")).toBe(true)
    expect(allows(list, "write_file")).toBe(false)
    expect(allows(list, "search_and_delete")).toBe(false)
    expect(allows(list, "brand_new_action")).toBe(false)
    expect(allows([], "search")).toBe(false)
  })

  it("blocks a name listed twice when one listing is not read-only", () => {
    expect(readOnlyAllowTools([{ name: "x", readOnlyHint: true }, { name: "x", readOnlyHint: false }, { name: "y", readOnlyHint: true }])).toEqual(["y"])
    expect(readOnlyAllowTools([{ name: "x", readOnlyHint: true }, { name: "x" }])).toEqual([])
  })
})
