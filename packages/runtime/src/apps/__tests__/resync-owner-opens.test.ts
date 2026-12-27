/** `app_resync` of a local install tells what the app opens to its owner from a messaging client, and what the update adds. */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { resyncLocalApp } from "../local-resync.js"
import type { InstalledApp } from "../registry.js"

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
})
