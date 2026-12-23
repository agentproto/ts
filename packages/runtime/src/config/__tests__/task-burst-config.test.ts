import { describe, expect, it } from "vitest"

import { CONFIG_KEYS } from "../config-schema.js"
import { DEFAULT_TASK_BURST_CONFIG } from "../../orchestration/task-burst.js"

const FIELDS = ["enabled", "windowMs", "boardRate", "globalRate", "creatorRate"] as const

describe("defaults.tasks.burst config keys", () => {
  for (const field of FIELDS) {
    it(`registers defaults.tasks.burst.${field} as hot and writable, with the detector default`, () => {
      const entry = CONFIG_KEYS.find(k => k.path === `defaults.tasks.burst.${field}`)
      expect(entry).toBeDefined()
      expect(entry).toMatchObject({ apply: "hot", writable: true, default: DEFAULT_TASK_BURST_CONFIG[field] })
      expect(entry!.schema.safeParse(DEFAULT_TASK_BURST_CONFIG[field]).success).toBe(true)
    })
  }

  it("rejects non-positive rates", () => {
    const entry = CONFIG_KEYS.find(k => k.path === "defaults.tasks.burst.boardRate")!
    expect(entry.schema.safeParse(0).success).toBe(false)
  })
})
