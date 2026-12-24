/**
 * The `tools.inheritDeny` setting: a file that cannot be read never silently flips it. Made-up config files in a temp directory.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { configuredInheritDenyMode, resetInheritDenyMode } from "../inherit-deny.js"

describe("configuredInheritDenyMode", () => {
  let dir: string
  let file: string
  let warn: ReturnType<typeof vi.spyOn>
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "inherit-deny-mode-"))
    file = join(dir, "config.json")
    resetInheritDenyMode()
    warn = vi.spyOn(console, "warn").mockImplementation(() => {})
  })
  afterEach(() => {
    warn.mockRestore()
    rmSync(dir, { recursive: true, force: true })
  })

  it("is report with no file or no setting, and on only when written", async () => {
    expect(await configuredInheritDenyMode(file)).toBe("report")
    writeFileSync(file, JSON.stringify({ tools: { inheritDeny: "on" } }))
    expect(await configuredInheritDenyMode(file)).toBe("on")
    writeFileSync(file, JSON.stringify({ tools: {} }))
    expect(await configuredInheritDenyMode(file)).toBe("report")
    expect(warn).not.toHaveBeenCalled()
  })

  it("an unreadable file keeps the last value read, and says so once", async () => {
    writeFileSync(file, JSON.stringify({ tools: { inheritDeny: "on" } }))
    expect(await configuredInheritDenyMode(file)).toBe("on")
    writeFileSync(file, "{ not json")
    expect(await configuredInheritDenyMode(file)).toBe("on")
    expect(await configuredInheritDenyMode(file)).toBe("on")
    expect(warn).toHaveBeenCalledTimes(1)
    // readable again: the value follows the file, and a later damage is reported again
    writeFileSync(file, JSON.stringify({ tools: { inheritDeny: "report" } }))
    expect(await configuredInheritDenyMode(file)).toBe("report")
    writeFileSync(file, "[")
    expect(await configuredInheritDenyMode(file)).toBe("report")
    expect(warn).toHaveBeenCalledTimes(2)
  })

  it("is report, with one line, when the file was never readable", async () => {
    writeFileSync(file, "{ not json")
    expect(await configuredInheritDenyMode(file)).toBe("report")
    expect(warn).toHaveBeenCalledTimes(1)
    expect(String(warn.mock.calls[0]?.[0])).toContain("inheritDeny")
  })
})
