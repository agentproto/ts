/** `app_resync` of a local install tells what the app opens to its owner from a messaging client, and what the update adds. */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { resyncLocalApp, resyncStaleLocalApps } from "../local-resync.js"
import type { AppRegistry, InstalledApp } from "../registry.js"
import { CONFIG_FILE_PATH } from "../../config/save-config.js"
import { readLocalRequirements } from "../install/plan-tools.js"
import { computeInstallPlan } from "../install/dependency-plan.js"
import { linkRouteNote } from "../install/owner-opens.js"

let dir = ""
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "resync-owner-opens-"))
  await mkdir(join(dir, ".agentproto"), { recursive: true })
  await writeFile(join(dir, ".agentproto", "APP.md"), "---\nid: '@t/x'\nversion: 1.0.0\n---\n# x\n")
})
afterEach(async () => {
  vi.restoreAllMocks()
  await rm(dir, { recursive: true, force: true })
})

const record = (open?: string[]): InstalledApp => ({ appId: "@t/x", dir, agents: [], workflows: [], unvalidatedAgentTools: [], ui: { path: "ui.html", tools: ["a", "b"], ...(open ? { remote: { open } } : {}) } }) as never
const resync = (before: InstalledApp, after: InstalledApp) =>
  resyncLocalApp(before, (async () => ({ ok: true, record: after })) as never, (async () => undefined) as never)

describe("resyncLocalApp, ownerOpens", () => {
  it("says nothing for an app that opens nothing", async () => {
    const out = await resync(record(), record())
    expect(out).toMatchObject({ ok: true })
    expect((out as { payload: object }).payload).not.toHaveProperty("ownerOpens")
  })
  it("lists what is open, without `ownerOpensAdded`, when the update adds nothing", async () => {
    const out = await resync(record(["a"]), record(["a"]))
    expect((out as { payload: Record<string, unknown> }).payload).toMatchObject({ ownerOpens: ["a"] })
    expect((out as { payload: object }).payload).not.toHaveProperty("ownerOpensAdded")
  })
  it("names the tool an update adds, and warns", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined)
    const out = await resync(record(["a"]), record(["a", "b"]))
    expect((out as { payload: Record<string, unknown> }).payload).toMatchObject({ ownerOpens: ["a", "b"], ownerOpensAdded: ["b"] })
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("opens more tools to the owner"))
  })

  it("reports a manifest change to the Telegram route in the plan, resync and startup log", async () => {
    const before = { ...record(), manifestMtimeMs: 0 }
    const after: InstalledApp = { ...before, ui: { path: "ui.html", linkRoute: "telegram-allowed" } }
    const registry = { getApp: () => before, listApps: () => [before] } as unknown as AppRegistry
    await writeFile(join(dir, ".agentproto", "APP.md"), "---\nid: '@t/x'\nversion: 1.0.0\nui:\n  path: ui.html\n  linkRoute: telegram-allowed\n---\n")
    const plan = () => computeInstallPlan({
      root: { dir }, entries: [], localEntries: [], installed: [],
      readLocalRequirements: path => readLocalRequirements(path, registry),
    })
    expect((await plan()).steps[0]).not.toHaveProperty("linkRouteAdded")
    await writeFile(CONFIG_FILE_PATH(), '{"apps":{"linkPolicy":{"enabled":true}}}')
    expect((await plan()).steps[0]).toMatchObject({ linkRouteAdded: "telegram-allowed" })
    const install = async () => ({ ok: true as const, record: after, ...await linkRouteNote(before.ui?.linkRoute, after.ui?.linkRoute) })
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined)
    expect(await resyncLocalApp(before, install, async () => undefined))
      .toMatchObject({ ok: true, payload: { linkRouteAdded: "telegram-allowed" } })
    expect(await resyncStaleLocalApps(registry, install)).toEqual([before.appId])
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("now declares ui.linkRoute: telegram-allowed"))
  })
})
