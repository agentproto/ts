import { describe, expect, it } from "vitest"

import { parseOpenSubpath } from "../ui-page-path.js"

describe("parseOpenSubpath (the page of an owner opening)", () => {
  it("takes no sub-path, and plain segments as `ui.remote.page` writes them", () => {
    expect(parseOpenSubpath(undefined)).toEqual([])
    expect(parseOpenSubpath("")).toEqual([])
    expect(parseOpenSubpath("reports/today")).toEqual(["reports", "today"])
    expect(parseOpenSubpath("a/b/c/d")).toEqual(["a", "b", "c", "d"])
  })

  it("refuses `..`, dots, escapes, a query, a fragment, an empty segment, reserved names and too many segments", () => {
    for (const bad of ["..", "a/../b", ".", "a/./b", "a%2fb", "%2e%2e", "a?x=1", "a#b", "a//b", "/a", "assets", "ui", "tool-call", "external-blob", "manifest.json", "icons", "a/b/c/d/e", "é", "a b"]) {
      expect(parseOpenSubpath(bad), bad).toBeUndefined()
    }
  })
})
