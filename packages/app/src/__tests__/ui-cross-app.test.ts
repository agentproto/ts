import { describe, it, expect, beforeEach, afterEach } from "vitest"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { defineApp, AppDefinitionError } from "../define-app.js"
import { loadAppHandle } from "../load-app.js"

describe("ui.crossApp", () => {
  let dir: string
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "app-ui-cross-app-"))
  })
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  const build = (crossApp: unknown) =>
    defineApp({ id: "@test/front-desk", agents: [], workflows: [], ui: { html: "<html></html>", crossApp } as never })

  const good = [{ app: "@test/back-ledger", tools: ["ledger_read", "ledger_post"] }]

  it("accepts a declaration and keeps it on the handle", () => {
    expect(build(good).ui?.crossApp).toEqual(good)
  })

  it("absent: no key on the handle", () => {
    const app = defineApp({ id: "@test/front-desk", agents: [], workflows: [], ui: { html: "<html></html>" } })
    expect("crossApp" in (app.ui ?? {})).toBe(false)
  })

  it.each([
    ["not a list", { app: "@test/x", tools: ["t"] }],
    ["an entry that is not an object", ["@test/x"]],
    ["an empty app id", [{ app: "", tools: ["t"] }]],
    ["no tools", [{ app: "@test/x", tools: [] }]],
    ["a non-string tool", [{ app: "@test/x", tools: [1] }]],
    ["a duplicated tool", [{ app: "@test/x", tools: ["t", "t"] }]],
    ["a duplicated app", [{ app: "@test/x", tools: ["t"] }, { app: "@test/x", tools: ["u"] }]],
    ["an unknown key", [{ app: "@test/x", tools: ["t"], write: true }]],
    ["the gateway verb", [{ app: "@test/x", tools: ["app_tool_call"] }]],
    ["the link minting verb", [{ app: "@test/x", tools: ["app_link_mint"] }]],
  ])("refuses %s", (_label, value) => {
    expect(() => build(value)).toThrow(AppDefinitionError)
    expect(() => build(value)).toThrow(/ui\.crossApp/)
  })

  it("survives emit then load (APP.md round trip)", async () => {
    await build(good).emit(dir)
    expect((await loadAppHandle(dir)).ui?.crossApp).toEqual(good)
  })
})
