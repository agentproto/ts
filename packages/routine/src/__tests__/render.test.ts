import { describe, it, expect } from "vitest"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { defineRoutine } from "../define-routine.js"
import { routineVerbs } from "../spec.js"
import { renderRoutineMd } from "../render.js"
import { parseRoutineManifest } from "../manifest/index.js"

const def = {
  schema: "routine/v1" as const,
  id: "synthetic-routine",
  description: "A synthetic routine.",
  schedule: { kind: "cron" as const, cron: "0 4 * * *" },
  target: { tool: "worktree_gc", inputs: { apply: true } },
}

describe("renderRoutineMd", () => {
  it("round-trips through the strict parser", () => {
    const text = renderRoutineMd({ routine: defineRoutine(def), body: "Do the thing." })
    const parsed = parseRoutineManifest(text)
    expect(parsed.frontmatter.id).toBe("synthetic-routine")
    expect(parsed.body.trim()).toBe("Do the thing.")
  })

  it("routineVerbs.create renders the same bytes as renderRoutineMd", async () => {
    const r = await routineVerbs.create(def, { dir: "/unused", body: "Do the thing.", dryRun: true })
    expect(r.rendered).toBe(renderRoutineMd({ routine: defineRoutine(def), body: "Do the thing." }))
  })

  it("an update with no change leaves the file bytes unchanged", async () => {
    const dir = await mkdtemp(join(tmpdir(), "routine-render-"))
    try {
      const created = await routineVerbs.create(def, { dir, body: "Do the thing." })
      await routineVerbs.update(created.path, (p) => p)
      const first = await readFile(created.path, "utf8")
      await routineVerbs.update(created.path, (p) => p)
      const second = await readFile(created.path, "utf8")
      expect(second).toBe(first)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
