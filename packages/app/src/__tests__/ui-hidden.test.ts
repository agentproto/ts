import { describe, it, expect, beforeEach, afterEach } from "vitest"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { defineApp, AppDefinitionError } from "../define-app.js"
import { loadAppHandle } from "../load-app.js"

describe("ui.hidden", () => {
  let dir: string
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "app-ui-hidden-"))
  })
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  const build = (ui: Record<string, unknown>) =>
    defineApp({ id: "@test/quiet-desk", agents: [], workflows: [], ui: { html: "<html></html>", ...ui } as never })

  it("accepts a boolean and keeps it on the handle", () => {
    expect(build({ hidden: true }).ui?.hidden).toBe(true)
    expect(build({ hidden: false }).ui?.hidden).toBe(false)
  })

  it("absent: no key on the handle", () => {
    expect("hidden" in (build({}).ui ?? {})).toBe(false)
  })

  it("refuses a non-boolean", () => {
    expect(() => build({ hidden: "yes" })).toThrow(AppDefinitionError)
    expect(() => build({ hidden: "yes" })).toThrow(/ui\.hidden/)
  })

  it("survives emit then load (APP.md round trip)", async () => {
    await build({ hidden: true }).emit(dir)
    expect((await loadAppHandle(dir)).ui?.hidden).toBe(true)
  })

  it("absent survives emit then load as absent", async () => {
    await build({}).emit(dir)
    expect("hidden" in ((await loadAppHandle(dir)).ui ?? {})).toBe(false)
  })
})
