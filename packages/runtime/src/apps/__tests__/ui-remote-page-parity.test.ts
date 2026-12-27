/** `ui.remote.page` is validated by `@agentproto/app` with the grammar of the daemon's sub-path parser: no value passes the first and is ignored by the second. */
import { defineApp } from "@agentproto/app"
import { describe, expect, it } from "vitest"

import { parseOpenSubpath } from "../ui-page-path.js"

const accepted = (page: string): boolean => {
  try {
    defineApp({ id: "@test/parity", agents: [], workflows: [], ui: { html: "<html></html>", tools: [], remote: { page } } as never })
    return true
  } catch {
    return false
  }
}

describe("ui.remote.page: the validator and the runtime parser agree", () => {
  it.each([
    "inbox", "inbox/today", "a.b_c-d", "a/b/c/d", "a/b/c/d/e", "assets", "tool-call", "external-blob", "ui", "a/ui", "manifest.json", "iconset", "Icon-1",
    "a~b", "~", "x".repeat(64), "x".repeat(65), ".", "..", "a/./b", "a//b", "a/", "/a", "a?x=1", "a#x", "a%2fb", "a b", "..hidden", "...",
  ])("%j", page => {
    expect(accepted(page)).toBe(parseOpenSubpath(page) !== undefined && page !== "")
  })
})
