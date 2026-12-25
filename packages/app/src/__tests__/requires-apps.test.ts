import { describe, it, expect } from "vitest"
import { versionSatisfies, parseVersionRange } from "../version-range.js"
import { normalizeManifestFields, parseRequiredApps } from "../manifest-fields.js"
import { defineApp } from "../define-app.js"
import { loadAppHandle } from "../load-app.js"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

const declared = { agents: [], workflows: ["w"] }
const fail = (msg: string) => new Error(msg)

describe("versionSatisfies", () => {
  it("matches an exact version only", () => {
    expect(versionSatisfies("1.2.3", "1.2.3")).toBe(true)
    expect(versionSatisfies("1.2.4", "1.2.3")).toBe(false)
  })

  it("caret pins the major and requires >= the stated version", () => {
    expect(versionSatisfies("1.4.0", "^1.2")).toBe(true)
    expect(versionSatisfies("1.1.9", "^1.2")).toBe(false)
    expect(versionSatisfies("2.0.0", "^1.2")).toBe(false)
    expect(versionSatisfies("1.0.0", "^1")).toBe(true)
  })

  it("caret on 0.x follows npm: it pins the minor, or the patch for 0.0.x", () => {
    expect(versionSatisfies("0.2.9", "^0.2.3")).toBe(true)
    expect(versionSatisfies("0.3.0", "^0.2.3")).toBe(false)
    expect(versionSatisfies("0.0.3", "^0.0.3")).toBe(true)
    expect(versionSatisfies("0.0.4", "^0.0.3")).toBe(false)
  })

  it("tilde pins the minor when given, else only the major", () => {
    expect(versionSatisfies("1.2.9", "~1.2.3")).toBe(true)
    expect(versionSatisfies("1.3.0", "~1.2.3")).toBe(false)
    expect(versionSatisfies("1.9.0", "~1")).toBe(true)
    expect(versionSatisfies("2.0.0", "~1")).toBe(false)
  })

  it("ignores a prerelease suffix", () => {
    expect(versionSatisfies("1.2.3-rc1", "^1")).toBe(true)
  })

  it("rejects ranges outside the supported shapes", () => {
    expect(() => parseVersionRange(">=1.0.0")).toThrow(/invalid version range/)
    expect(() => parseVersionRange("*")).toThrow(/invalid version range/)
  })
})

describe("requires.apps entries", () => {
  it("normalizes bare ids and object entries side by side", () => {
    const out = normalizeManifestFields(
      { requires: { apps: ["@x/plain", { id: "@x/rich", version: "^1.2", workflows: ["w"] }] } },
      declared,
      fail,
    )
    expect(out.requires).toEqual(["@x/plain", "@x/rich"])
    expect(out.appRequirements).toEqual([
      { id: "@x/plain" },
      { id: "@x/rich", version: "^1.2", workflows: ["w"] },
    ])
  })

  it("keeps the legacy flat array working", () => {
    const out = normalizeManifestFields({ requires: ["@x/a", "@x/b"] }, declared, fail)
    expect(out.requires).toEqual(["@x/a", "@x/b"])
    expect(out.appRequirements).toEqual([{ id: "@x/a" }, { id: "@x/b" }])
  })

  it("rejects an unparseable version range with a field-prefixed message", () => {
    expect(() =>
      normalizeManifestFields({ requires: { apps: [{ id: "@x/a", version: ">=1" }] } }, declared, fail),
    ).toThrow(/requires\.apps\[0\]\.version/)
  })

  it("rejects unknown entry fields and non-string workflows", () => {
    expect(() =>
      normalizeManifestFields({ requires: { apps: [{ id: "@x/a", nope: 1 }] } }, declared, fail),
    ).toThrow(/not a supported requires\.apps entry field/)
    expect(() =>
      normalizeManifestFields({ requires: { apps: [{ id: "@x/a", workflows: [1] }] } }, declared, fail),
    ).toThrow(/workflows/)
  })

  it("keeps optional entries out of the flat dependency list and rejects a non-boolean flag", () => {
    const out = normalizeManifestFields(
      { requires: { apps: ["@x/hard", { id: "@x/soft", optional: true, tools: ["soft_read"] }, { id: "@x/off", optional: false }] } },
      declared,
      fail,
    )
    expect(out.requires).toEqual(["@x/hard", "@x/off"])
    expect(out.requirements.apps).toEqual(["@x/hard", "@x/soft", "@x/off"])
    expect(out.appRequirements).toEqual([
      { id: "@x/hard" },
      { id: "@x/soft", tools: ["soft_read"], optional: true },
      { id: "@x/off" },
    ])
    const allOptional = normalizeManifestFields({ requires: { apps: [{ id: "@x/soft", optional: true }] } }, declared, fail)
    expect(allOptional.requires).toBeUndefined()
    expect(() =>
      normalizeManifestFields({ requires: { apps: [{ id: "@x/soft", optional: "yes" }] } }, declared, fail),
    ).toThrow(/requires\.apps\[0\]\.optional' must be a boolean/)
  })

  it("round-trips optional: true through emit and loadAppHandle on an entry with no other detail", async () => {
    const dir = await mkdtemp(join(tmpdir(), "optional-req-"))
    try {
      await defineApp({
        id: "@acme/consumer",
        ui: { html: "<!doctype html><html><head></head><body>x</body></html>" },
        requires: { apps: ["@acme/hard", { id: "@acme/provider", optional: true }] },
      }).emit(dir)
      const handle = await loadAppHandle(dir)
      expect(handle.appRequirements).toEqual([{ id: "@acme/hard" }, { id: "@acme/provider", optional: true }])
      expect(handle.requires).toEqual(["@acme/hard"])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it("takes tools as the provider's MCP names and round-trips them", () => {
    const out = normalizeManifestFields(
      { requires: { apps: [{ id: "@acme/browser", version: "^0.3", tools: ["bureau_navigate", "bureau_list_instances"] }] } },
      declared,
      fail,
    )
    expect(out.appRequirements).toEqual([
      { id: "@acme/browser", version: "^0.3", tools: ["bureau_navigate", "bureau_list_instances"] },
    ])
  })

  it("refuses a tools entry that is not an MCP name, an exposes.tools id included, naming its index", () => {
    const tools = (list: unknown[]) => () =>
      normalizeManifestFields({ requires: { apps: [{ id: "@acme/browser", tools: list }] } }, declared, fail)
    expect(tools(["bureau_navigate", "imported:bureau/browser_navigate"])).toThrow(/requires\.apps\[0\]\.tools\[1\]/)
    expect(tools(["bureau.status"])).toThrow(/MCP name/)
    expect(tools(["Bureau_x"])).toThrow(/MCP name/)
    expect(tools(["bureau_"])).toThrow(/MCP name/)
    expect(tools([`bureau_${"a".repeat(60)}`])).toThrow(/64/)
    expect(tools(["bureau_a", "bureau_a"])).toThrow(/duplicate/)
    expect(tools("bureau_a" as never)).toThrow(/array/)
  })

  it("refuses two apps entries naming the same id, and an unknown requires key", () => {
    expect(() =>
      normalizeManifestFields({ requires: { apps: ["@x/a", { id: "@x/a", version: "^1" }] } }, declared, fail),
    ).toThrow(/requires\.apps\[1\]': duplicate app id/)
    expect(() => normalizeManifestFields({ requires: { apps: [], network: true } }, declared, fail)).toThrow(
      /'requires\.network' is not a supported requires field/,
    )
  })
})

describe("parseRequiredApps follows the loader", () => {
  const loader = (requires: unknown) => normalizeManifestFields({ requires }, declared, fail)
  const same = (requires: unknown) => {
    expect(() => parseRequiredApps(requires)).toThrow()
    expect(() => loader(requires)).toThrow()
    let a = ""
    let b = ""
    try { parseRequiredApps(requires) } catch (e) { a = (e as Error).message }
    try { loader(requires) } catch (e) { b = (e as Error).message }
    expect(a).toBe(b)
  }

  it("an absent value is no requirement, as in the loader", () => {
    expect(parseRequiredApps(undefined)).toEqual([])
    expect(() => loader(undefined)).not.toThrow()
  })

  it("null, a lone string and a number are refused with the loader's message", () => {
    same(null)
    same("@acme/shared")
    same(3)
  })

  it("an object in a direct list is refused (a direct list holds strings only)", () => {
    same([{ id: "@acme/shared" }])
    same(["@acme/shared", { id: "@acme/other" }])
  })

  it("a direct list of strings and the { apps } object are read", () => {
    expect(parseRequiredApps(["@acme/shared"]).map(e => e.id)).toEqual(["@acme/shared"])
    expect(parseRequiredApps({ apps: [{ id: "@acme/shared", version: "^1", optional: true }] })).toEqual([{ id: "@acme/shared", version: "^1", optional: true }])
    expect(parseRequiredApps({ browser: true }).length).toBe(0)
  })
})
