import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { existsSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { createAppRegistry, type AppRegistry } from "../../registry.js"
import { swapInStaged } from "../../remote-install.js"
import { createAppServiceStore } from "../../services.js"
import { removeInstalledApp } from "../remove-app.js"
import { applyInstallPlan, type ApplyInstallPlanDeps } from "../plan-apply.js"
import type { InstallPlan, PlanStep } from "../dependency-plan.js"
import { readLocalRequirements } from "../plan-tools.js"
import type { InstallPreflightCheck } from "../preflight.js"

const roots: string[] = []
afterEach(async () => {
  for (const r of roots.splice(0)) await rm(r, { recursive: true, force: true })
})

/** A list of every file and folder under a root, relative, sorted. */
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

interface Fixture {
  root: string
  registry: AppRegistry
  steps: PlanStep[]
  plan: InstallPlan
  dataRoot: string
  installed: string[]
  removed: string[]
  deps: (over?: Partial<ApplyInstallPlanDeps>) => ApplyInstallPlanDeps
  failOn: Set<string>
}

/** Three invented apps in folders (`@acme/base` <- `@acme/provider` <- `@acme/app`), a registry that only remembers, and an installer that records and makes a data folder like the real one. */
async function fixture(opts: { versions?: Record<string, string> } = {}): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), "plan-apply-"))
  roots.push(root)
  const dataRoot = join(root, "data")
  await mkdir(dataRoot, { recursive: true })
  const registry = createAppRegistry({ persist: false })
  const defs: [string, string[]][] = [
    ["@acme/base", []],
    ["@acme/provider", ["@acme/base"]],
    ["@acme/app", ["@acme/provider"]],
  ]
  const steps: PlanStep[] = []
  for (const [id, requires] of defs) {
    const dir = join(root, "src", id.split("/")[1]!)
    await mkdir(join(dir, ".agentproto"), { recursive: true })
    const version = opts.versions?.[id] ?? "1.0.0"
    const req = requires.length > 0 ? `requires:\n${requires.map(r => `  - '${r}'`).join("\n")}\n` : ""
    await writeFile(join(dir, ".agentproto", "APP.md"), `---\nid: '${id}'\nversion: ${version}\n${req}---\n# App\n`)
    steps.push({ appId: id, version, source: { kind: "dir", dir }, origin: "local directory", requiredBy: [], ranges: [] })
  }
  const plan: InstallPlan = { root: "@acme/app", steps, alreadyInstalled: [], optional: [], problems: [], installable: true }
  const installed: string[] = []
  const removed: string[] = []
  const failOn = new Set<string>()
  const deps = (over: Partial<ApplyInstallPlanDeps> = {}): ApplyInstallPlanDeps => ({
    appRegistry: registry,
    appsDir: join(root, "apps"),
    preflightChecks: [],
    readLocalRequirements,
    installDir: async dir => {
      const req = await readLocalRequirements(dir)
      if (req === undefined || "problem" in req) throw new Error(`fixture: unreadable APP.md in ${dir}`)
      const { appId, version } = req
      if (failOn.has(appId)) return { ok: false, error: `app_install: cannot install ${appId}` }
      const dataDir = join(dataRoot, appId.split("/")[1]!)
      await mkdir(dataDir, { recursive: true })
      await writeFile(join(dataDir, "seed.txt"), "seed")
      const record = registry.upsertApp({ appId, dir, dataDir, ...(version !== undefined ? { version } : {}) } as never)
      installed.push(appId)
      return { ok: true, record } as never
    },
    stageFromUrl: async () => {
      throw new Error("no remote step in these tests")
    },
    installStaged: async () => {
      throw new Error("no remote step in these tests")
    },
    bindImportsAfterInstall: async () => undefined,
    removeApp: async appId => {
      const gone = registry.removeApp(appId)
      if (gone === undefined) return { ok: false, error: `app_uninstall: no installed app "${appId}".` }
      removed.push(appId)
      return { ok: true, appId, services: [] }
    },
    resolveDataDir: async appId => join(dataRoot, appId.split("/")[1]!),
    onAppsChanged: undefined,
    ...over,
  })
  return { root, registry, steps, plan, dataRoot, installed, removed, deps, failOn }
}

describe("applyInstallPlan", () => {
  it("installs a folder that opens what the plan showed, and stops when it opens more", async () => {
    const f = await fixture()
    const step = f.steps[0]!
    const dir = (step.source as { dir: string }).dir
    const manifest = (tools: string[]) => writeFile(join(dir, ".agentproto", "APP.md"), `---\nid: '${step.appId}'\nversion: 1.0.0\nui:\n  remote:\n    open:\n${tools.map(t => `      - '${t}'\n`).join("")}---\n# App\n`)
    step.ownerOpens = ["notes.save"]
    await manifest(["notes.save", "notes.erase"])
    const refused = await applyInstallPlan(f.deps(), f.plan)
    expect(refused.ok).toBe(false)
    if (!refused.ok) expect(refused.error).toContain("now asks to open notes.erase")
    expect(f.installed).toEqual([])
    await manifest(["notes.save"])
    expect((await applyInstallPlan(f.deps(), f.plan)).ok).toBe(true)
  })

  it("installs every step in order on an empty registry", async () => {
    const f = await fixture()
    const r = await applyInstallPlan(f.deps(), f.plan)
    expect(r.ok).toBe(true)
    expect(f.installed).toEqual(["@acme/base", "@acme/provider", "@acme/app"])
    expect(f.registry.listApps().map(a => a.appId).sort()).toEqual(["@acme/app", "@acme/base", "@acme/provider"])
    if (r.ok) expect(r.skipped).toEqual([])
  })

  for (const [rank, failing] of [[1, "@acme/base"], [2, "@acme/provider"], [3, "@acme/app"]] as const) {
    it(`a failure at step ${rank} leaves the registry and the data folders as they were, and names the step`, async () => {
      const f = await fixture()
      const dataBefore = await listing(f.dataRoot)
      const srcBefore = await listing(join(f.root, "src"))
      f.failOn.add(failing)
      const r = await applyInstallPlan(f.deps(), f.plan)
      expect(r.ok).toBe(false)
      if (r.ok) return
      expect(r.code).toBe("step-failed")
      expect(r.error).toContain(`step ${rank} of 3 ("${failing}") failed: app_install: cannot install ${failing}`)
      expect(r.rolledBack).toEqual(f.installed.slice().reverse())
      expect(r.rollbackIncomplete).toBeUndefined()
      expect(f.registry.listApps()).toEqual([])
      expect(await listing(f.dataRoot)).toEqual(dataBefore)
      // A folder installed from a local directory loses its record, never its files.
      expect(await listing(join(f.root, "src"))).toEqual(srcBefore)
    })
  }

  it("a data folder that existed before its step stays, and the result says so", async () => {
    const f = await fixture()
    const kept = join(f.dataRoot, "base")
    await mkdir(kept, { recursive: true })
    await writeFile(join(kept, "mine.txt"), "mine")
    f.failOn.add("@acme/app")
    const r = await applyInstallPlan(f.deps(), f.plan)
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(r.dataKept).toEqual([kept])
    expect(existsSync(join(kept, "mine.txt"))).toBe(true)
    expect(existsSync(join(f.dataRoot, "provider"))).toBe(false)
  })

  it("an app installed since the plan, at the planned version, is skipped and survives a later failure", async () => {
    const f = await fixture()
    const base = f.registry.upsertApp({ appId: "@acme/base", dir: "/x/base", version: "1.0.0" } as never)
    f.failOn.add("@acme/app")
    const r = await applyInstallPlan(f.deps(), f.plan)
    expect(r.ok).toBe(false)
    expect(f.removed).toEqual(["@acme/provider"])
    expect(f.registry.getApp("@acme/base")).toEqual(base)
  })

  it("a skipped step is reported", async () => {
    const f = await fixture()
    f.registry.upsertApp({ appId: "@acme/base", dir: "/x/base", version: "1.0.0" } as never)
    const r = await applyInstallPlan(f.deps(), f.plan)
    expect(r.ok).toBe(true)
    if (r.ok) {
      expect(r.skipped).toEqual([{ appId: "@acme/base", version: "1.0.0", reason: "already installed" }])
      expect(r.installed.map(s => s.appId)).toEqual(["@acme/provider", "@acme/app"])
    }
  })

  it("an app installed since the plan at another version makes the plan out of date, and nothing is written", async () => {
    const f = await fixture()
    f.registry.upsertApp({ appId: "@acme/provider", dir: "/x/p", version: "2.0.0" } as never)
    const r = await applyInstallPlan(f.deps(), f.plan)
    expect(r).toMatchObject({ ok: false, code: "plan-stale" })
    if (!r.ok) expect(r.error).toContain('"@acme/provider" changed since it was computed')
    expect(f.installed).toEqual([])
    expect(await listing(f.dataRoot)).toEqual([])
  })

  it("a check made before installing that refuses now stops everything before the first write", async () => {
    const f = await fixture()
    const seen: string[] = []
    const check: InstallPreflightCheck = async (steps, ctx) => {
      seen.push(ctx.phase)
      return steps.filter(s => s.appId === "@acme/provider").map(s => ({ appId: s.appId, code: "acme-denied", reason: "no right to use it" }))
    }
    const r = await applyInstallPlan(f.deps({ preflightChecks: [check] }), f.plan)
    expect(r).toMatchObject({ ok: false, code: "refused" })
    if (!r.ok) expect(r.error).toBe('app_install_plan_apply: "@acme/provider" cannot be installed: no right to use it. Nothing was installed.')
    expect(seen).toEqual(["apply"])
    expect(f.installed).toEqual([])
    expect(await listing(f.dataRoot)).toEqual([])
  })

  it("a refusal raised by the install function of a step rolls everything back", async () => {
    const f = await fixture()
    f.failOn.add("@acme/provider")
    const r = await applyInstallPlan(f.deps(), f.plan)
    expect(r.ok).toBe(false)
    expect(f.registry.listApps()).toEqual([])
  })

  it("an APP.md that arrives with another id or version fails its step", async () => {
    const f = await fixture()
    const base = f.steps[0]!
    const wrongVersion = { ...f.plan, steps: [{ ...base, version: "9.9.9" }, ...f.steps.slice(1)] }
    const r = await applyInstallPlan(f.deps(), wrongVersion)
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.error).toContain('step 1 of 3 ("@acme/base") failed: received version 1.0.0 of "@acme/base" instead of 9.9.9.')
    const wrongId = { ...f.plan, steps: [{ ...base, appId: "@acme/other" }, ...f.steps.slice(1)] }
    const r2 = await applyInstallPlan(f.deps(), wrongId)
    expect(r2.ok).toBe(false)
    if (!r2.ok) expect(r2.error).toContain('received app "@acme/base" instead of "@acme/other"')
    expect(f.registry.listApps()).toEqual([])
  })

  it("an APP.md that requires an app outside the plan fails its step and rolls back", async () => {
    const f = await fixture()
    const app = f.steps[2]!
    if (app.source.kind !== "dir") throw new Error("fixture")
    await writeFile(
      join(app.source.dir, ".agentproto", "APP.md"),
      "---\nid: '@acme/app'\nversion: 1.0.0\nrequires:\n  - '@acme/provider'\n  - '@acme/surprise'\n---\n# App\n",
    )
    const r = await applyInstallPlan(f.deps(), f.plan)
    expect(r.ok).toBe(false)
    if (!r.ok) {
      expect(r.error).toContain('step 3 of 3 ("@acme/app") failed: "@acme/app" declares a required app ("@acme/surprise") that is not in the accepted plan.')
      expect(r.rolledBack).toEqual(["@acme/provider", "@acme/base"])
    }
    expect(f.registry.listApps()).toEqual([])
  })

  it("an optional requirement outside the plan is fine, and an installed one in range satisfies a required one", async () => {
    const f = await fixture()
    f.registry.upsertApp({ appId: "@acme/extra", dir: "/x/e", version: "1.2.0" } as never)
    const app = f.steps[2]!
    if (app.source.kind !== "dir") throw new Error("fixture")
    await writeFile(
      join(app.source.dir, ".agentproto", "APP.md"),
      "---\nid: '@acme/app'\nversion: 1.0.0\nrequires:\n  apps:\n    - id: '@acme/provider'\n    - id: '@acme/extra'\n      version: '^1.0.0'\n    - id: '@acme/nice'\n      optional: true\n---\n# App\n",
    )
    expect((await applyInstallPlan(f.deps(), f.plan)).ok).toBe(true)
  })

  it("a removal that fails stops the rollback: the apps installed before it stay, and are named", async () => {
    const f = await fixture()
    f.failOn.add("@acme/app")
    const r = await applyInstallPlan(
      f.deps({
        removeApp: async appId =>
          appId === "@acme/provider" ? { ok: false, error: "app_uninstall: app is applied to scope(s) s1" } : { ok: true, appId, services: [] },
      }),
      f.plan,
    )
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(r.rolledBack).toEqual([])
    expect(r.rollbackIncomplete).toEqual([
      { appId: "@acme/provider", reason: "app_uninstall: app is applied to scope(s) s1" },
      { appId: "@acme/base", reason: 'left installed because "@acme/provider" could not be removed and may need it' },
    ])
    expect(r.error).toContain("Could not remove: @acme/provider (app_uninstall: app is applied to scope(s) s1); @acme/base (left installed")
    expect(f.registry.getApp("@acme/base")).toBeDefined()
    expect(existsSync(join(f.dataRoot, "provider"))).toBe(true)
    expect(existsSync(join(f.dataRoot, "base"))).toBe(true)
  })

  it("a planned dependency must satisfy the range the received APP.md declares", async () => {
    const f = await fixture()
    const app = f.steps[2]!
    if (app.source.kind !== "dir") throw new Error("fixture")
    await writeFile(
      join(app.source.dir, ".agentproto", "APP.md"),
      "---\nid: '@acme/app'\nversion: 1.0.0\nrequires:\n  apps:\n    - id: '@acme/provider'\n      version: '^2.0.0'\n---\n# App\n",
    )
    const r = await applyInstallPlan(f.deps(), f.plan)
    expect(r.ok).toBe(false)
    if (!r.ok) {
      expect(r.error).toContain('step 3 of 3 ("@acme/app") failed: "@acme/app" needs "@acme/provider" ^2.0.0, but the plan brings 1.0.0.')
      expect(r.rolledBack).toEqual(["@acme/provider", "@acme/base"])
    }
    expect(f.registry.listApps()).toEqual([])
  })

  it("only the requested app may build", async () => {
    const f = await fixture()
    const calls: { id: string; allowBuild: boolean | undefined }[] = []
    const remote = (id: string, last: boolean): PlanStep => ({
      appId: id,
      version: "1.0.0",
      source: { kind: "git", url: `https://example.test/${id}.git`, sha: "a".repeat(40) },
      origin: "https://catalog.example/app-catalog.json",
      catalogUrl: "https://catalog.example/app-catalog.json",
      requiredBy: last ? [] : ["@acme/app"],
      ranges: [],
    })
    const plan: InstallPlan = { ...f.plan, steps: [remote("@acme/base", false), remote("@acme/app", true)] }
    const r = await applyInstallPlan(
      f.deps({
        stageFromUrl: async input => {
          const id = input.url.includes("base") ? "base" : "app"
          const dir = join(f.root, "staged", id)
          await mkdir(join(dir, ".agentproto"), { recursive: true })
          await writeFile(join(dir, ".agentproto", "APP.md"), `---\nid: '@acme/${id}'\nversion: 1.0.0\n---\n`)
          return { slug: id, tmpDir: dir, subdir: "", source: { kind: "git", url: input.url, sha: input.sha ?? "" }, discard: async () => undefined } as never
        },
        installStaged: async (staged, _data, allowBuild) => {
          calls.push({ id: staged.slug, allowBuild })
          return { ok: true, record: f.registry.upsertApp({ appId: `@acme/${staged.slug}`, dir: staged.tmpDir, version: "1.0.0" } as never) } as never
        },
      }),
      plan,
      { allowBuild: true },
    )
    expect(r.ok).toBe(true)
    expect(calls).toEqual([
      { id: "base", allowBuild: false },
      { id: "app", allowBuild: true },
    ])
  })

  it("a folder under the apps folder that holds another app refuses the step before anything is swapped in", async () => {
    const f = await fixture()
    f.registry.upsertApp({ appId: "@other/notes", dir: join(f.root, "apps", "notes"), version: "1.0.0" } as never)
    let discarded = false
    let swapped = false
    const step: PlanStep = {
      appId: "@acme/notes",
      version: "1.0.0",
      source: { kind: "agentapp", url: "https://example.test/notes.agentapp", sha256: "a".repeat(64), version: "1.0.0" },
      origin: "https://catalog.example/app-catalog.json",
      requiredBy: [],
      ranges: [],
    }
    const staged = async () => {
      const dir = join(f.root, "staged-notes")
      await mkdir(join(dir, ".agentproto"), { recursive: true })
      await writeFile(join(dir, ".agentproto", "APP.md"), "---\nid: '@acme/notes'\nversion: 1.0.0\n---\n")
      return { slug: "notes", tmpDir: dir, subdir: "", source: step.source, discard: async () => void (discarded = true) } as never
    }
    const r = await applyInstallPlan(
      f.deps({
        stageFromUrl: staged,
        installStaged: async () => {
          swapped = true
          return { ok: false, error: "unreachable" } as never
        },
      }),
      { ...f.plan, root: "@acme/notes", steps: [step] },
    )
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.error).toContain('holds "@other/notes"; "@acme/notes" was not installed.')
    expect(discarded).toBe(true)
    expect(swapped).toBe(false)
    expect(f.registry.getApp("@other/notes")).toBeDefined()
  })

  it("two steps of one plan that land in the same folder: the second is refused and the first rolled back", async () => {
    const f = await fixture()
    const mk = (id: string): PlanStep => ({
      appId: id,
      version: "1.0.0",
      source: { kind: "agentapp", url: `https://example.test/${id.split("/")[1]}.agentapp`, sha256: "a".repeat(64), version: "1.0.0" },
      origin: "https://catalog.example/app-catalog.json",
      requiredBy: [],
      ranges: [],
    })
    const deps = f.deps({
      stageFromUrl: async input => {
        const id = input.url.includes("one") ? "one" : "two"
        const dir = join(f.root, "staged", id)
        await mkdir(join(dir, ".agentproto"), { recursive: true })
        await writeFile(join(dir, ".agentproto", "APP.md"), `---\nid: '@acme/${id}'\nversion: 1.0.0\n---\n`)
        return { slug: "same", tmpDir: dir, subdir: "", source: { kind: "agentapp", url: input.url, sha256: "a".repeat(64), version: "1.0.0" }, discard: async () => undefined } as never
      },
      installStaged: async staged => {
        const id = staged.tmpDir.endsWith("one") ? "@acme/one" : "@acme/two"
        return { ok: true, record: f.registry.upsertApp({ appId: id, dir: join(f.root, "apps", "same"), version: "1.0.0" } as never) } as never
      },
    })
    const r = await applyInstallPlan(deps, { ...f.plan, root: "@acme/two", steps: [mk("@acme/one"), mk("@acme/two")] })
    expect(r.ok).toBe(false)
    if (!r.ok) {
      expect(r.error).toContain('step 2 of 2 ("@acme/two") failed: the folder')
      expect(r.rolledBack).toEqual(["@acme/one"])
    }
    expect(f.registry.listApps()).toEqual([])
  })

  it("a data folder is removed only when the very path was known not to exist beforehand", async () => {
    // Path unknown before the step: kept.
    const f = await fixture()
    f.failOn.add("@acme/app")
    const unknown = await applyInstallPlan(f.deps({ resolveDataDir: async () => undefined }), f.plan)
    expect(unknown.ok).toBe(false)
    if (!unknown.ok) expect(unknown.dataKept).toEqual([join(f.dataRoot, "base"), join(f.dataRoot, "provider")].reverse())
    expect(existsSync(join(f.dataRoot, "base", "seed.txt"))).toBe(true)

    // A different path before and after: kept.
    const g = await fixture()
    g.failOn.add("@acme/app")
    const moved = await applyInstallPlan(g.deps({ resolveDataDir: async appId => join(g.dataRoot, "elsewhere", appId.split("/")[1]!) }), g.plan)
    expect(moved.ok).toBe(false)
    if (!moved.ok) expect(moved.dataKept).toHaveLength(2)
    expect(existsSync(join(g.dataRoot, "provider", "seed.txt"))).toBe(true)
  })

  /** A remote step for an invented app, with a stager that makes a fresh package and an installer that swaps it in with the real `swapInStaged`. */
  function remoteNotes(f: Fixture, over: { installFails?: boolean } = {}): { step: PlanStep; seed: (id?: string) => Promise<string>; deps: (extra?: Partial<ApplyInstallPlanDeps>) => ApplyInstallPlanDeps; apps: string; swaps: { n: number } } {
    const apps = join(f.root, "apps")
    const step: PlanStep = {
      appId: "@acme/notes",
      version: "1.0.0",
      source: { kind: "agentapp", url: "https://example.test/notes.agentapp", sha256: "a".repeat(64), version: "1.0.0" },
      origin: "https://catalog.example/app-catalog.json",
      requiredBy: [],
      ranges: [],
    }
    const swaps = { n: 0 }
    let staged = 0
    const target = join(apps, "notes")
    const seed = async (id = "@acme/notes"): Promise<string> => {
      await mkdir(join(target, ".agentproto"), { recursive: true })
      await mkdir(join(target, "sub"), { recursive: true })
      await writeFile(join(target, ".agentproto", "APP.md"), `---\nid: '${id}'\nversion: 0.9.0\n---\n`)
      await writeFile(join(target, "sub", "old.txt"), "original")
      return target
    }
    const deps = (extra: Partial<ApplyInstallPlanDeps> = {}): ApplyInstallPlanDeps =>
      f.deps({
        appsDir: apps,
        stageFromUrl: async () => {
          staged += 1
          const dir = join(apps, `.tmp-notes-${staged}`)
          await mkdir(join(dir, ".agentproto"), { recursive: true })
          await writeFile(join(dir, ".agentproto", "APP.md"), "---\nid: '@acme/notes'\nversion: 1.0.0\n---\n")
          await writeFile(join(dir, "new.txt"), `staged ${staged}`)
          return { slug: "notes", tmpDir: dir, subdir: "", source: step.source, discard: async () => void (await rm(dir, { recursive: true, force: true })) } as never
        },
        installStaged: async staged => {
          swaps.n += 1
          const swap = await swapInStaged({ tmpDir: staged.tmpDir, target: join(apps, staged.slug) })
          if (over.installFails === true) {
            await swap.rollback()
            return { ok: false, error: "app_install: boom" } as never
          }
          await swap.commit()
          return { ok: true, record: f.registry.upsertApp({ appId: "@acme/notes", dir: join(apps, staged.slug), version: "1.0.0" } as never) } as never
        },
        ...extra,
      })
    return { step, seed, deps, apps, swaps }
  }

  it("an app uninstalled with the real removal and installed again by a plan: it works and no folder is left aside", async () => {
    const f = await fixture()
    const n = remoteNotes(f)
    const plan = { ...f.plan, root: "@acme/notes", steps: [n.step] }
    expect((await applyInstallPlan(n.deps(), plan)).ok).toBe(true)
    const removal = await removeInstalledApp(
      { appRegistry: f.registry, serviceStore: createAppServiceStore(), killOwner: async () => undefined, serviceExposer: undefined, workspacesConfigPath: join(f.root, "workspaces.json"), importStore: undefined, onAppsChanged: undefined },
      "@acme/notes",
    )
    expect(removal.ok).toBe(true)
    expect(existsSync(join(n.apps, "notes"))).toBe(true) // the removal leaves the code folder
    const r = await applyInstallPlan(n.deps(), plan)
    expect(r.ok).toBe(true)
    if (r.ok) expect(r.setAside).toBeUndefined()
    expect(await readdir(n.apps)).toEqual(["notes"])
    expect(await readFile(join(n.apps, "notes", "new.txt"), "utf8")).toBe("staged 2")
  })

  it("a later step fails: the earlier folder of the app comes back exactly as it was", async () => {
    const f = await fixture()
    const n = remoteNotes(f)
    await n.seed()
    const before = await listing(n.apps)
    f.failOn.add("@acme/base")
    const r = await applyInstallPlan(n.deps(), { ...f.plan, root: "@acme/base", steps: [n.step, f.steps[0]!] })
    expect(r.ok).toBe(false)
    if (!r.ok) {
      expect(r.rolledBack).toEqual(["@acme/notes"])
      expect(r.setAside).toBeUndefined()
    }
    expect(await listing(n.apps)).toEqual(before)
    expect(await readFile(join(n.apps, "notes", "sub", "old.txt"), "utf8")).toBe("original")
    expect(f.registry.listApps()).toEqual([])
  })

  it("the step itself fails in the installer: the earlier folder comes back", async () => {
    const f = await fixture()
    const n = remoteNotes(f, { installFails: true })
    await n.seed()
    const before = await listing(n.apps)
    const r = await applyInstallPlan(n.deps(), { ...f.plan, root: "@acme/notes", steps: [n.step] })
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.error).toContain('step 1 of 1 ("@acme/notes") failed: app_install: boom')
    expect(n.swaps.n).toBe(1)
    expect(await listing(n.apps)).toEqual(before)
    expect(await readFile(join(n.apps, "notes", "sub", "old.txt"), "utf8")).toBe("original")
  })

  it("a rollback that stops before the app leaves the folder set aside, and says where", async () => {
    const f = await fixture()
    const n = remoteNotes(f)
    await n.seed()
    f.failOn.add("@acme/base")
    const r = await applyInstallPlan(n.deps({ removeApp: async () => ({ ok: false, error: "app_uninstall: busy" }) }), { ...f.plan, root: "@acme/base", steps: [n.step, f.steps[0]!] })
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(r.rollbackIncomplete?.map(x => x.appId)).toEqual(["@acme/notes"])
    expect(r.setAside).toHaveLength(1)
    expect(r.setAside![0]).toMatch(/notes\.old-[0-9a-f]{8}$/)
    expect(await readFile(join(r.setAside![0]!, "sub", "old.txt"), "utf8")).toBe("original")
    expect(r.error).toContain(r.setAside![0]!)
  })

  it("data inside the earlier folder: refused, nothing moved", async () => {
    const f = await fixture()
    const n = remoteNotes(f)
    const folder = await n.seed()
    await mkdir(join(folder, "data"), { recursive: true })
    await writeFile(join(folder, "data", "mine.txt"), "mine")
    const before = await listing(n.apps)
    const r = await applyInstallPlan(n.deps({ resolveDataDir: async () => join(folder, "data") }), { ...f.plan, root: "@acme/notes", steps: [n.step] })
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.error).toContain(`the data folder "${join(folder, "data")}" of "@acme/notes" lies inside the folder "${folder}" of an earlier installation`)
    expect(n.swaps.n).toBe(0)
    expect(await listing(n.apps)).toEqual(before)
    expect(await readFile(join(folder, "data", "mine.txt"), "utf8")).toBe("mine")
  })

  it("a folder that holds another app, or no readable APP.md, is refused and left as it is", async () => {
    for (const mode of ["other-id", "no-manifest"] as const) {
      const f = await fixture()
      const n = remoteNotes(f)
      const folder = await n.seed(mode === "other-id" ? "@acme/other" : undefined)
      if (mode === "no-manifest") await rm(join(folder, ".agentproto"), { recursive: true, force: true })
      const before = await listing(n.apps)
      const r = await applyInstallPlan(n.deps(), { ...f.plan, root: "@acme/notes", steps: [n.step] })
      expect(r.ok).toBe(false)
      if (!r.ok) expect(r.error).toContain(`the folder "${folder}" already exists and does not hold "@acme/notes"`)
      expect(n.swaps.n).toBe(0)
      expect(await listing(n.apps)).toEqual(before)
      expect(await readFile(join(folder, "sub", "old.txt"), "utf8")).toBe("original")
    }
  })

  it("a remote step is staged with the catalog it comes from, as app_install does", async () => {
    const f = await fixture()
    const seen: { url: string; catalogUrl?: string }[] = []
    const mk = (kind: "agentapp" | "git"): PlanStep => ({
      appId: "@acme/notes",
      version: "1.0.0",
      source: kind === "agentapp" ? { kind, url: "https://example.test/notes.agentapp", sha256: "a".repeat(64), version: "1.0.0" } : { kind, url: "https://example.test/notes.git", sha: "b".repeat(40) },
      origin: "https://catalog.example/app-catalog.json",
      catalogUrl: "https://catalog.example/app-catalog.json",
      requiredBy: [],
      ranges: [],
    })
    for (const kind of ["agentapp", "git"] as const) {
      const r = await applyInstallPlan(
        f.deps({
          stageFromUrl: async input => {
            seen.push(input)
            throw new Error("the catalog does not announce this package")
          },
        }),
        { ...f.plan, root: "@acme/notes", steps: [mk(kind)] },
      )
      expect(r.ok).toBe(false)
      if (!r.ok) expect(r.error).toContain("failed: the catalog does not announce this package")
    }
    expect(seen.map(i => i.catalogUrl)).toEqual(["https://catalog.example/app-catalog.json", "https://catalog.example/app-catalog.json"])
  })

  it("a failing discard does not hide the mismatch of the received APP.md", async () => {
    const f = await fixture()
    const step: PlanStep = {
      appId: "@acme/notes",
      version: "2.0.0",
      source: { kind: "agentapp", url: "https://example.test/notes.agentapp", sha256: "a".repeat(64), version: "2.0.0" },
      origin: "https://catalog.example/app-catalog.json",
      requiredBy: [],
      ranges: [],
    }
    const r = await applyInstallPlan(
      f.deps({
        stageFromUrl: async () => {
          const dir = join(f.root, "staged-notes")
          await mkdir(join(dir, ".agentproto"), { recursive: true })
          await writeFile(join(dir, ".agentproto", "APP.md"), "---\nid: '@acme/notes'\nversion: 1.0.0\n---\n")
          return { slug: "notes", tmpDir: dir, subdir: "", source: step.source, discard: async () => Promise.reject(new Error("EBUSY: cannot delete")) } as never
        },
      }),
      { ...f.plan, root: "@acme/notes", steps: [step] },
    )
    expect(r.ok).toBe(false)
    if (!r.ok) {
      expect(r.error).toContain('received version 1.0.0 of "@acme/notes" instead of 2.0.0.')
      expect(r.error).not.toContain("EBUSY")
    }
  })

  it("an APP.md whose requires the loader would refuse fails its step", async () => {
    const f = await fixture()
    const r = await applyInstallPlan(
      f.deps({ readLocalRequirements: async dir => (dir.endsWith("provider") ? { problem: "'requires.apps[0]': duplicate app id '@acme/base'." } : readLocalRequirements(dir)) }),
      f.plan,
    )
    expect(r.ok).toBe(false)
    if (!r.ok) {
      expect(r.error).toContain('step 2 of 3 ("@acme/provider") failed: the APP.md of "@acme/provider" cannot be used: ')
      expect(r.rolledBack).toEqual(["@acme/base"])
    }
    expect(f.registry.listApps()).toEqual([])
  })
})
