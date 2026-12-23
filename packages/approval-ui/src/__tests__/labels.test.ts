import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, it } from "vitest"

import { DEFAULT_LABELS } from "../index.js"
import { CATEGORIES, CONTROLS, REASONS, STATES } from "./fixtures.js"

const SOURCE_TYPES = ["app", "imported", "harness", "workflow", "host", "operator"]
const DYNAMIC: Record<string, readonly string[]> = {
  "category.": CATEGORIES,
  "control.": CONTROLS,
  "reason.": REASONS,
  "state.": STATES,
  "source.": SOURCE_TYPES,
}

describe("every default label is used", () => {
  const dir = join(__dirname, "..")
  const code = readdirSync(dir)
    .filter(f => /\.(ts|tsx)$/.test(f) && f !== "labels.ts" && f !== "index.ts")
    .map(f => readFileSync(join(dir, f), "utf8"))
    .join("\n")

  it("each key is named in the code, or is a value of a group the daemon fills", () => {
    const unused: string[] = []
    for (const key of Object.keys(DEFAULT_LABELS)) {
      if (code.includes(`"${key}"`)) continue
      const group = Object.keys(DYNAMIC).find(g => key.startsWith(g))
      // `category.unverified` is read by name; the others are looked up by the daemon's value.
      if (group && DYNAMIC[group]!.includes(key.slice(group.length))) continue
      unused.push(key)
    }
    expect(unused).toEqual([])
  })

  it("every value the daemon can send has a label, and no label is for a value nobody sends", () => {
    for (const [group, values] of Object.entries(DYNAMIC)) {
      for (const v of values) expect(Object.hasOwn(DEFAULT_LABELS, `${group}${v}`), `${group}${v}`).toBe(true)
      const known = Object.keys(DEFAULT_LABELS).filter(k => k.startsWith(group) && k !== "category.unverified")
      expect(known.sort()).toEqual(values.map(v => `${group}${v}`).sort())
    }
  })
})
