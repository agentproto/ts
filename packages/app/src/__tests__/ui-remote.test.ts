import { describe, it, expect, beforeEach, afterEach } from "vitest"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { defineApp, AppDefinitionError } from "../define-app.js"
import { loadAppHandle } from "../load-app.js"

describe("ui.remote", () => {
  let dir: string
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "app-ui-remote-"))
  })
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  const build = (remote: unknown, tools: string[] = ["notes_pin", "notes_list"]) =>
    defineApp({ id: "@test/notes", agents: [], workflows: [], ui: { html: "<html></html>", tools, remote } as never })

  const good = { open: ["notes_pin"], close: ["notes_list"], page: "inbox/today" }

  it("accepts a declaration and keeps it on the handle", () => {
    expect(build(good).ui?.remote).toEqual(good)
  })

  it("absent: no key on the handle", () => {
    const app = defineApp({ id: "@test/notes", agents: [], workflows: [], ui: { html: "<html></html>" } })
    expect("remote" in (app.ui ?? {})).toBe(false)
  })

  it("accepts an empty block and each key alone", () => {
    expect(build({}).ui?.remote).toEqual({})
    expect(build({ close: ["anything"] }).ui?.remote).toEqual({ close: ["anything"] })
    expect(build({ page: "a.b_c~d-e" }).ui?.remote).toEqual({ page: "a.b_c~d-e" })
  })

  it.each([
    ["not an object", ["notes_pin"]],
    ["null", null],
    ["an unknown key", { open: [], write: true }],
    ["open that is not a list", { open: "notes_pin" }],
    ["a non-string open entry", { open: [1] }],
    ["an empty open entry", { open: [""] }],
    ["a padded open entry", { open: [" notes_pin"] }],
    ["a duplicated open entry", { open: ["notes_pin", "notes_pin"] }],
    ["an open entry outside ui.tools", { open: ["elsewhere"] }],
    ["the gateway verb in open", { open: ["app_tool_call"] }],
    ["the link minting verb in open", { open: ["app_link_mint"] }],
    ["close that is not a list", { close: 3 }],
    ["a duplicated close entry", { close: ["a", "a"] }],
    ["a padded close entry", { close: ["a "] }],
    ["an empty page", { page: "" }],
    ["a page that is not a string", { page: 4 }],
    ["an absolute page", { page: "/inbox" }],
    ["a page with an empty segment", { page: "a//b" }],
    ["a page with a trailing slash", { page: "a/" }],
    ["a page with a dot segment", { page: "a/./b" }],
    ["a page with a parent segment", { page: "../a" }],
    ["a page with a query", { page: "a?x=1" }],
    ["a page with 5 segments (a host rule)", { page: "a/b/c/d/e" }],
    ["a segment over 64 characters (a host rule)", { page: "x".repeat(65) }],
    ["a reserved segment (a host rule)", { page: "assets" }],
    ["a reserved prefix (a host rule)", { page: "manifest.json" }],
    ["a page with a fragment", { page: "a#top" }],
    ["a page with an escape", { page: "a%2e%2e" }],
  ])("refuses %s", (_label, value) => {
    expect(() => build(value, ["notes_pin"])).toThrow(AppDefinitionError)
    expect(() => build(value, ["notes_pin"])).toThrow(/ui\.remote/)
  })

  it("survives emit then load (APP.md round trip)", async () => {
    await build(good).emit(dir)
    expect((await loadAppHandle(dir)).ui?.remote).toEqual(good)
  })
})
