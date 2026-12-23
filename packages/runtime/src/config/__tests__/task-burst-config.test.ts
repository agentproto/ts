import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { CONFIG_KEYS } from "../config-schema.js"
import { configGet, configSet, type ConfigToolsDeps } from "../config-tools.js"
import { loadConfig, saveConfig } from "../config.js"
import { createRuntimeEvents } from "../../events.js"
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

describe("config_get / config_set on defaults.tasks.burst", () => {
  let dir: string
  let configPath: string
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "task-burst-config-"))
    configPath = join(dir, "config.json")
  })
  afterEach(() => rm(dir, { recursive: true, force: true }))
  const deps = (): ConfigToolsDeps => ({
    loadCfg: () => loadConfig(configPath),
    saveCfg: next => saveConfig(next, configPath),
    configPath: () => configPath,
    bootConfig: {},
    events: createRuntimeEvents(),
  })

  it("config_get resolves all five paths with their defaults", async () => {
    const got = await configGet({ keys: FIELDS.map(f => `defaults.tasks.burst.${f}`) }, deps())
    expect(got.keys.map(k => [k.path, k.effective, k.source])).toEqual(
      FIELDS.map(f => [`defaults.tasks.burst.${f}`, DEFAULT_TASK_BURST_CONFIG[f], "default"]),
    )
  })

  it("config_set writes and unsets a threshold, and rejects a bad value", async () => {
    expect(await configSet({ key: "defaults.tasks.burst.boardRate", value: 40 }, deps())).toMatchObject({ ok: true, applied: "hot" })
    expect((await loadConfig(configPath)).defaults?.tasks?.burst).toEqual({ boardRate: 40 })
    const got = await configGet({ keys: ["defaults.tasks.burst.boardRate"] }, deps())
    expect(got.keys[0]).toMatchObject({ effective: 40, source: "config" })
    expect(await configSet({ key: "defaults.tasks.burst.boardRate", value: -1 }, deps())).toMatchObject({ ok: false, error: "invalid_value" })
    expect((await configSet({ key: "defaults.tasks.burst.boardRate", unset: true }, deps())).ok).toBe(true)
  })
})
