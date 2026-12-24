import { describe, expect, it } from "vitest"
import { withNativeSettings } from "../protocol/native-settings.js"

const lines = { permissions: { ask: ["Write"], deny: ["Bash(rm *)"] } }

describe("withNativeSettings", () => {
  it("no line: the meta comes back as it is, the same object, or nothing", () => {
    const meta = { systemPrompt: { append: "x" } }
    expect(withNativeSettings(meta, undefined)).toEqual({ meta, applied: true })
    expect(withNativeSettings(meta, undefined).meta).toBe(meta)
    expect(withNativeSettings(meta, { permissions: {} }).meta).toBe(meta)
    expect(withNativeSettings(meta, { permissions: { ask: [] } }).meta).toBe(meta)
    expect(withNativeSettings(undefined, undefined).meta).toBeUndefined()
    expect(JSON.stringify(withNativeSettings(meta, undefined).meta)).toBe(JSON.stringify(meta))
  })
  it("adds the lines and keeps the other keys of the meta", () => {
    const r = withNativeSettings({ systemPrompt: { append: "x" } }, lines)
    expect(r.applied).toBe(true)
    expect(r.meta).toEqual({ systemPrompt: { append: "x" }, claudeCode: { options: { settings: { permissions: { ask: ["Write"], deny: ["Bash(rm *)"] } } } } })
  })
  it("a settings object: the operator's keys and lines stay, ours are added once", () => {
    const meta = { claudeCode: { options: { tools: ["Read"], settings: { model: "m", permissions: { ask: ["Read", "Write"], defaultMode: "plan", allow: ["Bash(ls)"] } } } } }
    const r = withNativeSettings(meta, lines)
    expect(r.meta).toEqual({ claudeCode: { options: { tools: ["Read"], settings: { model: "m", permissions: { ask: ["Read", "Write"], defaultMode: "plan", allow: ["Bash(ls)"], deny: ["Bash(rm *)"] } } } } })
    expect(meta.claudeCode.options.settings.permissions.ask).toEqual(["Read", "Write"])
  })
  it("a settings that is a path, or options of another shape: nothing is written, nothing is lost", () => {
    for (const meta of [{ claudeCode: { options: { settings: "policy.json" } } }, { claudeCode: { options: "x" } }, { claudeCode: 3 }, { claudeCode: { options: { settings: { permissions: { ask: "Write" } } } } }]) {
      const r = withNativeSettings(meta, lines)
      expect(r).toEqual({ meta, applied: false })
      expect(r.meta).toBe(meta)
    }
  })
})
