import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { lexicallyWithin, withinWorkspace } from "../artifact-path.js"

describe("artifact path containment", () => {
  const dirs: string[] = []
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
  })
  const make = () => {
    const d = mkdtempSync(join(tmpdir(), "artifact-path-"))
    dirs.push(d)
    mkdirSync(join(d, "ws"))
    return d
  }

  it("serves a name that merely starts with two dots", async () => {
    const d = make()
    writeFileSync(join(d, "ws", "..notes.txt"), "x")
    expect(await withinWorkspace(join(d, "ws"), join(d, "ws", "..notes.txt"))).toBe(true)
    expect(lexicallyWithin(join(d, "ws"), join(d, "ws", "..notes.txt"))).toBe(true)
  })

  it("refuses a path that climbs out and a link that leaves", async () => {
    const d = make()
    writeFileSync(join(d, "secret"), "s")
    symlinkSync(join(d, "secret"), join(d, "ws", "link"))
    expect(lexicallyWithin(join(d, "ws"), join(d, "ws", "..", "secret"))).toBe(false)
    expect(await withinWorkspace(join(d, "ws"), join(d, "ws", "link"))).toBe(false)
  })
})
