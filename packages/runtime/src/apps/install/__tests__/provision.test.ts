import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { existsSync } from "node:fs"
import { mkdir, mkdtemp, readFile, readdir, rm, utimes, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { Readable } from "node:stream"
import type { IncomingMessage, ServerResponse } from "node:http"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { defineApp, packApp } from "@agentproto/app"
import { defineAgent } from "@agentproto/agent"
import { defineWorkflow } from "@agentproto/workflow"

import { performInstall, registerAppTools, repairWorktreeMissingApps } from "../../tools.js"
import { handleApps } from "../../../http/routes/apps.js"
import * as gitIdentity from "../../../git/identity.js"
import { createAppRegistry, type AppRegistry, type InstalledApp } from "../../registry.js"
import { compareManifests, manifestDir } from "../../data-relocate.js"
import { createSessionsRegistry } from "../../../sessions/sessions.js"
import { CONFIG_FILE_PATH } from "../../../config/save-config.js"
import type { AppCatalogEntry } from "../../catalog.js"
import {
  decideProvision,
  mountRootOf,
  probeFolder,
  provisionApp,
  type ProvisionCatalogOffer,
  type ProvisionDeps,
  type ProvisionFacts,
} from "../provision.js"

const handSource = { kind: "local" } as const
const remote = (catalogUrl?: string) =>
  ({ kind: "agentapp", url: "https://example.test/x.agentapp", sha256: "a".repeat(64), version: "1.0.0", ...(catalogUrl !== undefined ? { catalogId: { url: catalogUrl, appId: "@acme/notes" } } : {}) }) as const

describe("decideProvision", () => {
  const dirOffer = (sameDir: boolean, newer = false): ProvisionFacts["offer"] => ({ kind: "dir", sameDir, newer })
  const catalogOffer = (sameCatalog: boolean, isUpdate = false): ProvisionFacts["offer"] => ({ kind: "catalog", sameCatalog, isUpdate })

  it("installs an app that is not installed", () => {
    expect(decideProvision({ existingDir: "absent", offer: dirOffer(false) })).toEqual({ action: "install" })
    expect(decideProvision({ existingDir: "absent", offer: catalogOffer(false) })).toEqual({ action: "install" })
  })

  it("same folder: unchanged unless the manifest is newer", () => {
    const existing = { source: handSource }
    expect(decideProvision({ existing, existingDir: "present", offer: dirOffer(true) })).toEqual({ action: "unchanged" })
    expect(decideProvision({ existing, existingDir: "present", offer: dirOffer(true, true) })).toEqual({ action: "update" })
  })

  it("same catalog: updated when the entry is an update, else unchanged", () => {
    const existing = { source: remote("https://c.example/") }
    expect(decideProvision({ existing, existingDir: "present", offer: catalogOffer(true, true) })).toEqual({ action: "update" })
    expect(decideProvision({ existing, existingDir: "present", offer: catalogOffer(true, false) })).toEqual({ action: "unchanged" })
  })

  it("another folder that exists is kept as installed by hand, from either kind of offer", () => {
    const existing = { source: handSource }
    expect(decideProvision({ existing, existingDir: "present", offer: dirOffer(false) })).toEqual({ action: "keep", reason: "installed-by-hand" })
    expect(decideProvision({ existing, existingDir: "present", offer: catalogOffer(false) })).toEqual({ action: "keep", reason: "installed-by-hand" })
    expect(decideProvision({ existing: {}, existingDir: "present", offer: dirOffer(false) })).toEqual({ action: "keep", reason: "installed-by-hand" })
  })

  it("another remote source is kept as other-source", () => {
    expect(decideProvision({ existing: { source: remote("https://other.example/") }, existingDir: "present", offer: catalogOffer(false) })).toEqual({ action: "keep", reason: "other-source" })
    expect(decideProvision({ existing: { source: remote() }, existingDir: "present", offer: dirOffer(false) })).toEqual({ action: "keep", reason: "other-source" })
  })

  it("a folder that cannot be told is kept, whatever the offer", () => {
    expect(decideProvision({ existing: { source: handSource }, existingDir: "unavailable", offer: dirOffer(false) })).toEqual({ action: "keep", reason: "folder-unavailable" })
    expect(decideProvision({ existing: { source: remote("https://c.example/") }, existingDir: "unavailable", offer: catalogOffer(true, true) })).toEqual({ action: "keep", reason: "folder-unavailable" })
  })

  it("a recorded folder that is gone is replaced", () => {
    expect(decideProvision({ existing: { source: handSource }, existingDir: "absent", offer: dirOffer(false) })).toEqual({ action: "install-replacing" })
    expect(decideProvision({ existing: { source: remote("https://c.example/") }, existingDir: "absent", offer: catalogOffer(true, false) })).toEqual({ action: "install-replacing" })
  })
})

function record(over: Partial<InstalledApp> & { dir: string }): InstalledApp {
  return { appId: "@acme/notes", agents: [], workflows: [], installedAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", ...over } as unknown as InstalledApp
}

describe("provisionApp (checks and replaced record)", () => {
  let root: string
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "provision-unit-"))
  })
  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  const entry = (version: string): AppCatalogEntry =>
    ({ appId: "@acme/notes", version, source: { kind: "agentapp", url: `https://example.test/${version}.agentapp`, sha256: "b".repeat(64), version } }) as AppCatalogEntry

  function setup(existing: InstalledApp | undefined, extra: Partial<ProvisionDeps> = {}, offers: ProvisionCatalogOffer[] = [], others: InstalledApp[] = []) {
    const installed: string[] = []
    const discarded: string[] = []
    const deps: ProvisionDeps = {
      getApp: () => existing,
      listApps: () => (existing !== undefined ? [existing, ...others] : others),
      appsDir: join(root, "apps"),
      readDirIdentity: async () => ({ id: "@acme/notes", version: "2.0.0" }),
      findCatalogOffers: async () => offers,
      checkDataLocation: async () => undefined,
      installFromDir: async dir => {
        installed.push(dir)
        return { ok: true, record: record({ dir, version: "2.0.0" }) }
      },
      stageEntry: async offer => ({
        slug: "notes",
        tmpDir: join(root, "apps", ".tmp-notes"),
        subdir: "",
        discard: async () => {
          discarded.push(offer.entry.version ?? "?")
        },
      }),
      installStaged: async (_staged, offer) => {
        installed.push(offer.entry.version ?? "?")
        return { ok: true, record: record({ dir: join(root, "apps", "notes"), version: offer.entry.version }) }
      },
      now: () => new Date("2026-02-03T04:05:06.789Z"),
      ...extra,
    }
    return { deps, installed, discarded }
  }

  const deny = async () => ({ code: "acme-no-right", reason: "No right is recorded for this app." })

  it("a refusing check on an absent app writes nothing and answers refused, code and reason as given", async () => {
    const { deps, installed } = setup(undefined, { check: deny })
    const out = await provisionApp({ dir: join(root, "new") }, deps)
    expect(out).toMatchObject({ ok: true, action: "refused", reason: "refused", refusal: { code: "acme-no-right", reason: "No right is recorded for this app." } })
    expect(installed).toEqual([])
  })

  it("an app installed by hand is kept before any check is asked, and nothing is written", async () => {
    const hand = await mkdir(join(root, "hand"), { recursive: true }).then(() => join(root, "hand"))
    const { deps, installed } = setup(record({ dir: hand, source: handSource, version: "1.0.0" }), { check: deny })
    const out = await provisionApp({ dir: join(root, "other") }, deps)
    // Another folder that exists is kept before any check is asked.
    expect(out).toMatchObject({ ok: true, action: "kept", reason: "installed-by-hand", installedVersion: "1.0.0", offeredVersion: "2.0.0" })
    expect(installed).toEqual([])
  })

  it("a refusing check on an app whose folder is gone leaves the record and saves no copy", async () => {
    const { deps, installed } = setup(record({ dir: join(root, "gone"), source: handSource, version: "1.0.0" }), { check: deny })
    const out = await provisionApp({ dir: join(root, "other") }, deps)
    expect(out).toMatchObject({ ok: true, action: "kept", reason: "refused", refusal: { code: "acme-no-right" }, installedVersion: "1.0.0", offeredVersion: "2.0.0" })
    expect(installed).toEqual([])
    expect(existsSync(join(root, "apps", ".replaced"))).toBe(false)
  })

  it("a check that throws refuses", async () => {
    const { deps } = setup(undefined, { check: async () => { throw new Error("boom") } })
    const out = await provisionApp({ dir: join(root, "new") }, deps)
    expect(out).toMatchObject({ action: "refused", refusal: { code: "check-failed" } })
  })

  it("a folder that is gone: the record is saved, then the app is installed", async () => {
    const old = record({ dir: join(root, "gone"), source: handSource, version: "1.0.0", dataDir: "/data/notes", stateDir: "/state/notes" } as never)
    const { deps, installed } = setup(old)
    const out = await provisionApp({ dir: join(root, "other") }, deps)
    expect(out).toMatchObject({ ok: true, action: "installed" })
    expect(installed).toEqual([join(root, "other")])
    const path = (out as { replacedRecordPath?: string }).replacedRecordPath!
    expect(path).toBe(join(root, "apps", ".replaced", `${encodeURIComponent("@acme/notes")}-2026-02-03T04-05-06-789Z.json`))
    expect(JSON.parse(await readFile(path, "utf8"))).toMatchObject({ appId: "@acme/notes", dir: join(root, "gone"), dataDir: "/data/notes", stateDir: "/state/notes" })
  })

  it("the data location refused: kept with the message and the relocation step; nothing is written", async () => {
    const { deps, installed } = setup(record({ dir: join(root, "gone"), source: handSource, version: "1.0.0" }), {
      checkDataLocation: async () => "dataDir is inside the app's code dir",
    })
    const out = await provisionApp({ dir: join(root, "other") }, deps)
    expect(out).toMatchObject({ action: "kept", reason: "data-location" })
    expect((out as { message: string }).message).toBe(`"@acme/notes" was not replaced: dataDir is inside the app's code dir. Move its data with app_data_relocate, then install it again.`)
    expect(installed).toEqual([])
    expect(existsSync(join(root, "apps", ".replaced"))).toBe(false)
    const fresh = setup(undefined, { checkDataLocation: async () => "refused place" })
    expect(await provisionApp({ dir: join(root, "x") }, fresh.deps)).toMatchObject({ action: "refused", reason: "data-location" })
  })

  it("a catalog install with a gone folder takes the version the record has when a catalog still lists it", async () => {
    const offers = [entry("2.0.0"), entry("1.0.0")].map(e => ({ entry: e, catalogUrl: "https://c.example/" }))
    const { deps, installed } = setup(record({ dir: join(root, "gone"), source: remote("https://c.example/"), version: "1.0.0" }), {}, offers)
    const out = await provisionApp({ appId: "@acme/notes" }, deps)
    expect(out).toMatchObject({ action: "installed" })
    expect(installed).toEqual(["1.0.0"])
  })

  it("when the record's version is not listed, the offered one goes through the check, and a refusal gives both versions", async () => {
    const offers = [{ entry: entry("3.0.0"), catalogUrl: "https://c.example/" }]
    const { deps, installed } = setup(record({ dir: join(root, "gone"), source: remote("https://c.example/"), version: "1.0.0" }), { check: deny }, offers)
    const out = await provisionApp({ appId: "@acme/notes" }, deps)
    expect(out).toMatchObject({ action: "kept", reason: "refused", installedVersion: "1.0.0", offeredVersion: "3.0.0" })
    expect(installed).toEqual([])
  })

  it("a folder is checked against the id asked for", async () => {
    const { deps } = setup(undefined)
    expect(await provisionApp({ dir: join(root, "x"), appId: "@acme/other" }, deps)).toEqual({ ok: false, error: `The app at "${join(root, "x")}" is "@acme/notes", not "@acme/other".` })
  })

  it("a package that declares another id is discarded before anything is installed or saved", async () => {
    const offers = [{ entry: entry("1.0.0"), catalogUrl: "https://c.example/" }]
    const mine = record({ dir: join(root, "gone"), source: remote("https://c.example/"), version: "1.0.0" })
    const wrong = setup(mine, { readDirIdentity: async () => ({ id: "@acme/other" }) }, offers)
    const out = await provisionApp({ appId: "@acme/notes" }, wrong.deps)
    expect(out).toEqual({ ok: false, error: `The package declares "@acme/other", not "@acme/notes"; nothing was installed.` })
    expect(wrong.installed).toEqual([])
    expect(wrong.discarded).toEqual(["1.0.0"])
    expect(existsSync(join(root, "apps", ".replaced"))).toBe(false)
  })

  it("a package whose APP.md cannot be read is discarded and nothing is installed", async () => {
    const offers = [{ entry: entry("1.0.0"), catalogUrl: "https://c.example/" }]
    const unreadable = setup(undefined, { readDirIdentity: async () => undefined }, offers)
    expect(await provisionApp({ appId: "@acme/notes" }, unreadable.deps)).toMatchObject({ ok: false })
    expect(unreadable.installed).toEqual([])
    expect(unreadable.discarded).toEqual(["1.0.0"])
  })

  it("a package that would land in the folder of another app is discarded and nothing is written", async () => {
    const offers = [{ entry: entry("1.0.0"), catalogUrl: "https://c.example/" }]
    const other = record({ appId: "@other/notes", dir: join(root, "apps", "notes"), source: remote("https://c.example/") })
    const clash = setup(undefined, {}, offers, [other])
    const out = await provisionApp({ appId: "@acme/notes" }, clash.deps)
    expect(out).toEqual({ ok: false, error: `The folder "${join(root, "apps", "notes")}" holds "@other/notes"; "@acme/notes" was not installed.` })
    expect(clash.installed).toEqual([])
    expect(clash.discarded).toEqual(["1.0.0"])
    // An app inside that folder (a git subdir) counts too; the app itself does not.
    const inside = setup(undefined, {}, offers, [record({ appId: "@other/notes", dir: join(root, "apps", "notes", "sub") })])
    expect(await provisionApp({ appId: "@acme/notes" }, inside.deps)).toMatchObject({ ok: false })
    const own = setup(record({ dir: join(root, "apps", "notes"), source: remote("https://c.example/"), version: "0.9.0" }), { probeFolder: async () => "present" }, offers)
    expect(await provisionApp({ appId: "@acme/notes" }, own.deps)).toMatchObject({ ok: true, action: "updated" })
  })

  it("a folder that cannot be read is kept as folder-unavailable, and nothing is written", async () => {
    const { deps, installed } = setup(record({ dir: join(root, "disk", "notes"), source: handSource, version: "1.0.0" }), { probeFolder: async () => "unavailable" })
    const out = await provisionApp({ dir: join(root, "other") }, deps)
    expect(out).toMatchObject({ ok: true, action: "kept", reason: "folder-unavailable", installedVersion: "1.0.0", offeredVersion: "2.0.0" })
    expect(installed).toEqual([])
    expect(existsSync(join(root, "apps", ".replaced"))).toBe(false)
  })

  it("with a catalog named, only that catalog is read; a missing entry is an error, with no fallback to another catalog", async () => {
    const offers = [{ entry: entry("1.0.0"), catalogUrl: "https://other.example/" }]
    const { deps } = setup(undefined, { findCatalogOffers: async (_id, url) => (url === undefined ? offers : offers.filter(o => o.catalogUrl === url)) }, offers)
    expect(await provisionApp({ appId: "@acme/notes", catalogUrl: "https://c.example/" }, deps)).toEqual({ ok: false, error: `The catalog "https://c.example/" does not list "@acme/notes".` })
    // Even a lookup that falls back is cut to the named catalog.
    const loose = setup(undefined, { findCatalogOffers: async () => offers }, offers)
    expect(await provisionApp({ appId: "@acme/notes", catalogUrl: "https://c.example/" }, loose.deps)).toMatchObject({ ok: false })
    expect(loose.installed).toEqual([])
  })

  it("the version the record has is looked up only in the catalog of the record, else of the offer", async () => {
    const mine = record({ dir: join(root, "gone"), source: remote("https://c.example/"), version: "1.0.0" })
    const offers = [
      { entry: entry("3.0.0"), catalogUrl: "https://c.example/" },
      { entry: entry("1.0.0"), catalogUrl: "https://other.example/" },
    ]
    const scoped = setup(mine, {}, offers)
    await provisionApp({ appId: "@acme/notes" }, scoped.deps)
    expect(scoped.installed).toEqual(["3.0.0"])
    const noRecordCatalog = setup(record({ dir: join(root, "gone"), source: handSource, version: "1.0.0" }), {}, [
      { entry: entry("3.0.0"), catalogUrl: "https://c.example/" },
      { entry: entry("1.0.0"), catalogUrl: "https://other.example/" },
    ])
    await provisionApp({ appId: "@acme/notes" }, noRecordCatalog.deps)
    expect(noRecordCatalog.installed).toEqual(["3.0.0"])
  })

  it("with no catalog named, the catalog the record came from is read first", async () => {
    const mine = record({ dir: join(root, "apps", "notes"), source: remote("https://c.example/"), version: "0.9.0" })
    const offers = [
      { entry: entry("5.0.0"), catalogUrl: "https://other.example/" },
      { entry: entry("1.0.0"), catalogUrl: "https://c.example/" },
    ]
    const { deps, installed } = setup(mine, { probeFolder: async () => "present" }, offers)
    expect(await provisionApp({ appId: "@acme/notes" }, deps)).toMatchObject({ action: "updated" })
    expect(installed).toEqual(["1.0.0"])
  })

  it("a catalog that lists nothing is an error", async () => {
    expect(await provisionApp({ appId: "@acme/notes" }, setup(undefined).deps)).toEqual({ ok: false, error: `No catalog lists "@acme/notes".` })
  })

  it("two provisions of the same app run one after the other", async () => {
    const order: string[] = []
    const { deps } = setup(undefined, {
      installFromDir: async dir => {
        order.push(`start ${dir}`)
        await new Promise(r => setTimeout(r, 20))
        order.push(`end ${dir}`)
        return { ok: true, record: record({ dir }) }
      },
    })
    await Promise.all([provisionApp({ dir: "/a" }, deps), provisionApp({ dir: "/b" }, deps)])
    expect(order).toEqual(["start /a", "end /a", "start /b", "end /b"])
  })
})

describe("provisionApp (a catalog read from an old copy)", () => {
  const entry = (version: string, appId = "@acme/notes"): AppCatalogEntry =>
    ({ appId, version, source: { kind: "agentapp", url: `https://example.test/${version}.agentapp`, sha256: "b".repeat(64), version } }) as AppCatalogEntry
  const offer = (version: string, stale: boolean, catalogUrl = "https://catalog.example/a.json"): ProvisionCatalogOffer => ({ entry: entry(version), catalogUrl, ...(stale ? { stale: true } : {}) })

  function setup(existing: InstalledApp | undefined, offers: ProvisionCatalogOffer[]) {
    const staged: string[] = []
    const installed: string[] = []
    const deps: ProvisionDeps = {
      getApp: () => existing,
      listApps: () => (existing !== undefined ? [existing] : []),
      appsDir: "/nonexistent/apps",
      readDirIdentity: async () => ({ id: "@acme/notes", version: "2.0.0" }),
      findCatalogOffers: async () => offers,
      checkDataLocation: async () => undefined,
      probeFolder: async () => "present",
      installFromDir: async () => ({ ok: false, error: "unused" }),
      stageEntry: async o => {
        staged.push(o.entry.version ?? "?")
        return { slug: "notes", tmpDir: "/nonexistent/apps/.tmp-notes", subdir: "", discard: async () => undefined }
      },
      installStaged: async (_s, o) => {
        installed.push(o.entry.version ?? "?")
        return { ok: true, record: record({ dir: "/nonexistent/apps/notes", version: o.entry.version }) }
      },
    }
    return { deps, staged, installed }
  }

  it("an installed app is kept, with a reason, when its catalog can only be read from an old copy; nothing is staged or installed", async () => {
    const existing = record({ dir: "/nonexistent/apps/notes", source: remote("https://catalog.example/a.json"), version: "1.0.0" })
    const { deps, staged, installed } = setup(existing, [offer("2.0.0", true)])
    const out = await provisionApp({ appId: "@acme/notes" }, deps)
    expect(out).toMatchObject({ ok: true, action: "kept", reason: "catalog-stale", installedVersion: "1.0.0" })
    if (out.ok) expect(out.message).toContain("could only be read from an old copy")
    expect(staged).toEqual([])
    expect(installed).toEqual([])
  })

  it("an app that is not installed is not installed from an old copy either", async () => {
    const { deps, staged, installed } = setup(undefined, [offer("2.0.0", true)])
    const out = await provisionApp({ appId: "@acme/notes", catalogUrl: "https://catalog.example/a.json" }, deps)
    expect(out).toMatchObject({ ok: false })
    if (!out.ok) expect(out.error).toContain("could only be read from an old copy")
    expect(staged).toEqual([])
    expect(installed).toEqual([])
  })

  it("a catalog that does not list the app at all still says so", async () => {
    const { deps } = setup(undefined, [])
    const out = await provisionApp({ appId: "@acme/notes" }, deps)
    expect(out).toMatchObject({ ok: false, error: 'No catalog lists "@acme/notes".' })
  })

  it("a current entry is used and an old copy of another catalog is ignored", async () => {
    const { deps, installed } = setup(undefined, [offer("9.0.0", true, "https://catalog.example/old.json"), offer("2.0.0", false)])
    const out = await provisionApp({ appId: "@acme/notes" }, deps)
    expect(out).toMatchObject({ ok: true, action: "installed" })
    expect(installed).toEqual(["2.0.0"])
  })
})

describe("probeFolder", () => {
  const err = (code: string) => Object.assign(new Error(code), { code })
  const dirStat = { isDirectory: () => true }
  const fileStat = { isDirectory: () => false }

  it("a folder that is there is present; a path that is a file is absent", async () => {
    expect(await probeFolder("/apps/notes", async () => dirStat)).toBe("present")
    expect(await probeFolder("/apps/notes", async () => fileStat)).toBe("absent")
  })

  it("ENOENT and ENOTDIR are absent when no mount point is involved", async () => {
    expect(await probeFolder("/home/me/apps/notes", async () => { throw err("ENOENT") })).toBe("absent")
    expect(await probeFolder("/home/me/apps/notes", async () => { throw err("ENOTDIR") })).toBe("absent")
  })

  it("any other error is unavailable", async () => {
    for (const code of ["EACCES", "EIO", "ETIMEDOUT", "EPERM"]) {
      expect(await probeFolder("/home/me/apps/notes", async () => { throw err(code) })).toBe("unavailable")
    }
  })

  it("under a mount point that is missing it is unavailable, and absent once the mount point is there", async () => {
    for (const dir of ["/Volumes/Disk/apps/notes", "/media/me/Disk/apps/notes", "/mnt/disk/apps/notes"]) {
      const gone = async (): Promise<never> => { throw err("ENOENT") }
      expect(await probeFolder(dir, gone)).toBe("unavailable")
      const mountedOnly = async (path: string) => {
        if (path === dir) throw err("ENOENT")
        return dirStat
      }
      expect(await probeFolder(dir, mountedOnly)).toBe("absent")
    }
  })

  it("names the mount point of a path", () => {
    expect(mountRootOf("/Volumes/Disk/apps/notes")).toBe("/Volumes/Disk")
    expect(mountRootOf("/media/me/Disk/x")).toBe("/media/me/Disk")
    expect(mountRootOf("/mnt/disk")).toBe("/mnt/disk")
    expect(mountRootOf("/home/me/apps")).toBeUndefined()
    expect(mountRootOf("/Volumes")).toBeUndefined()
  })
})

function parse(result: unknown): any {
  const text = (result as { content?: { type: string; text?: string }[] }).content?.find(c => c.type === "text")?.text
  if (!text) throw new Error("no text content")
  try {
    return JSON.parse(text)
  } catch {
    return text
  }
}
const isError = (r: unknown): boolean => (r as { isError?: boolean }).isError === true

const APP = "@acme/provision-notes"

async function emit(dir: string, version: string, linkRoute?: "telegram-allowed"): Promise<void> {
  await defineApp({
    id: APP,
    name: "Notes",
    version,
    ...(linkRoute ? { ui: { html: "<p>Notes</p>", linkRoute } } : {}),
    agents: [{ agent: defineAgent({ schema: "agent/v1", id: "scribe", description: "Writes notes.", model: "claude-sonnet-5", workflows: [{ ref: "note" }] }), body: "Write." }],
    workflows: [defineWorkflow({ id: "note", name: "Note", description: "Notes.", version: "0.1.0", inputs: {}, outputs: {}, steps: [{ id: "s", kind: "tool", tool: "known_tool" }] })],
  }).emit(dir)
}

describe("app_provision with a real registry", { timeout: 60_000 }, () => {
  let root: string
  let client: Client
  let persistPath: string
  let appRegistry: AppRegistry
  const dataDirs: string[] = []
  // What the fake remote catalog answers: the entries, and whether they come from an old copy on disk.
  const catalogState: { entries: AppCatalogEntry[]; stale: boolean } = { entries: [], stale: false }
  const CATALOG = "https://catalog.example/app-catalog.json"

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "provision-int-"))
    persistPath = join(root, "state", "apps.json")
    appRegistry = createAppRegistry({ persistPath })
    const server = new McpServer({ name: "t", version: "0.0.0" })
    registerAppTools(server, {
      registry: createSessionsRegistry({ persist: false }),
      listRegisteredToolIds: async () => ["known_tool"],
      appRegistry,
      appsDir: join(root, "state", "apps"),
      resolveAgentAdapter: async () => null,
      loadCatalogConfig: async () => ({ catalog: { defaultSource: false, sources: [{ url: CATALOG }] } }),
      catalogCacheDir: join(root, "state", "cache", "catalog"),
      remoteCatalog: {
        fetchSources: async (sources: readonly unknown[]) => ({
          entries: [],
          warnings: [],
          bySource: sources.map(() => ({ ok: true, entries: catalogState.entries, stale: catalogState.stale })),
        }),
      },
    } as unknown as Parameters<typeof registerAppTools>[1])
    catalogState.entries = []
    catalogState.stale = false
    const [ct, st] = InMemoryTransport.createLinkedPair()
    await server.connect(st)
    client = new Client({ name: "c", version: "0.0.0" })
    await client.connect(ct)
  })
  afterEach(async () => {
    for (const d of dataDirs.splice(0)) await rm(d, { recursive: true, force: true })
    await rm(root, { recursive: true, force: true })
  })

  const call = (name: string, args: Record<string, unknown>) => client.callTool({ name, arguments: args })

  it.each(["app_apply", "app_provision", "HTTP apply"])("reports a new Telegram manifest route through %s", async surface => {
    const dir = join(root, "fresh")
    await emit(dir, "1.0.0", "telegram-allowed")
    await writeFile(CONFIG_FILE_PATH(), '{"apps":{"linkPolicy":{"enabled":true}}}')
    if (surface === "HTTP apply") {
      const request = Object.assign(Readable.from([Buffer.from(JSON.stringify({ dir }))]), { method: "POST" })
      let payload = ""
      const response = { writeHead() {}, end(text: string) { payload = text } }
      expect(await handleApps(request as unknown as IncomingMessage, response as unknown as ServerResponse,
        `/apps/${encodeURIComponent(APP)}/apply`, appRegistry, performInstall, async () => ["known_tool"])).toBe(true)
      expect(JSON.parse(payload)).toMatchObject({ linkRouteAdded: "telegram-allowed" })
    } else {
      expect(parse(await call(surface, { appId: APP, dir }))).toMatchObject({ linkRouteAdded: "telegram-allowed" })
    }
  })

  it("warns when a startup re-point finds a new Telegram manifest route", async () => {
    await handInstall()
    appRegistry.upsertApp({ ...appRegistry.getApp(APP)!, dir: join(root, "gone", "notes") })
    const mainDir = join(root, "main")
    await emit(join(mainDir, "notes"), "1.1.0", "telegram-allowed")
    const workspacesConfigPath = join(root, "workspaces.json")
    const now = new Date().toISOString()
    await writeFile(workspacesConfigPath, JSON.stringify({
      version: 1, workspaces: [{ slug: "main", path: mainDir, addedAt: now, updatedAt: now }],
    }))
    await writeFile(CONFIG_FILE_PATH(), '{"apps":{"linkPolicy":{"enabled":true}}}')
    const main = vi.spyOn(gitIdentity, "resolveMainRepoPath").mockReturnValue(mainDir)
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined)
    try {
      expect(await repairWorktreeMissingApps(appRegistry, async () => ["known_tool"], undefined, { workspacesConfigPath })).toEqual([APP])
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("now declares ui.linkRoute: telegram-allowed"))
    } finally {
      main.mockRestore()
      warn.mockRestore()
    }
  })

  it("reports a new Telegram manifest route in app_install and the local install plan", async () => {
    const { dir } = await handInstall()
    await emit(dir, "1.1.0", "telegram-allowed")
    await writeFile(CONFIG_FILE_PATH(), '{"apps":{"linkPolicy":{"enabled":true}}}')
    expect(parse(await call("app_install_plan", { dir })).steps[0]).toMatchObject({ linkRouteAdded: "telegram-allowed" })
    expect(parse(await call("app_install", { dir }))).toMatchObject({ linkRouteAdded: "telegram-allowed" })
    expect(parse(await call("app_install", { dir }))).not.toHaveProperty("linkRouteAdded")
  })

  async function handInstall(version = "1.0.0"): Promise<{ dir: string; rec: any }> {
    const dir = join(root, `hand-${version}`)
    await emit(dir, version)
    const res = await call("app_install", { dir })
    expect(isError(res), JSON.stringify(parse(res))).toBe(false)
    const rec = parse(res)
    dataDirs.push(rec.dataDir)
    await mkdir(rec.dataDir, { recursive: true })
    await writeFile(join(rec.dataDir, "note.txt"), "mine")
    return { dir, rec }
  }

  it("an app installed by hand is kept: the registry file and the data folder do not change", async () => {
    const { rec } = await handInstall()
    const other = join(root, "bundled")
    await emit(other, "2.0.0")
    const before = await readFile(persistPath)
    const dataBefore = (await manifestDir(rec.dataDir)).manifest

    const res = await call("app_provision", { dir: other })
    expect(isError(res), JSON.stringify(parse(res))).toBe(false)
    expect(parse(res)).toMatchObject({ appId: APP, action: "kept", reason: "installed-by-hand", installedVersion: "1.0.0", offeredVersion: "2.0.0", installedDir: rec.dir })
    expect((await readFile(persistPath)).equals(before)).toBe(true)
    expect(compareManifests(dataBefore, (await manifestDir(rec.dataDir)).manifest)).toEqual({ added: [], removed: [], changed: [] })
  })

  it("the same folder is unchanged until its manifest is newer", async () => {
    const { dir } = await handInstall()
    const before = await readFile(persistPath)
    expect(parse(await call("app_provision", { dir })).action).toBe("unchanged")
    expect((await readFile(persistPath)).equals(before)).toBe(true)
    const later = new Date(Date.now() + 60_000)
    await utimes(join(dir, ".agentproto", "APP.md"), later, later)
    expect(parse(await call("app_provision", { dir })).action).toBe("updated")
  })

  it("an app that is not installed is installed", async () => {
    const dir = join(root, "fresh")
    await emit(dir, "1.0.0")
    const res = await call("app_provision", { dir })
    expect(isError(res), JSON.stringify(parse(res))).toBe(false)
    expect(parse(res)).toMatchObject({ appId: APP, action: "installed", installedDir: dir })
    const listed = parse(await call("app_list", { full: true }))
    const item = (Array.isArray(listed) ? listed : listed.items).find((a: any) => a.appId === APP)
    dataDirs.push(item.dataDir)
    expect(item.dir).toBe(dir)
  })

  it("a folder that is gone: its record is saved, then the app is installed from the new folder; data and state stay", async () => {
    const { dir, rec } = await handInstall()
    await rm(dir, { recursive: true, force: true })
    const other = join(root, "bundled")
    await emit(other, "2.0.0")
    const dataBefore = (await manifestDir(rec.dataDir)).manifest

    const res = parse(await call("app_provision", { dir: other }))
    expect(res).toMatchObject({ appId: APP, action: "installed" })
    expect(existsSync(res.replacedRecordPath)).toBe(true)
    expect(JSON.parse(await readFile(res.replacedRecordPath, "utf8"))).toMatchObject({ appId: APP, dir })
    const after = parse(await call("app_install", { dir: other }))
    expect(after.dataDir).toBe(rec.dataDir)
    expect(after.stateDir).toBe(rec.stateDir)
    expect(compareManifests(dataBefore, (await manifestDir(rec.dataDir)).manifest)).toEqual({ added: [], removed: [], changed: [] })
  })

  it("a requested install from a package after a by-hand install keeps the data, dataDir, stateDir and installedAt", async () => {
    const { rec } = await handInstall()
    const src = join(root, "pub")
    await emit(src, "2.0.0")
    const out = join(root, "notes-2.0.0.agentapp")
    await packApp({ appDir: src, out })
    const dataBefore = (await manifestDir(rec.dataDir)).manifest

    const res = await call("app_install", { file: out })
    expect(isError(res), JSON.stringify(parse(res))).toBe(false)
    const next = parse(res)
    expect(next.dataDir).toBe(rec.dataDir)
    expect(next.stateDir).toBe(rec.stateDir)
    expect(next.installedAt).toBe(rec.installedAt)
    expect(next.dir).not.toBe(rec.dir)
    expect(next.source).toMatchObject({ kind: "agentapp" })
    expect(compareManifests(dataBefore, (await manifestDir(rec.dataDir)).manifest)).toEqual({ added: [], removed: [], changed: [] })
    expect(await readdir(join(root, "state", "apps"))).toContain("acme-provision-notes")
  })

  it("asks for exactly one source", async () => {
    expect(isError(await call("app_provision", {}))).toBe(true)
    expect(isError(await call("app_provision", { dir: "/x", catalogUrl: "https://c.example/" }))).toBe(true)
  })

  /** A catalog entry for a packed bundle of APP at `version`, reachable as a file. */
  async function publish(version: string): Promise<AppCatalogEntry> {
    const src = join(root, `pub-${version}`)
    await emit(src, version)
    const out = join(root, `${APP.split("/")[1]}-${version}.agentapp`)
    const { manifest } = await packApp({ appDir: src, out })
    return { appId: APP, version, source: { kind: "agentapp", url: pathToFileURL(out).href, sha256: manifest.sha256, version } } as AppCatalogEntry
  }

  it("{appId, catalogUrl}: installs from the catalog, is unchanged until it lists a newer release, then updates; another catalog's entries are not read", async () => {
    catalogState.entries = [await publish("1.0.0")]
    const first = await call("app_provision", { appId: APP, catalogUrl: CATALOG })
    expect(isError(first), JSON.stringify(parse(first))).toBe(false)
    expect(parse(first)).toMatchObject({ appId: APP, action: "installed", offeredVersion: "1.0.0" })
    const listed = parse(await call("app_list", { full: true }))
    const item = (Array.isArray(listed) ? listed : listed.items).find((a: any) => a.appId === APP)
    dataDirs.push(item.dataDir)
    expect(item.source).toMatchObject({ kind: "agentapp", catalogId: { url: CATALOG } })
    expect(parse(first).installedDir).toBe(item.dir)

    const before = await readFile(persistPath)
    expect(parse(await call("app_provision", { appId: APP, catalogUrl: CATALOG })).action).toBe("unchanged")
    expect((await readFile(persistPath)).equals(before)).toBe(true)

    const other = await call("app_provision", { appId: APP, catalogUrl: "https://elsewhere.example/c.json" })
    expect(isError(other)).toBe(true)
    expect(JSON.stringify(parse(other))).toContain("does not list")

    catalogState.entries = [await publish("2.0.0")]
    expect(parse(await call("app_provision", { appId: APP, catalogUrl: CATALOG }))).toMatchObject({ action: "updated", installedVersion: "1.0.0", offeredVersion: "2.0.0" })
  })

  it("a catalog read from an old copy: an installed app is kept with a reason and the registry file does not change", async () => {
    catalogState.entries = [await publish("1.0.0")]
    expect(parse(await call("app_provision", { appId: APP })).action).toBe("installed")
    const listed = parse(await call("app_list", { full: true }))
    dataDirs.push((Array.isArray(listed) ? listed : listed.items).find((a: any) => a.appId === APP).dataDir)

    catalogState.entries = [await publish("2.0.0")]
    catalogState.stale = true
    const before = await readFile(persistPath)
    const kept = parse(await call("app_provision", { appId: APP }))
    expect(kept).toMatchObject({ action: "kept", reason: "catalog-stale", installedVersion: "1.0.0" })
    expect((await readFile(persistPath)).equals(before)).toBe(true)
  })

  it("a catalog read from an old copy never installs an app that is not installed", async () => {
    catalogState.entries = [await publish("1.0.0")]
    catalogState.stale = true
    const before = parse(await call("app_list", { full: true }))
    const res = await call("app_provision", { appId: APP })
    expect(isError(res)).toBe(true)
    expect(JSON.stringify(parse(res))).toContain("could only be read from an old copy")
    expect(parse(await call("app_list", { full: true }))).toEqual(before)
  })
})
