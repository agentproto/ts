import { describe, expect, it } from "vitest"
import type { AppCatalogDependency, AppCatalogEntry } from "../../catalog.js"
import { computeInstallPlan, MAX_PLAN_APPS, type ComputeInstallPlanInput, type PlanRoot } from "../dependency-plan.js"
import type { RemoteCatalogEntryRef } from "../catalog-entries.js"

const URL_A = "https://catalog-a.example/app-catalog.json"
const URL_B = "https://catalog-b.example/app-catalog.json"

function entry(appId: string, version: string | undefined, dependencies?: AppCatalogDependency[], license?: AppCatalogEntry["license"]): AppCatalogEntry {
  return {
    appId,
    ...(version !== undefined ? { version } : {}),
    ...(dependencies !== undefined ? { dependencies } : {}),
    ...(license !== undefined ? { license } : {}),
    source: { kind: "agentapp", url: `https://example.test/${appId.split("/")[1]}.agentapp`, sha256: "a".repeat(64), version: version ?? "0.0.0" },
  }
}
const ref = (e: AppCatalogEntry, catalogUrl = URL_A): RemoteCatalogEntryRef => ({ entry: e, origin: "config", catalogUrl, stale: false })

function plan(root: PlanRoot, entries: RemoteCatalogEntryRef[], extra: Partial<ComputeInstallPlanInput> = {}) {
  return computeInstallPlan({ root, entries, localEntries: [], installed: [], readLocalRequirements: async () => undefined, ...extra })
}
const ids = (p: { steps: { appId: string }[] }) => p.steps.map(s => s.appId)

describe("computeInstallPlan", () => {
  it("a chain app -> provider -> base gives two dependency steps then the app, each with its origin", async () => {
    const p = await plan({ appId: "@acme/app" }, [
      ref(entry("@acme/app", "1.0.0", [{ id: "@acme/provider" }])),
      ref(entry("@acme/provider", "1.1.0", [{ id: "@acme/base" }])),
      ref(entry("@acme/base", "2.0.0")),
    ])
    expect(p.installable).toBe(true)
    expect(ids(p)).toEqual(["@acme/base", "@acme/provider", "@acme/app"])
    expect(p.steps.map(s => s.origin)).toEqual([URL_A, URL_A, URL_A])
    expect(p.steps[0]?.requiredBy).toEqual(["@acme/provider"])
    expect(p.root).toBe("@acme/app")
  })

  it("a diamond installs the shared dependency once, with both requesters", async () => {
    const p = await plan({ appId: "@acme/app" }, [
      ref(entry("@acme/app", "1.0.0", [{ id: "@acme/left" }, { id: "@acme/right" }])),
      ref(entry("@acme/left", "1.0.0", [{ id: "@acme/base", version: "^2" }])),
      ref(entry("@acme/right", "1.0.0", [{ id: "@acme/base", version: "~2.0" }])),
      ref(entry("@acme/base", "2.0.3")),
    ])
    expect(ids(p)).toEqual(["@acme/base", "@acme/left", "@acme/right", "@acme/app"])
    expect(p.steps[0]?.requiredBy).toEqual(["@acme/left", "@acme/right"])
    expect(p.installable).toBe(true)
  })

  it("a loop A -> B -> A is a cycle with its full path and no install", async () => {
    const p = await plan({ appId: "@acme/a" }, [
      ref(entry("@acme/a", "1.0.0", [{ id: "@acme/b" }])),
      ref(entry("@acme/b", "1.0.0", [{ id: "@acme/a" }])),
    ])
    expect(p.installable).toBe(false)
    expect(p.problems).toMatchObject([{ code: "cycle", path: ["@acme/a", "@acme/b", "@acme/a"], message: "Dependency cycle: @acme/a -> @acme/b -> @acme/a." }])
  })

  it("an optional entry naming the app itself is a grant, not a dependency: one app in the plan, nothing optional, no problem", async () => {
    const p = await plan({ appId: "@acme/a" }, [ref(entry("@acme/a", "1.0.0", [{ id: "@acme/a", optional: true }]))])
    expect(p.problems).toEqual([])
    expect(p.installable).toBe(true)
    expect(ids(p)).toEqual(["@acme/a"])
    expect(p.optional).toEqual([])
    expect(p.steps[0]?.requiredBy).toEqual([])
  })

  it("an optional self entry next to a real dependency leaves the dependency planned", async () => {
    const p = await plan({ appId: "@acme/a" }, [ref(entry("@acme/a", "1.0.0", [{ id: "@acme/a", optional: true }, { id: "@acme/base" }])), ref(entry("@acme/base", "1.0.0"))])
    expect(p.installable).toBe(true)
    expect(ids(p)).toEqual(["@acme/base", "@acme/a"])
  })

  it("a loop A -> B -> A stays a cycle when the self entry of A is optional", async () => {
    const p = await plan({ appId: "@acme/a" }, [
      ref(entry("@acme/a", "1.0.0", [{ id: "@acme/a", optional: true }, { id: "@acme/b" }])),
      ref(entry("@acme/b", "1.0.0", [{ id: "@acme/a" }])),
    ])
    expect(p.installable).toBe(false)
    expect(p.problems).toMatchObject([{ code: "cycle", path: ["@acme/a", "@acme/b", "@acme/a"] }])
  })

  it("an app that requires itself is a cycle", async () => {
    const p = await plan({ appId: "@acme/a" }, [ref(entry("@acme/a", "1.0.0", [{ id: "@acme/a" }]))])
    expect(p.problems[0]).toMatchObject({ code: "cycle", path: ["@acme/a", "@acme/a"] })
    expect(p.installable).toBe(false)
  })

  it("a missing required dependency is not-found, naming who requires it", async () => {
    const p = await plan({ appId: "@acme/app" }, [ref(entry("@acme/app", "1.0.0", [{ id: "@acme/missing" }]))])
    expect(p.problems).toEqual([{ code: "not-found", appId: "@acme/missing", message: 'No catalog lists "@acme/missing", required by "@acme/app".' }])
    expect(p.installable).toBe(false)
  })

  it("an unknown requested app is not-found", async () => {
    const p = await plan({ appId: "@acme/nope" }, [])
    expect(p.problems[0]).toMatchObject({ code: "not-found", appId: "@acme/nope" })
    expect(p.steps).toEqual([])
    expect(p.installable).toBe(false)
  })

  it("an absent optional dependency is listed, never installed, and does not block", async () => {
    const p = await plan({ appId: "@acme/app" }, [
      ref(entry("@acme/app", "1.0.0", [{ id: "@acme/extra", optional: true }, { id: "@acme/also", optional: true }, { id: "@acme/here", optional: true }])),
      ref(entry("@acme/also", "1.0.0")),
    ], { installed: [{ appId: "@acme/here", version: "1.0.0" }] })
    expect(ids(p)).toEqual(["@acme/app"])
    expect(p.optional.map(o => [o.appId, o.state])).toEqual([["@acme/extra", "absent-from-catalog"], ["@acme/also", "available"], ["@acme/here", "installed"]])
    expect(p.installable).toBe(true)
  })

  it("an installed dependency in range is left alone and not descended into", async () => {
    const p = await plan({ appId: "@acme/app" }, [
      ref(entry("@acme/app", "1.0.0", [{ id: "@acme/provider", version: "^1" }])),
      ref(entry("@acme/provider", "1.5.0", [{ id: "@acme/ghost" }])),
    ], { installed: [{ appId: "@acme/provider", version: "1.2.0" }] })
    expect(ids(p)).toEqual(["@acme/app"])
    expect(p.alreadyInstalled).toEqual([{ appId: "@acme/provider", version: "1.2.0", requiredBy: ["@acme/app"] }])
    expect(p.installable).toBe(true)
  })

  it("an installed dependency outside the range is installed-version-mismatch", async () => {
    const p = await plan({ appId: "@acme/app" }, [ref(entry("@acme/app", "1.0.0", [{ id: "@acme/provider", version: "^2" }]))], {
      installed: [{ appId: "@acme/provider", version: "1.2.0" }],
    })
    expect(p.problems[0]).toMatchObject({
      code: "installed-version-mismatch",
      message: '"@acme/provider" is installed at 1.2.0, but "@acme/app" needs ^2. Update it with app_resync first.',
    })
    expect(p.installable).toBe(false)
  })

  it("incompatible ranges on a shared dependency are a version-conflict", async () => {
    const p = await plan({ appId: "@acme/app" }, [
      ref(entry("@acme/app", "1.0.0", [{ id: "@acme/left" }, { id: "@acme/right" }])),
      ref(entry("@acme/left", "1.0.0", [{ id: "@acme/base", version: "^1" }])),
      ref(entry("@acme/right", "1.0.0", [{ id: "@acme/base", version: "^2" }])),
      ref(entry("@acme/base", "2.0.0")),
    ])
    expect(p.problems).toMatchObject([{ code: "version-conflict", message: '"@acme/base" 2.0.0 does not satisfy @acme/left (^1).' }])
    expect(p.installable).toBe(false)
  })

  it("an earlier range the version satisfies is not named in a later conflict", async () => {
    const p = await plan({ appId: "@acme/app" }, [
      ref(entry("@acme/app", "1.0.0", [{ id: "@acme/left" }, { id: "@acme/right" }])),
      ref(entry("@acme/left", "1.0.0", [{ id: "@acme/base", version: "^2" }])),
      ref(entry("@acme/right", "1.0.0", [{ id: "@acme/base", version: "^1" }])),
      ref(entry("@acme/base", "2.0.0")),
    ])
    expect(p.problems.map(x => x.message)).toEqual(['"@acme/base" 2.0.0 does not satisfy @acme/right (^1).'])
  })

  it("a second range that the version also breaks names both requesters", async () => {
    const p = await plan({ appId: "@acme/app" }, [
      ref(entry("@acme/app", "1.0.0", [{ id: "@acme/left" }, { id: "@acme/right" }])),
      ref(entry("@acme/left", "1.0.0", [{ id: "@acme/base", version: "^1" }])),
      ref(entry("@acme/right", "1.0.0", [{ id: "@acme/base", version: "^3" }])),
      ref(entry("@acme/base", "2.0.0")),
    ])
    expect(p.problems.map(x => x.message)).toEqual([
      '"@acme/base" 2.0.0 does not satisfy @acme/left (^1).',
      '"@acme/base" 2.0.0 does not satisfy both @acme/left (^1) and @acme/right (^3).',
    ])
  })

  it("the same requester asking for the same range twice gives one problem", async () => {
    const p = await plan({ appId: "@acme/app" }, [
      ref(entry("@acme/app", "1.0.0", [{ id: "@acme/left" }])),
      ref(entry("@acme/left", "1.0.0", [{ id: "@acme/base", version: "^1" }, { id: "@acme/base", version: "^1" }])),
      ref(entry("@acme/base", "2.0.0")),
    ])
    expect(p.problems.map(x => x.message)).toEqual(['"@acme/base" 2.0.0 does not satisfy @acme/left (^1).'])
  })

  it("a declared range with no catalog version is version-unknown", async () => {
    const p = await plan({ appId: "@acme/app" }, [
      ref(entry("@acme/app", "1.0.0", [{ id: "@acme/base", version: "^1" }])),
      ref(entry("@acme/base", undefined)),
    ])
    expect(p.problems[0]).toMatchObject({ code: "version-unknown", message: 'The catalog gives no version for "@acme/base", and "@acme/app" needs ^1.' })
  })

  it("looks in the catalog of the requested app first, then the others, then the local catalog file", async () => {
    const entries = [
      ref(entry("@acme/base", "1.0.0"), URL_B),
      ref(entry("@acme/base", "1.1.0"), URL_A),
      ref(entry("@acme/app", "1.0.0", [{ id: "@acme/base" }, { id: "@acme/local" }]), URL_A),
    ]
    const p = await plan({ appId: "@acme/app", catalogUrl: URL_A }, entries, {
      localEntries: [{ appId: "@acme/local", dir: "/apps/local" }],
      readLocalRequirements: async dir => (dir === "/apps/local" ? { appId: "@acme/local", version: "0.1.0", dependencies: [] } : undefined),
    })
    expect(p.steps.map(s => [s.appId, s.origin, s.version])).toEqual([
      ["@acme/base", URL_A, "1.1.0"],
      ["@acme/local", "local catalog file", "0.1.0"],
      ["@acme/app", URL_A, "1.0.0"],
    ])
    const other = await plan({ appId: "@acme/app" }, [ref(entry("@acme/base", "1.0.0"), URL_B), ...entries])
    expect(other.steps[0]).toMatchObject({ appId: "@acme/base", catalogUrl: URL_B })
  })

  it("a step carries the whole catalog entry, its version and its catalog address", async () => {
    const license = { kind: "paid" as const, url: "https://shop.example/acme" }
    const p = await plan({ appId: "@acme/app" }, [ref(entry("@acme/app", "1.0.0", undefined, license))])
    expect(p.steps[0]).toMatchObject({ version: "1.0.0", catalogUrl: URL_A, entry: { license } })
  })

  it("plans a local directory and reads its requires", async () => {
    const p = await plan({ dir: "/work/app" }, [ref(entry("@acme/base", "1.0.0"))], {
      readLocalRequirements: async () => ({ appId: "@acme/app", version: "0.3.0", dependencies: [{ id: "@acme/base" }] }),
    })
    expect(p.steps.map(s => [s.appId, s.source.kind])).toEqual([["@acme/base", "agentapp"], ["@acme/app", "dir"]])
    expect((await plan({ dir: "/nope" }, [])).problems[0]).toMatchObject({ code: "unreadable" })
  })

  it("refuses a plan of more than 32 apps", async () => {
    const entries = Array.from({ length: MAX_PLAN_APPS + 1 }, (_, i) =>
      ref(entry(`@acme/a${i}`, "1.0.0", i < MAX_PLAN_APPS ? [{ id: `@acme/a${i + 1}` }] : undefined)))
    const p = await plan({ appId: "@acme/a0" }, entries)
    expect(p.problems.map(x => x.code)).toEqual(["too-large"])
    expect(p.installable).toBe(false)
  })
  it("a local catalog dir whose APP.md declares another id is unreadable, naming both ids", async () => {
    const p = await plan({ appId: "@acme/app" }, [ref(entry("@acme/app", "1.0.0", [{ id: "@acme/local" }]))], {
      localEntries: [{ appId: "@acme/local", dir: "/apps/local" }],
      readLocalRequirements: async () => ({ appId: "@acme/other", version: "1.0.0", dependencies: [] }),
    })
    expect(p.problems).toEqual([
      { code: "unreadable", appId: "@acme/local", message: 'The local catalog lists "@acme/local" at "/apps/local", but its APP.md declares "@acme/other".' },
    ])
    expect(ids(p)).toEqual(["@acme/app"])
    expect(p.installable).toBe(false)
  })

  it("an id mismatch inside a loop gives one problem, with no duplicate step and no run up to the cap", async () => {
    const p = await plan({ appId: "@acme/app" }, [ref(entry("@acme/app", "1.0.0", [{ id: "@acme/local" }]))], {
      localEntries: [{ appId: "@acme/local", dir: "/apps/local" }],
      installed: [{ appId: "@acme/other", version: "1.0.0" }],
      readLocalRequirements: async () => ({ appId: "@acme/other", version: "1.0.0", dependencies: [{ id: "@acme/local" }, { id: "@acme/app" }] }),
    })
    expect(p.problems.map(x => x.code)).toEqual(["unreadable"])
    expect(new Set(ids(p)).size).toBe(ids(p).length)
    expect(p.steps.length).toBeLessThan(MAX_PLAN_APPS)
  })

  it.each([
    ["optional declared first", [{ id: "@acme/shared", optional: true }], [{ id: "@acme/shared" }]],
    ["required declared first", [{ id: "@acme/shared" }], [{ id: "@acme/shared", optional: true }]],
  ])("an app optional for one app and required by another is a step, not an optional (%s)", async (_label, first, second) => {
    const entries = [
      ref(entry("@acme/app", "1.0.0", [{ id: "@acme/one" }, { id: "@acme/two" }])),
      ref(entry("@acme/one", "1.0.0", first)),
      ref(entry("@acme/two", "1.0.0", second)),
      ref(entry("@acme/shared", "1.0.0")),
    ]
    const p = await plan({ appId: "@acme/app" }, entries)
    expect(ids(p)).toContain("@acme/shared")
    expect(p.optional).toEqual([])
    const installed = await plan({ appId: "@acme/app" }, entries, { installed: [{ appId: "@acme/shared", version: "1.0.0" }] })
    expect(installed.optional).toEqual([])
    expect(installed.alreadyInstalled.map(a => a.appId)).toEqual(["@acme/shared"])
  })

  it("an app one requester wants and another needs, absent from the catalog, is a problem and not an optional", async () => {
    const p = await plan({ appId: "@acme/app" }, [
      ref(entry("@acme/app", "1.0.0", [{ id: "@acme/a" }, { id: "@acme/b" }])),
      ref(entry("@acme/a", "1.0.0", [{ id: "@acme/ghost", optional: true }])),
      ref(entry("@acme/b", "1.0.0", [{ id: "@acme/ghost" }])),
    ])
    expect(p.installable).toBe(false)
    expect(p.problems.map(x => [x.code, x.appId])).toContainEqual(["not-found", "@acme/ghost"])
    expect(p.optional.map(o => o.appId)).not.toContain("@acme/ghost")
  })

  it("an app that is only optional still is listed", async () => {
    const p = await plan({ appId: "@acme/app" }, [ref(entry("@acme/app", "1.0.0", [{ id: "@acme/ghost", optional: true }]))])
    expect(p.optional.map(o => [o.appId, o.state])).toEqual([["@acme/ghost", "absent-from-catalog"]])
  })
})
