/**
 * The names an installed app exposes a tool under. An imported tool is listed by its `imported:<alias>/<tool>` id and found by that exact id only:
 * its last segment is also the short name of an app tool, which is another tool.
 */
import { describe, expect, it } from "vitest"

import { exposedNamesOf, importedExposedNames } from "../reachable-names.js"

const app = (tools: Array<{ id: string; mcpName?: string }>) => ({ exposes: { prefix: "pay", tools } })

describe("exposedNamesOf", () => {
  it("finds an imported tool by its exact id", () => {
    expect(exposedNamesOf(app([{ id: "imported:payments/list", mcpName: "list" }]), "imported:payments/list")).toEqual(["pay_list"])
  })
  it("an app tool with the same short name is not the imported tool, and the imported tool is not the app tool", () => {
    const both = app([{ id: "imported:payments/list", mcpName: "listed" }, { id: "list" }])
    // The app tool `list` is exposed as `pay_list` only; the imported entry (`pay_listed`) is never read as `list`.
    expect(exposedNamesOf(both, "list")).toEqual(["pay_list"])
    expect(exposedNamesOf(both, "imported:payments/list")).toEqual(["pay_listed"])
    expect(exposedNamesOf(app([{ id: "imported:payments/list", mcpName: "listed" }]), "list")).toEqual([])
  })
  it("another alias with the same tool name is not found", () => {
    expect(exposedNamesOf(app([{ id: "imported:payments/list", mcpName: "list" }]), "imported:other/list")).toEqual([])
  })
})

describe("importedExposedNames", () => {
  it("collects the names of every installed app, once", () => {
    const a = app([{ id: "imported:payments/list", mcpName: "list" }])
    const b = { exposes: { prefix: "bank", tools: [{ id: "imported:payments/list", mcpName: "list" }] } }
    expect(importedExposedNames([a, b, a], "payments", "list")).toEqual(["pay_list", "bank_list"])
    expect(importedExposedNames([a], "payments", "other")).toEqual([])
  })
})
