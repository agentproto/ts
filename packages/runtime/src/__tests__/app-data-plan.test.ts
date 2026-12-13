/**
 * The AIP-53 data plan (app-data-plan.ts): one test per resolution level
 * of the precedence chain — explicit install argument > `apps.dataDirs.<id>`
 * > the recorded data dir > `apps.dataRoot` > `AGENTPROTO_APP_DATA_ROOT` >
 * `<daemon dir>/app-data` — plus the state root and the path expansion
 * the operator's config values go through. Install-level coverage uses
 * `resolveInstallDataDir`, the single function `performInstall` resolves
 * data dirs through.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import { mkdtemp } from "node:fs/promises"
import {
  AGENTPROTO_APP_DATA_ROOT_ENV,
  appDataPlanDir,
  appDataPlanRoot,
  configuredAppDataDir,
  configuredAppStateRoot,
  expandAppDataPlanPath,
  resetAppDataPlan,
  setAppDataPlan,
} from "../apps/data-plan.js"
import { resolveInstallDataDir } from "../apps/tools.js"

const ENC = encodeURIComponent

describe("app data plan", () => {
  const prevEnv = process.env[AGENTPROTO_APP_DATA_ROOT_ENV]
  beforeEach(() => {
    resetAppDataPlan()
    delete process.env[AGENTPROTO_APP_DATA_ROOT_ENV]
  })
  afterEach(() => {
    resetAppDataPlan()
    if (prevEnv === undefined) delete process.env[AGENTPROTO_APP_DATA_ROOT_ENV]
    else process.env[AGENTPROTO_APP_DATA_ROOT_ENV] = prevEnv
  })

  describe("appDataPlanRoot / appDataPlanDir", () => {
    it("level 4, config source: apps.dataRoot beats the env var and the default", () => {
      process.env[AGENTPROTO_APP_DATA_ROOT_ENV] = "/from-env"
      setAppDataPlan({ dataRoot: "/from-config" })
      expect(appDataPlanRoot()).toBe("/from-config")
      expect(appDataPlanDir("@acme/trip")).toBe(join("/from-config", ENC("@acme/trip")))
    })

    it("level 4, env source: AGENTPROTO_APP_DATA_ROOT beats the default", () => {
      process.env[AGENTPROTO_APP_DATA_ROOT_ENV] = "/from-env"
      expect(appDataPlanRoot()).toBe("/from-env")
      expect(appDataPlanDir("@acme/trip")).toBe(join("/from-env", ENC("@acme/trip")))
    })

    it("a relative env var value resolves against the home dir, not the process cwd", () => {
      process.env[AGENTPROTO_APP_DATA_ROOT_ENV] = "rel/data-root"
      expect(appDataPlanRoot()).toBe(join(homedir(), "rel/data-root"))
    })

    it("level 4, default: <daemon dir>/app-data with the id percent-encoded to one segment", () => {
      expect(appDataPlanRoot()).toBe(join(homedir(), ".agentproto", "app-data"))
      expect(appDataPlanDir("@acme/trip-planner")).toBe(
        join(homedir(), ".agentproto", "app-data", "%40acme%2Ftrip-planner"),
      )
    })

    it("a blank or non-string config value is ignored, not stored", () => {
      setAppDataPlan({ dataRoot: "  ", stateRoot: 42 })
      expect(appDataPlanRoot()).toBe(join(homedir(), ".agentproto", "app-data"))
      expect(configuredAppStateRoot()).toBeUndefined()
    })

    it("configuredAppDataDir / configuredAppStateRoot carry the other two keys", () => {
      setAppDataPlan({
        stateRoot: "/state-root",
        dataDirs: { "@a/one": "/data/one", "@a/blank": "  ", "@a/number": 7 },
      })
      expect(configuredAppStateRoot()).toBe("/state-root")
      expect(configuredAppDataDir("@a/one")).toBe("/data/one")
      expect(configuredAppDataDir("@a/blank")).toBeUndefined()
      expect(configuredAppDataDir("@a/number")).toBeUndefined()
      expect(configuredAppDataDir("@a/missing")).toBeUndefined()
    })

    it("setAppDataPlan(undefined) restores the env-var/default resolution", () => {
      setAppDataPlan({ dataRoot: "/from-config" })
      setAppDataPlan(undefined)
      expect(appDataPlanRoot()).toBe(join(homedir(), ".agentproto", "app-data"))
    })
  })

  describe("expandAppDataPlanPath", () => {
    it("expands `~`, resolves a relative value against the home dir", () => {
      expect(expandAppDataPlanPath("~/volumes/data")).toBe(join(homedir(), "volumes/data"))
      expect(expandAppDataPlanPath("rel/data")).toBe(join(homedir(), "rel/data"))
      expect(expandAppDataPlanPath("/abs/data")).toBe("/abs/data")
    })
  })

  describe("resolveInstallDataDir — one test per level", () => {
    // `previous` stands for the path recorded on an existing record, so a
    // bare reinstall never moves data — it keeps winning over every root.
    const resolve = (input: { appId: string; dir: string; explicit?: string; previous?: string }) =>
      resolveInstallDataDir(input)

    it("level 1: an explicit install argument beats apps.dataDirs.<id>", async () => {
      setAppDataPlan({ dataDirs: { "@a/app": "/configured/a" } })
      await expect(
        resolve({ appId: "@a/app", dir: "/apps/a", explicit: "/explicit/a" }),
      ).resolves.toEqual({ ok: true, dataDir: "/explicit/a" })
    })

    it("level 2: apps.dataDirs.<id> beats the recorded data dir and the roots", async () => {
      process.env[AGENTPROTO_APP_DATA_ROOT_ENV] = "/from-env"
      setAppDataPlan({ dataRoot: "/from-config", dataDirs: { "@a/app": "/configured/a" } })
      await expect(
        resolve({ appId: "@a/app", dir: "/apps/a", previous: "/recorded/a" }),
      ).resolves.toEqual({ ok: true, dataDir: "/configured/a" })
    })

    it("level 3: a recorded data dir keeps winning over apps.dataRoot and the env var", async () => {
      process.env[AGENTPROTO_APP_DATA_ROOT_ENV] = "/from-env"
      setAppDataPlan({ dataRoot: "/from-config" })
      await expect(
        resolve({ appId: "@a/app", dir: "/apps/a", previous: "/recorded/a" }),
      ).resolves.toEqual({ ok: true, dataDir: "/recorded/a" })
    })

    it("level 4, config: apps.dataRoot places a fresh install at <root>/<encoded id>", async () => {
      process.env[AGENTPROTO_APP_DATA_ROOT_ENV] = "/from-env"
      setAppDataPlan({ dataRoot: "/from-config" })
      await expect(resolve({ appId: "@a/app", dir: "/apps/a" })).resolves.toEqual({
        ok: true,
        dataDir: join("/from-config", ENC("@a/app")),
      })
    })

    it("level 4, env: AGENTPROTO_APP_DATA_ROOT places a fresh install at <root>/<encoded id>", async () => {
      process.env[AGENTPROTO_APP_DATA_ROOT_ENV] = "/from-env"
      await expect(resolve({ appId: "@a/app", dir: "/apps/a" })).resolves.toEqual({
        ok: true,
        dataDir: join("/from-env", ENC("@a/app")),
      })
    })

    it("level 4, default: a fresh install lands in <daemon dir>/app-data/<encoded id>, never <dir>/data", async () => {
      await expect(resolve({ appId: "@a/app", dir: "/apps/a" })).resolves.toEqual({
        ok: true,
        dataDir: join(homedir(), ".agentproto", "app-data", ENC("@a/app")),
      })
    })

    it("still rejects a data dir that exists but is not a directory", async () => {
      const file = join(await mkdtemp(join(tmpdir(), "app-data-plan-")), "a-file")
      const { writeFile } = await import("node:fs/promises")
      await writeFile(file, "x")
      await expect(resolve({ appId: "@a/app", dir: "/apps/a", explicit: file })).resolves.toMatchObject({
        ok: false,
      })
    })
  })
})
