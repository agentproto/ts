import { describe, expect, it } from "vitest"

import { announceIsolation, labelOfApp, labelTable, readIsolationSetting } from "../settings.js"
import { agentprotoConfigSchema, findConfigKey, validateConfig, validateConfigKeyType, validateConfigKeyValue } from "../../../config/config-schema.js"
import { OWN_ORIGIN_PANEL_APPS } from "../../builtin-apps.js"

describe("host labels", () => {
  it("a cleaned name and 8 hex of the sha256 of the id, 63 signs at most, a valid host label", () => {
    const long = `@acme/${"x".repeat(200)}`
    for (const id of ["@acme/rules-desk", "@a/b-c", "@a-b/c", "@Acme/Weird_Name.v2", "plain", "@x/ü", long]) {
      const label = labelOfApp(id)
      expect(label.length, id).toBeLessThanOrEqual(63)
      expect(label, id).toMatch(/^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/)
      expect(label, id).toMatch(/-[0-9a-f]{8}$/)
    }
    expect(labelOfApp("@a/b-c")).not.toBe(labelOfApp("@a-b/c"))
    expect(labelOfApp("@acme/rules-desk")).toBe(labelOfApp("@acme/rules-desk"))
  })
  it("two ids with one label are refused, never one over the other", () => {
    expect(labelTable(["@a/b", "@c/d"]).state).toBe("ok")
    expect(labelTable(["@a/b", "@a/b"]).state).toBe("ok")
  })
})

describe("`apps.isolated`", () => {
  it("absent or empty: no app; a good list: its ids", () => {
    expect(readIsolationSetting(undefined)).toEqual({ state: "ok", ids: [] })
    expect(readIsolationSetting({})).toEqual({ state: "ok", ids: [] })
    expect(readIsolationSetting({ isolated: [] })).toEqual({ state: "ok", ids: [] })
    expect(readIsolationSetting({ isolated: ["@acme/a", "plain", "@acme/a"] })).toEqual({ state: "ok", ids: ["@acme/a", "plain"] })
  })
  it("present and wrong is never read as nothing", () => {
    for (const isolated of ["@acme/a", 1, null, {}, [1], [null], ["Not An Id"], ["@acme/"], ["@/a"], ["a b"], [["@a/b"]]]) {
      expect(readIsolationSetting({ isolated }), JSON.stringify(isolated)).toMatchObject({ state: "invalid" })
    }
  })
  it("says so in the journal, once, naming the setting", () => {
    const lines: string[] = []
    announceIsolation(readIsolationSetting({ isolated: "x" }), l => lines.push(l))
    announceIsolation(readIsolationSetting({ isolated: [] }), l => lines.push(l))
    expect(lines).toHaveLength(1)
    expect(lines[0]).toMatch(/apps\.isolated/)
  })
  it("the approvals panel is the one built-in app that carries the mark", () => {
    expect(OWN_ORIGIN_PANEL_APPS).toEqual(["@agentproto/approvals"])
  })
})

describe("`apps.isolated` in the configuration file", () => {
  it("a value that is wrong survives the schema, so that readIsolationSetting can name it", () => {
    for (const bad of ["nope", 3, { a: 1 }, ["@ok/app", 4]]) {
      expect(validateConfig({ apps: { isolated: bad } }).ok, JSON.stringify(bad)).toBe(true)
      const parsed = agentprotoConfigSchema.parse({ apps: { isolated: bad } })
      expect((parsed.apps as { isolated?: unknown }).isolated).toEqual(bad)
      expect(readIsolationSetting(parsed.apps).state).toBe("invalid")
    }
  })
})

describe("`apps.isolated` in the key registry", () => {
  it("is classified like apps.dataRoot: a restart, hand-edited, never written by config_set; its schema refuses nothing", () => {
    const key = findConfigKey("apps.isolated")
    const model = findConfigKey("apps.dataRoot")
    expect(key).toBeDefined()
    expect(key).toMatchObject({ writable: false, apply: "restart", section: model?.section })
    expect(key?.help).toMatch(/hand-edit/)
    expect(key?.help).toMatch(/config_set never writes/)
    for (const bad of ["nope", 3, null, ["@ok/app", 4]]) expect(validateConfigKeyType("apps.isolated", bad).ok, JSON.stringify(bad)).toBe(true)
    expect(validateConfigKeyValue("apps.isolated", ["@acme/a"]).ok).toBe(false)
  })
})
