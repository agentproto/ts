/**
 * Install-time `ui.tools` check: an entry that resolves to no tool is a warning on the install
 * result (with a "did you mean" when a prefixed imported tool matches), an entry that cannot be
 * checked yet reads "could not verify", and the install itself never fails on it.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { defineApp } from "@agentproto/app"
import { performInstall } from "../tools.js"
import { createAppRegistry } from "../registry.js"
import { uiToolWarnings, type ImportedToolLookup } from "../install/ui-tool-check.js"

/** Imports "assets" (connected, lists `asset_list`) and "later" (configured, not connected yet). */
const imported: ImportedToolLookup = {
  list: async alias => (alias === "assets" ? [{ name: "asset_list" }, { name: "asset_get" }] : undefined),
  aliases: async () => ["assets", "later"],
}

const base = {
  appToolIds: new Set(["own_tool"]),
  daemonToolIds: new Set(["known_tool"]),
  staticDaemonToolNames: [] as string[],
  imported,
}

describe("uiToolWarnings", () => {
  it("is silent when every entry resolves (own tool, daemon tool, connected import)", async () => {
    expect(await uiToolWarnings({ ...base, uiTools: ["own_tool", "known_tool", "imported:assets/asset_list"] })).toEqual([])
  })

  it("warns on an entry that resolves to no tool", async () => {
    const warnings = await uiToolWarnings({ ...base, uiTools: ["known_tool", "nothing_here"] })
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain('ui.tools entry "nothing_here" is unknown')
    expect(warnings[0]).not.toContain("Did you mean")
  })

  it("suggests the prefixed imported id for an unprefixed entry", async () => {
    const warnings = await uiToolWarnings({ ...base, uiTools: ["asset_list"] })
    expect(warnings).toEqual([expect.stringContaining('ui.tools entry "asset_list" is unknown')])
    expect(warnings[0]).toContain("Did you mean imported:assets/asset_list?")
  })

  it("suggests from the app's own declared imported ids even when the import is not connected", async () => {
    const warnings = await uiToolWarnings({
      ...base,
      uiTools: ["report_run"],
      declaredImportedIds: ["imported:later/report_run"],
    })
    expect(warnings[0]).toContain("Did you mean imported:later/report_run?")
  })

  it("says could not verify for an import that is not connected yet, never unknown", async () => {
    const warnings = await uiToolWarnings({ ...base, uiTools: ["imported:later/report_run"] })
    expect(warnings).toEqual([
      'ui.tools entry "imported:later/report_run": could not verify, import "later" is not connected or did not list its tools.',
    ])
  })

  it("says could not verify when the import listing hangs", async () => {
    const hanging: ImportedToolLookup = { list: () => new Promise(() => {}), aliases: async () => [] }
    const warnings = await uiToolWarnings({ ...base, imported: hanging, timeoutMs: 20, uiTools: ["imported:slow/x"] })
    expect(warnings[0]).toContain("could not verify")
  })

  it("flags a tool a connected import does not list, and a malformed imported id", async () => {
    const warnings = await uiToolWarnings({ ...base, uiTools: ["imported:assets/asset_delete", "imported:assets"] })
    expect(warnings).toEqual([
      expect.stringContaining('import "assets" lists no tool "asset_delete"'),
      expect.stringContaining('ui.tools entry "imported:assets" is unknown'),
    ])
  })

  it("says could not verify for an unprefixed name when there is no daemon to ask", async () => {
    const warnings = await uiToolWarnings({ ...base, daemonToolIds: undefined, uiTools: ["custom_tool", "asset_list"] })
    expect(warnings[0]).toContain('"custom_tool": could not verify')
    expect(warnings[1]).toContain('"asset_list": could not verify')
    expect(warnings[1]).toContain("Did you mean imported:assets/asset_list?")
  })
})

describe("performInstall: ui.tools check", () => {
  let dir: string
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "app-install-ui-tools-"))
  })
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  const emit = (tools: string[]): Promise<unknown> =>
    defineApp({ id: "@test/ui-tools-app", name: "UI tools app", ui: { html: "<html>x</html>", tools } }).emit(dir)

  it("installs and reports a warning, with a suggestion, for an unresolved entry", async () => {
    await emit(["known_tool", "asset_list", "imported:later/report_run"])
    const result = await performInstall(dir, createAppRegistry(), async () => ["known_tool"], undefined, { importedTools: imported })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.record.ui?.tools).toEqual(["known_tool", "asset_list", "imported:later/report_run"])
    expect(result.warnings).toEqual([
      expect.stringContaining('"asset_list" is unknown'),
      expect.stringContaining('"imported:later/report_run": could not verify'),
    ])
    expect(result.warnings?.[0]).toContain("Did you mean imported:assets/asset_list?")
  })

  it("adds no warning when every entry resolves", async () => {
    await emit(["known_tool", "imported:assets/asset_get"])
    const result = await performInstall(dir, createAppRegistry(), async () => ["known_tool"], undefined, { importedTools: imported })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.warnings).toBeUndefined()
  })
})
