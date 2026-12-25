import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"

import { runAppFacts } from "../run-app-facts.js"

const dirs: string[] = []
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }) })

const app = (appId: string, dir: string, workflowIds: string[]) => ({ appId, dir, workflows: workflowIds.map(id => ({ id, path: join(dir, `${id}.md`) })) })
const registryOf = (...apps: ReturnType<typeof app>[]) => ({ listApps: () => apps }) as never

describe("runAppFacts", () => {
  it("carries the app of the run and the app that called it as they are", () => {
    expect(runAppFacts(registryOf(), { appId: "@a/one", callerApp: { appId: "@b/two" }, workflowId: "w" })).toEqual({ appId: "@a/one", callerAppId: "@b/two" })
  })

  it("marks a run with no app when two installed apps declare its workflow id", () => {
    const registry = registryOf(app("@a/one", "/apps/one", ["review"]), app("@b/two", "/apps/two", ["review"]))
    expect(runAppFacts(registry, { workflowId: "review" })).toEqual({ appUnclear: true })
  })

  it("marks a run with no app when one installed app declares its workflow id", () => {
    expect(runAppFacts(registryOf(app("@a/one", "/apps/one", ["review"])), { workflowId: "review" })).toEqual({ appUnclear: true })
  })

  it("does not mark a run an installed app owns by name", () => {
    expect(runAppFacts(registryOf(app("@a/one", "/apps/one", ["review"])), { appId: "@a/one", workflowId: "review" })).toEqual({ appId: "@a/one" })
  })

  it("does not mark a run whose workflow id no app declares and whose file is outside every app", () => {
    const outside = mkdtempSync(join(tmpdir(), "run-facts-out-"))
    dirs.push(outside)
    const registry = registryOf(app("@a/one", "/apps/one", ["review"]))
    expect(runAppFacts(registry, { workflowId: "other", path: join(outside, "WORKFLOW.md") })).toEqual({})
    expect(runAppFacts(undefined, { workflowId: "other" })).toEqual({})
  })

  it("marks a run whose file is in an installed app's folder though no app declares its id, also through a link", () => {
    const base = mkdtempSync(join(tmpdir(), "run-facts-app-"))
    dirs.push(base)
    const dir = join(base, "app")
    mkdirSync(join(dir, "flows"), { recursive: true })
    writeFileSync(join(dir, "flows", "WORKFLOW.md"), "x")
    const link = join(base, "link")
    symlinkSync(dir, link)
    const registry = registryOf(app("@a/one", dir, ["review"]))
    expect(runAppFacts(registry, { workflowId: "other", path: join(dir, "flows", "WORKFLOW.md") })).toEqual({ appUnclear: true })
    expect(runAppFacts(registry, { workflowId: "other", path: join(link, "flows", "WORKFLOW.md") })).toEqual({ appUnclear: true })
  })
})
