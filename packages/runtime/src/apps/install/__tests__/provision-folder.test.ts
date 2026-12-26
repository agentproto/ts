import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { AppCatalogEntry } from "../../catalog.js"
import type { InstalledApp } from "../../registry.js"
import { manifestIdentityOf } from "../../isolated/reach.js"
import { swapInStaged } from "../../remote-install.js"
import { provisionApp, type ProvisionCatalogOffer, type ProvisionDeps } from "../provision.js"

const CATALOG = "https://catalog.example/a.json"
const record = (over: Partial<InstalledApp> & { dir: string }): InstalledApp =>
  ({ appId: "@acme/notes", agents: [], workflows: [], installedAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", ...over }) as unknown as InstalledApp
const entry = (version: string, sha: string): AppCatalogEntry =>
  ({ appId: "@acme/notes", version, source: { kind: "agentapp", url: `https://example.test/${version}.agentapp`, sha256: sha.repeat(64), version } }) as AppCatalogEntry
const offer = (version: string, sha: string): ProvisionCatalogOffer => ({ entry: entry(version, sha), catalogUrl: CATALOG })

/** A listing of every file and folder under a root, relative, sorted. */
async function listing(root: string): Promise<string[]> {
  const out: string[] = []
  const walk = async (dir: string, rel: string): Promise<void> => {
    for (const e of await readdir(dir, { withFileTypes: true })) {
      const r = rel === "" ? e.name : `${rel}/${e.name}`
      out.push(r)
      if (e.isDirectory()) await walk(join(dir, e.name), r)
    }
  }
  await walk(root, "")
  return out.sort()
}

describe("app_provision from a catalog, with a folder already at the target", () => {
  let root: string
  let apps: string
  let target: string
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "provision-folder-"))
    apps = join(root, "apps")
    target = join(apps, "notes")
    await mkdir(apps, { recursive: true })
  })
  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  /** The folder's APP.md names `id` (none when `id` is undefined) and one file says it is the old one. */
  async function seed(id: string | undefined): Promise<void> {
    await mkdir(join(target, "sub"), { recursive: true })
    await writeFile(join(target, "sub", "old.txt"), "original")
    if (id !== undefined) {
      await mkdir(join(target, ".agentproto"), { recursive: true })
      await writeFile(join(target, ".agentproto", "APP.md"), `---\nid: '${id}'\nversion: 1.0.0\n---\n`)
    }
  }

  function setup(existing: InstalledApp | undefined, offers: ProvisionCatalogOffer[], extra: Partial<ProvisionDeps> = {}) {
    const counts = { staged: 0, swapped: 0 }
    const deps: ProvisionDeps = {
      getApp: () => existing,
      listApps: () => (existing !== undefined ? [existing] : []),
      appsDir: apps,
      readDirIdentity: manifestIdentityOf,
      findCatalogOffers: async () => offers,
      checkDataLocation: async () => undefined,
      installFromDir: async () => ({ ok: false, error: "unused" }),
      stageEntry: async o => {
        counts.staged += 1
        const dir = join(apps, `.tmp-notes-${counts.staged}`)
        await mkdir(join(dir, ".agentproto"), { recursive: true })
        await writeFile(join(dir, ".agentproto", "APP.md"), `---\nid: '@acme/notes'\nversion: ${o.entry.version}\n---\n`)
        await writeFile(join(dir, "new.txt"), "new")
        return { slug: "notes", tmpDir: dir, subdir: "", discard: async () => void (await rm(dir, { recursive: true, force: true })) }
      },
      installStaged: async (staged, o) => {
        counts.swapped += 1
        const swap = await swapInStaged({ tmpDir: staged.tmpDir, target: join(apps, staged.slug) })
        await swap.commit()
        return { ok: true, record: record({ dir: target, version: o.entry.version }) }
      },
      ...extra,
    }
    return { deps, counts }
  }

  for (const [label, id] of [["names another app", "@acme/other"], ["has no APP.md", undefined]] as const) {
    it(`a folder that ${label} is refused and left as it is`, async () => {
      await seed(id)
      const before = await listing(apps)
      const { deps, counts } = setup(undefined, [offer("2.0.0", "b")])
      const out = await provisionApp({ appId: "@acme/notes" }, deps)
      expect(out.ok).toBe(false)
      if (!out.ok) expect(out.error).toContain(`The folder "${target}" already exists and does not hold "@acme/notes"`)
      expect(counts.swapped).toBe(0)
      expect(await listing(apps)).toEqual(before)
      expect(await readFile(join(target, "sub", "old.txt"), "utf8")).toBe("original")
    })
  }

  it("data of the app inside the folder is refused and nothing moves", async () => {
    await seed("@acme/notes")
    await mkdir(join(target, "data"), { recursive: true })
    await writeFile(join(target, "data", "mine.txt"), "mine")
    const before = await listing(apps)
    const { deps, counts } = setup(undefined, [offer("2.0.0", "b")], { resolveDataDir: async () => join(target, "data") })
    const out = await provisionApp({ appId: "@acme/notes" }, deps)
    expect(out.ok).toBe(false)
    if (!out.ok) expect(out.error).toContain(`The data folder "${join(target, "data")}" of "@acme/notes" lies inside the folder "${target}"`)
    expect(counts.swapped).toBe(0)
    expect(await listing(apps)).toEqual(before)
    expect(await readFile(join(target, "data", "mine.txt"), "utf8")).toBe("mine")
  })

  it("what an uninstall left of the same app is replaced, as before", async () => {
    await seed("@acme/notes")
    const { deps, counts } = setup(undefined, [offer("2.0.0", "b")], { resolveDataDir: async () => join(root, "data", "notes") })
    const out = await provisionApp({ appId: "@acme/notes" }, deps)
    expect(out).toMatchObject({ ok: true, action: "installed" })
    expect(counts.swapped).toBe(1)
    expect(await readFile(join(target, "new.txt"), "utf8")).toBe("new")
    expect(await readdir(apps)).toEqual(["notes"])
  })

  it("an app installed in that folder and up to date sees nothing change", async () => {
    await seed(undefined) // even a folder whose APP.md cannot be read: the app is installed there
    const installed = record({ dir: target, version: "1.0.0", source: { kind: "agentapp", url: "https://example.test/1.0.0.agentapp", sha256: "a".repeat(64), version: "1.0.0", catalogId: { url: CATALOG, appId: "@acme/notes" } } as never })
    const before = await listing(apps)
    const { deps, counts } = setup(installed, [offer("1.0.0", "a")])
    const out = await provisionApp({ appId: "@acme/notes" }, deps)
    expect(out).toMatchObject({ ok: true, action: "unchanged" })
    expect(counts).toEqual({ staged: 0, swapped: 0 })
    expect(await listing(apps)).toEqual(before)
  })

  it("an app installed in that folder is still updated there, whatever its APP.md says", async () => {
    await seed(undefined)
    const installed = record({ dir: target, version: "1.0.0", source: { kind: "agentapp", url: "https://example.test/1.0.0.agentapp", sha256: "a".repeat(64), version: "1.0.0", catalogId: { url: CATALOG, appId: "@acme/notes" } } as never })
    const { deps, counts } = setup(installed, [offer("2.0.0", "b")], { resolveDataDir: async () => join(target, "data") })
    const out = await provisionApp({ appId: "@acme/notes" }, deps)
    expect(out).toMatchObject({ ok: true, action: "updated" })
    expect(counts.swapped).toBe(1)
    expect(await readFile(join(target, "new.txt"), "utf8")).toBe("new")
  })
})
