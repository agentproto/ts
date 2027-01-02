import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import {
  BUNDLES_PATH,
  BundleValidationError,
  bundlesProviding,
  createBundle,
  danglingImports,
  deleteBundle,
  getBundle,
  listBundles,
  loadBundles,
  providedAccess,
  updateBundle,
} from "../bundles.js"
import { addImport, saveImportedMcps, type ImportedMcpsConfig } from "../mcp/imports.js"
import type { DiscoveredMcp } from "../mcp/discovery.js"

let previousHome: string | undefined
let home: string

beforeEach(async () => {
  previousHome = process.env.HOME
  home = await mkdtemp(join(tmpdir(), "agp-bundles-"))
  process.env.HOME = home
})

afterEach(async () => {
  if (previousHome === undefined) delete process.env.HOME
  else process.env.HOME = previousHome
  await rm(home, { recursive: true, force: true })
})

function fakeSnapshot(id: string): DiscoveredMcp {
  return {
    id,
    source: "claude-code",
    scope: "project",
    name: id,
    type: "stdio",
    command: "some-command",
  } as DiscoveredMcp
}

async function importFixture(id: string, alias?: string): Promise<void> {
  const config: ImportedMcpsConfig = { version: 1, imports: [] }
  const next = addImport(config, { snapshot: fakeSnapshot(id), ...(alias ? { alias } : {}) })
  await saveImportedMcps(next)
}

describe("bundle store", () => {
  it("starts empty and writes a private, versioned file", async () => {
    await expect(listBundles()).resolves.toEqual([])

    await importFixture("chrome-devtools")
    const bundle = await createBundle({
      id: "research",
      label: "Research",
      mcpImports: ["chrome-devtools"],
      skills: ["dataviz"],
    })
    expect(bundle).toMatchObject({ id: "research", label: "Research" })

    await expect(getBundle("research")).resolves.toMatchObject({ id: "research" })
    const raw = await readFile(BUNDLES_PATH(), "utf8")
    expect(JSON.parse(raw)).toMatchObject({ version: 1 })
    expect((await stat(BUNDLES_PATH())).mode & 0o777).toBe(0o600)
  })

  it("rejects an unsafe id", async () => {
    await expect(
      createBundle({ id: "Not Safe", label: "Bad", mcpImports: [], skills: [] }),
    ).rejects.toThrow()
  })

  it("bundle_create rejects an unknown mcpImports id, listing valid ones", async () => {
    await importFixture("chrome-devtools")
    await expect(
      createBundle({ id: "research", label: "Research", mcpImports: ["ghost-mcp"], skills: [] }),
    ).rejects.toThrow(BundleValidationError)
    await expect(
      createBundle({ id: "research", label: "Research", mcpImports: ["ghost-mcp"], skills: [] }),
    ).rejects.toThrow(/chrome-devtools/)
  })

  it("bundle_create rejects a duplicate id — use update instead", async () => {
    await createBundle({ id: "research", label: "Research", mcpImports: [], skills: [] })
    await expect(
      createBundle({ id: "research", label: "Again", mcpImports: [], skills: [] }),
    ).rejects.toThrow(/already exists/)
  })

  it("bundle_update merges onto the existing bundle and re-validates mcpImports", async () => {
    await importFixture("chrome-devtools")
    await createBundle({ id: "research", label: "Research", mcpImports: [], skills: [] })

    const updated = await updateBundle("research", { mcpImports: ["chrome-devtools"], includeDaemon: true })
    expect(updated).toMatchObject({
      id: "research",
      label: "Research", // unset fields survive the merge
      mcpImports: ["chrome-devtools"],
      includeDaemon: true,
    })

    await expect(
      updateBundle("research", { mcpImports: ["ghost-mcp"] }),
    ).rejects.toThrow(BundleValidationError)
  })

  it("toolFilters: round-trips, and every key must be in mcpImports", async () => {
    await importFixture("chrome-devtools")
    const created = await createBundle({
      id: "scoped",
      label: "Scoped",
      mcpImports: ["chrome-devtools"],
      toolFilters: { "chrome-devtools": { allow: ["list_*"], deny: ["list_secrets"] } },
      skills: [],
    })
    expect((await getBundle("scoped"))?.toolFilters).toEqual(created.toolFilters)

    await expect(
      createBundle({
        id: "stray",
        label: "Stray",
        mcpImports: ["chrome-devtools"],
        toolFilters: { other: { deny: ["x"] } },
        skills: [],
      }),
    ).rejects.toThrow(/not in mcpImports: other/)

    // update re-validates the merged shape: shrinking mcpImports strands the filter
    await expect(updateBundle("scoped", { mcpImports: [] })).rejects.toThrow(BundleValidationError)
    // ...and clearing the filters is a wholesale replace
    const cleared = await updateBundle("scoped", { toolFilters: {} })
    expect(cleared.toolFilters).toEqual({})
  })

  it('toolFilters: any key is accepted under mcpImports "*"; empty allow or comma names are rejected', async () => {
    await createBundle({
      id: "all",
      label: "All",
      mcpImports: "*",
      toolFilters: { anything: { deny: ["x"] } },
      skills: [],
    })
    await expect(
      createBundle({ id: "e", label: "E", mcpImports: "*", toolFilters: { a: { allow: [] } }, skills: [] }),
    ).rejects.toThrow()
    await expect(
      createBundle({ id: "c", label: "C", mcpImports: "*", toolFilters: { a: { deny: ["a,b"] } }, skills: [] }),
    ).rejects.toThrow()
  })

  it("bundle_update rejects an id that doesn't exist", async () => {
    await expect(
      updateBundle("nope", { label: "x" }),
    ).rejects.toThrow(/not found/)
  })

  it("deletes only an existing bundle", async () => {
    await createBundle({ id: "research", label: "Research", mcpImports: [], skills: [] })
    await expect(deleteBundle("research")).resolves.toBe(true)
    await expect(deleteBundle("research")).resolves.toBe(false)
  })

  it("danglingImports flags an mcpImports id no longer in the live imported-MCP set", async () => {
    await importFixture("chrome-devtools")
    const bundle = await createBundle({
      id: "research",
      label: "Research",
      mcpImports: ["chrome-devtools"],
      skills: [],
    })
    expect(danglingImports(bundle, new Set(["chrome-devtools"]))).toEqual([])
    expect(danglingImports(bundle, new Set())).toEqual(["chrome-devtools"])
  })

  it("a malformed file on disk is treated as empty, never crashing the daemon", async () => {
    await rm(BUNDLES_PATH(), { force: true })
    const { mkdir, writeFile } = await import("node:fs/promises")
    const { dirname } = await import("node:path")
    await mkdir(dirname(BUNDLES_PATH()), { recursive: true })
    await writeFile(BUNDLES_PATH(), "{ not json", "utf8")
    await expect(listBundles()).resolves.toEqual([])
    await expect(loadBundles()).resolves.toEqual({ version: 1, bundles: [] })
  })
})

describe('bundle mcpImports "*" wildcard', () => {
  it("is accepted without validation, is never dangling, and round-trips", async () => {
    // No imports exist at all — "*" must still save.
    const b = await createBundle({ id: "everything", label: "All", mcpImports: "*", skills: [] })
    expect(b.mcpImports).toBe("*")
    expect((await getBundle("everything"))?.mcpImports).toBe("*")
    expect(danglingImports(b, new Set())).toEqual([])
    const updated = await updateBundle("everything", { label: "All 2" })
    expect(updated.mcpImports).toBe("*")
  })

  it("a list can be widened to \"*\" via update, and other strings are rejected", async () => {
    await importFixture("x")
    await createBundle({ id: "b1", label: "B", mcpImports: ["x"], skills: [] })
    await expect(updateBundle("b1", { mcpImports: "*" })).resolves.toMatchObject({ mcpImports: "*" })
    await expect(updateBundle("b1", { mcpImports: "all" as never })).rejects.toThrow()
  })
})

describe("bundle provides (capability + access level)", () => {
  it("round-trips through create and update", async () => {
    const created = await createBundle({
      id: "mail-read",
      label: "Mail (read-only)",
      mcpImports: [],
      skills: ["mail"],
      provides: [{ capability: "mail", access: "read" }],
    })
    expect(created.provides).toEqual([{ capability: "mail", access: "read" }])
    expect((await getBundle("mail-read"))?.provides).toEqual([{ capability: "mail", access: "read" }])

    const updated = await updateBundle("mail-read", { provides: [{ capability: "mail", access: "write" }] })
    expect(updated.provides).toEqual([{ capability: "mail", access: "write" }])
    // ...and clearing it is a wholesale replace, like every other array
    expect((await updateBundle("mail-read", { provides: [] })).provides).toEqual([])
  })

  it("rejects the same capability twice, a bad id and an unknown access level", async () => {
    await expect(
      createBundle({
        id: "twice",
        label: "Twice",
        mcpImports: [],
        skills: [],
        provides: [
          { capability: "mail", access: "read" },
          { capability: "mail", access: "write" },
        ],
      }),
    ).rejects.toThrow(/capability "mail" twice/)

    await expect(
      createBundle({
        id: "spaced",
        label: "Spaced",
        mcpImports: [],
        skills: [],
        provides: [{ capability: "mail box", access: "read" }],
      }),
    ).rejects.toThrow(/lowercase kebab-case/)

    await expect(
      createBundle({
        id: "wrong-level",
        label: "Wrong level",
        mcpImports: [],
        skills: [],
        provides: [{ capability: "mail", access: "send" as never }],
      }),
    ).rejects.toThrow()
  })

  it("a bundles.json written before the field existed still loads", async () => {
    await mkdir(dirname(BUNDLES_PATH()), { recursive: true })
    await writeFile(
      BUNDLES_PATH(),
      JSON.stringify({
        version: 1,
        bundles: [{ id: "legacy", label: "Legacy", mcpImports: [], skills: ["dataviz"] }],
      }),
      "utf8",
    )
    const file = await loadBundles()
    expect(file.bundles).toEqual([{ id: "legacy", label: "Legacy", mcpImports: [], skills: ["dataviz"] }])
    expect(file.bundles[0]?.provides).toBeUndefined()
    // A settled legacy bundle keeps saving without the field.
    const updated = await updateBundle("legacy", { label: "Legacy 2" })
    expect(updated.provides).toBeUndefined()
  })

  it("filters by capability across two bundles at two access levels", () => {
    const read = {
      id: "mail-read",
      label: "Read",
      mcpImports: [],
      skills: [],
      provides: [{ capability: "mail", access: "read" as const }],
    }
    const draft = {
      id: "mail-draft",
      label: "Draft",
      mcpImports: [],
      skills: [],
      provides: [{ capability: "mail", access: "write" as const }],
    }
    const calendar = {
      id: "cal",
      label: "Cal",
      mcpImports: [],
      skills: [],
      provides: [{ capability: "google-calendar", access: "read" as const }],
    }
    const unlabelled = { id: "legacy", label: "Legacy", mcpImports: [], skills: [] }

    expect(bundlesProviding([read, draft, calendar, unlabelled], "mail").map(b => b.id)).toEqual(["mail-read", "mail-draft"])
    expect(bundlesProviding([read, draft, calendar], "google-calendar").map(b => b.id)).toEqual(["cal"])
    expect(bundlesProviding([read, draft, calendar], "files")).toEqual([])
    // typed by a caller: trimmed and case-insensitive, and a blank request matches nothing
    expect(bundlesProviding([read], " MAIL ").map(b => b.id)).toEqual(["mail-read"])
    expect(bundlesProviding([read, unlabelled], "")).toEqual([])
    expect(providedAccess(read, "mail")).toBe("read")
    expect(providedAccess(unlabelled, "mail")).toBeUndefined()
  })
})

describe("bundle store with content it cannot read", () => {
  const good = { id: "good", label: "Good", mcpImports: [], skills: [], addedLater: 1 }
  const broken = { id: "broken", label: 7, mcpImports: [], skills: ["do-not-print-me"] }
  const next = { id: "next", label: "Next", mcpImports: [], skills: [] }
  let warn: ReturnType<typeof vi.spyOn>

  beforeEach(async () => {
    await mkdir(dirname(BUNDLES_PATH()), { recursive: true })
    warn = vi.spyOn(console, "warn").mockImplementation(() => {})
  })
  afterEach(() => warn.mockRestore())

  const seed = (body: unknown) =>
    writeFile(BUNDLES_PATH(), typeof body === "string" ? body : JSON.stringify(body))
  const onDisk = async () => JSON.parse(await readFile(BUNDLES_PATH(), "utf8"))

  it("skips only the invalid bundle and warns with its id, not its content", async () => {
    await seed({ version: 1, bundles: [good, broken] })
    expect((await listBundles()).map(b => b.id)).toEqual(["good"])
    const said = warn.mock.calls.flat().join("\n")
    expect(said).toContain('"broken"')
    expect(said).toContain("label")
    expect(said).not.toContain("do-not-print-me")
  })

  it("keeps the invalid bundle and untouched fields across writes", async () => {
    await seed({ version: 1, note: "kept", bundles: [good, broken] })
    await createBundle(next)
    await updateBundle("next", { label: "Renamed" })
    await deleteBundle("next")
    const disk = await onDisk()
    expect(disk.note).toBe("kept")
    expect(disk.bundles).toEqual([good, broken])
  })

  it("neither creates over nor updates an invalid bundle, but deletes it by id", async () => {
    await seed({ version: 1, bundles: [broken] })
    await expect(createBundle({ ...next, id: "broken" })).rejects.toThrow("already exists")
    await expect(updateBundle("broken", { label: "x" })).rejects.toThrow("cannot be read")
    expect((await onDisk()).bundles).toEqual([broken])
    await expect(deleteBundle("broken")).resolves.toBe(true)
    expect((await onDisk()).bundles).toEqual([])
  })

  it.each([
    ["not JSON", "{ nope"],
    ["a newer version", JSON.stringify({ version: 2, bundles: [good] })],
  ])("never rewrites a file that is %s, and copies it aside", async (_label, body) => {
    await seed(body)
    await expect(listBundles()).resolves.toEqual([])
    await expect(createBundle(next)).rejects.toThrow("left untouched")
    await expect(deleteBundle("good")).rejects.toBeInstanceOf(BundleValidationError)
    expect(await readFile(BUNDLES_PATH(), "utf8")).toBe(body)
    const copies = (await readdir(dirname(BUNDLES_PATH()))).filter(n => n.includes(".unreadable-"))
    expect(copies).toHaveLength(1)
    const copy = join(dirname(BUNDLES_PATH()), copies[0]!)
    expect(await readFile(copy, "utf8")).toBe(body)
    expect((await stat(copy)).mode & 0o777).toBe(0o600)
  })
})
