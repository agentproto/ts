import { describe, expect, it } from "vitest"

import { CONFIG_KEYS, agentprotoConfigSchema, findConfigKey, validateConfigKeyValue } from "../config-schema.js"

describe("usage.journal.fsync config key", () => {
  it("is registered as restart-applied, writable, default false, and accepts only booleans", () => {
    const entry = findConfigKey("usage.journal.fsync")
    expect(entry).toMatchObject({ apply: "restart", writable: true, default: false })
    expect(CONFIG_KEYS.filter(k => k.path === "usage.journal.fsync")).toHaveLength(1)
    expect(validateConfigKeyValue("usage.journal.fsync", true)).toEqual({ ok: true })
    expect(validateConfigKeyValue("usage.journal.fsync", false)).toEqual({ ok: true })
    expect(validateConfigKeyValue("usage.journal.fsync", "true").ok).toBe(false)
  })

  it("validates the usage block in the whole-config schema", () => {
    expect(agentprotoConfigSchema.safeParse({ usage: { journal: { fsync: true } } }).success).toBe(true)
    expect(agentprotoConfigSchema.safeParse({ usage: { journal: { fsync: "yes" } } }).success).toBe(false)
  })
})
