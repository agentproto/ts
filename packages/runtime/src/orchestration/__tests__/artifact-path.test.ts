import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { judgeArtifactFile, lexicallyWithin, withinWorkspace } from "../artifact-path.js"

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

  describe("judgeArtifactFile", () => {
    it("says ok for a file inside, a name that starts with two dots included", async () => {
      const d = make(); const ws = join(d, "ws")
      mkdirSync(join(ws, "artifacts"))
      writeFileSync(join(ws, "artifacts", "a.md"), "a")
      writeFileSync(join(ws, "..notes.txt"), "n")
      expect(await judgeArtifactFile(ws, join(ws, "artifacts", "a.md"))).toBe("ok")
      expect(await judgeArtifactFile(ws, join(ws, "..notes.txt"))).toBe("ok")
    })

    it("refuses a path that climbs out", async () => {
      const d = make(); const ws = join(d, "ws")
      writeFileSync(join(d, "secret"), "s")
      expect(await judgeArtifactFile(ws, join(ws, "..", "secret"))).toBe("refused")
    })

    it("refuses a link to an existing outside file and a link to a missing one, the same way", async () => {
      const d = make(); const ws = join(d, "ws")
      writeFileSync(join(d, "secret"), "s")
      symlinkSync(join(d, "secret"), join(ws, "live"))
      symlinkSync(join(d, "nothing"), join(ws, "dangling"))
      expect(await judgeArtifactFile(ws, join(ws, "live"))).toBe("refused")
      expect(await judgeArtifactFile(ws, join(ws, "dangling"))).toBe("refused")
    })

    it("refuses a parent directory that is a link leaving the workspace, whether the file behind it is there or not", async () => {
      const d = make(); const ws = join(d, "ws")
      mkdirSync(join(d, "outside"))
      writeFileSync(join(d, "outside", "secret"), "s")
      symlinkSync(join(d, "outside"), join(ws, "artifacts"))
      expect(await judgeArtifactFile(ws, join(ws, "artifacts", "secret"))).toBe("refused")
      expect(await judgeArtifactFile(ws, join(ws, "artifacts", "gone.md"))).toBe("refused")
      expect(await judgeArtifactFile(ws, join(ws, "artifacts", "deep", "gone.md"))).toBe("refused")
    })

    it("says missing for a file plainly gone inside the workspace, with or without its folder", async () => {
      const d = make(); const ws = join(d, "ws")
      mkdirSync(join(ws, "artifacts"))
      expect(await judgeArtifactFile(ws, join(ws, "artifacts", "gone.md"))).toBe("missing")
      expect(await judgeArtifactFile(ws, join(ws, "nofolder", "gone.md"))).toBe("missing")
    })
  })
})
