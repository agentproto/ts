/**
 * The AIP-53 backup hook (app-backup.ts): plan parsing, the cadence loop
 * (immediate tick only when the last success is older than `frequency`),
 * the last-success state (persisted through an injected path), the
 * `daemon_health` projection (`stale`, computed against an injected clock)
 * and the A6 purge gate {@link assertBackupFresh}. The runner is a stub, so
 * no test ever spawns a real process.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest"
import { mkdtemp, readFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  AppBackupConfirmationRequiredError,
  AppBackupStaleError,
  appBackupStatus,
  assertBackupFresh,
  parseAppBackupPlan,
  resetAppBackup,
  runAppBackupNow,
  setAppBackupClock,
  setAppBackupPlan,
  setAppBackupRunner,
  setAppBackupStatePath,
  startAppBackupScheduler,
  stopAppBackupScheduler,
} from "../apps/backup.js"
import { resetAppDataPlan, setAppDataPlan } from "../apps/data-plan.js"

describe("app backup hook", () => {
  let scratch: string
  let statePath: string

  beforeEach(async () => {
    scratch = await mkdtemp(join(tmpdir(), "ap-backup-"))
    statePath = join(scratch, "state", "app-backup-state.json")
    resetAppBackup()
    resetAppDataPlan()
    setAppBackupStatePath(statePath)
  })

  afterEach(() => {
    stopAppBackupScheduler()
    resetAppBackup()
    resetAppDataPlan()
  })

  describe("parseAppBackupPlan", () => {
    it("accepts a full block, mapping duration strings and numbers", () => {
      expect(parseAppBackupPlan({ command: " rsync ", frequency: "30m", maxAge: 3_600_000 })).toEqual({
        plan: { command: "rsync", frequencyMs: 30 * 60_000, maxAgeMs: 3_600_000 },
      })
    })

    it("rejects an empty command, a bad frequency, a bad maxAge and a non-object", () => {
      expect(parseAppBackupPlan({ command: "  ", frequency: "30m", maxAge: "1d" }) as { issue?: string }).toHaveProperty("issue")
      expect((parseAppBackupPlan({ command: "tar", frequency: "nope", maxAge: "1d" }) as { issue?: string }).issue).toContain("frequency")
      expect((parseAppBackupPlan({ command: "tar", frequency: "30m", maxAge: -1 }) as { issue?: string }).issue).toContain("maxAge")
      expect((parseAppBackupPlan(["x"] as never) as { issue?: string }).issue).toContain("object")
    })

    it("rejects a sub-millisecond number that would floor to a 0ms tight loop", () => {
      expect((parseAppBackupPlan({ command: "tar", frequency: 0.5, maxAge: "1d" }) as { issue?: string }).issue).toContain("frequency")
      expect((parseAppBackupPlan({ command: "tar", frequency: 1_000, maxAge: 0.5 }) as { issue?: string }).issue).toContain("maxAge")
      expect((parseAppBackupPlan({ command: "tar", frequency: 0, maxAge: "1d" }) as { issue?: string }).issue).toContain("frequency")
    })

    it("absent / null is unconfigured, no issue", () => {
      expect(parseAppBackupPlan(undefined)).toBeUndefined()
      expect(parseAppBackupPlan(null)).toBeUndefined()
    })
  })

  describe("setAppBackupPlan", () => {
    it("captures a good block and reports a malformed one as configIssue, unconfigured", () => {
      setAppBackupPlan({ backup: { command: "tar", frequency: "30m", maxAge: "1d" } })
      expect(appBackupStatus().configured).toBe(true)

      setAppBackupPlan({ backup: { command: "", frequency: "30m", maxAge: "1d" } })
      const status = appBackupStatus()
      expect(status.configured).toBe(false)
      expect(status.configIssue).toContain("command")
    })
  })

  describe("runAppBackupNow + state", () => {
    it("passes the data roots in the environment, including per-app overrides and AGENTPROTO_HOME", async () => {
      setAppDataPlan({ dataRoot: "/data-root", stateRoot: "/state-root", dataDirs: { "@a/one": "/data/one" } })
      process.env.AGENTPROTO_HOME = "/isolated-home"
      setAppBackupPlan({ backup: { command: "tar", frequency: "30m", maxAge: "1d" } })
      let seen: NodeJS.ProcessEnv | undefined
      setAppBackupRunner(async (_cmd, env) => {
        seen = env
      })
      expect(await runAppBackupNow()).toBe(true)
      expect(seen?.AGENTPROTO_APP_DATA_DIR).toBe("/data-root")
      expect(seen?.AGENTPROTO_APP_DATA_DIRS).toBe(JSON.stringify({ "@a/one": "/data/one" }))
      expect(seen?.AGENTPROTO_APP_STATE_DIR).toBe("/state-root")
      expect(seen?.AGENTPROTO_DIR).toBe("/isolated-home")
      delete process.env.AGENTPROTO_HOME
    })

    it("without AGENTPROTO_HOME the state path and AGENTPROTO_DIR fall back to ~/.agentproto", async () => {
      const prev = process.env.AGENTPROTO_HOME
      delete process.env.AGENTPROTO_HOME
      setAppBackupPlan({ backup: { command: "tar", frequency: "30m", maxAge: "1d" } })
      let seen: NodeJS.ProcessEnv | undefined
      setAppBackupRunner(async (_cmd, env) => {
        seen = env
      })
      await runAppBackupNow()
      expect(seen?.AGENTPROTO_DIR).toBe(join(process.env.HOME ?? "", ".agentproto"))
      const persisted = JSON.parse(await readFile(statePath, "utf8")) as { lastSuccessAt: string | null }
      expect(persisted.lastSuccessAt).not.toBeNull()
      if (prev !== undefined) process.env.AGENTPROTO_HOME = prev
    })

    it("records the last success, persists it, and a failed run records attempt + error without clobbering success", async () => {
      const now = 1_700_000_000_000
      setAppBackupClock(() => now)
      setAppBackupPlan({ backup: { command: "tar", frequency: "30m", maxAge: "1d" } })
      setAppBackupRunner(async () => {})
      expect(await runAppBackupNow()).toBe(true)

      const persisted = JSON.parse(await readFile(statePath, "utf8")) as { lastSuccessAt: string }
      expect(Date.parse(persisted.lastSuccessAt)).toBe(now)

      setAppBackupClock(() => now + 10_000)
      setAppBackupRunner(async () => {
        throw new Error("boom")
      })
      expect(await runAppBackupNow()).toBe(false)
      expect(appBackupStatus().lastSuccessAt).toBe(new Date(now).toISOString())
      expect(appBackupStatus().lastAttemptAt).toBe(new Date(now + 10_000).toISOString())
      expect(appBackupStatus().lastError).toBe("boom")
    })

    it("a no-op when unconfigured, and while a run is already in flight", async () => {
      expect(await runAppBackupNow()).toBe(false)
      setAppBackupPlan({ backup: { command: "tar", frequency: "30m", maxAge: "1d" } })
      let release: () => void = () => {}
      setAppBackupRunner(() => new Promise<void>(resolve => (release = resolve)))
      const first = runAppBackupNow()
      expect(await runAppBackupNow()).toBe(false)
      release()
      await first
      expect(appBackupStatus().lastSuccessAt).not.toBeNull()
    })
  })

  describe("appBackupStatus / stale", () => {
    it("never stale when unconfigured; stale flips with the injected clock", async () => {
      setAppBackupPlan({ backup: { command: "tar", frequency: "30m", maxAge: "1h" } })
      expect(appBackupStatus().stale).toBe(true)
      const now = 1_700_000_000_000
      setAppBackupClock(() => now)
      setAppBackupRunner(async () => {})
      await runAppBackupNow()
      expect(appBackupStatus().stale).toBe(false)

      setAppBackupClock(() => now + 3_600_001)
      expect(appBackupStatus().stale).toBe(true)
    })
  })

  describe("assertBackupFresh (the A6 purge gate)", () => {
    it("unconfigured: refuses, then passes with an explicit operator confirmation", () => {
      expect(() => assertBackupFresh()).toThrow(AppBackupConfirmationRequiredError)
      expect(() => assertBackupFresh({ operatorConfirmed: true })).not.toThrow()
    })

    it("configured and fresh passes; stale throws the stale error", async () => {
      const now = 1_700_000_000_000
      setAppBackupClock(() => now)
      setAppBackupPlan({ backup: { command: "tar", frequency: "30m", maxAge: "1h" } })
      setAppBackupRunner(async () => {})
      await runAppBackupNow()
      expect(() => assertBackupFresh()).not.toThrow()

      setAppBackupClock(() => now + 3_600_001)
      try {
        assertBackupFresh()
        expect.unreachable()
      } catch (err) {
        expect(err).toBeInstanceOf(AppBackupStaleError)
        expect((err as AppBackupStaleError).code).toBe("app-backup-stale")
        expect((err as AppBackupStaleError).status.maxAgeMs).toBe(3_600_000)
      }
    })
  })

  describe("scheduler", () => {
    it("the immediate tick runs only when the last success is older than frequency", async () => {
      const now = 1_700_000_000_000
      setAppBackupClock(() => now)
      setAppBackupPlan({ backup: { command: "tar", frequency: "30m", maxAge: "1d" } })
      let runs = 0
      setAppBackupRunner(async () => {
        runs += 1
      })

      startAppBackupScheduler()
      // First-ever success is never recorded yet → due → the tick runs once.
      await new Promise<void>(resolve => {
        const poll = () => (runs > 0 ? resolve() : setTimeout(poll, 5))
        poll()
      })
      expect(runs).toBe(1)

      // Restart within frequency → the immediate tick is skipped.
      startAppBackupScheduler()
      await new Promise(resolve => setTimeout(resolve, 25))
      expect(runs).toBe(1)
    })

    it("a frequency above the Node timer maximum (e.g. 30d) does not collapse into a tight loop", async () => {
      setAppBackupPlan({ backup: { command: "tar", frequency: "30d", maxAge: "60d" } })
      let runs = 0
      setAppBackupRunner(async () => {
        runs += 1
      })
      startAppBackupScheduler()
      // The immediate tick runs once (never succeeded), then the chained
      // timeout must be parked at the clamp ceiling — not firing every ms.
      await new Promise<void>(resolve => {
        const poll = () => (runs > 0 ? resolve() : setTimeout(poll, 5))
        poll()
      })
      await new Promise(resolve => setTimeout(resolve, 50))
      expect(runs).toBe(1)
      stopAppBackupScheduler()
    })

    it("the daemon-health projection survives a restart through the persisted state", async () => {
      const now = 1_700_000_000_000
      setAppBackupClock(() => now)
      setAppBackupPlan({ backup: { command: "tar", frequency: "30m", maxAge: "1d" } })
      setAppBackupRunner(async () => {})
      await runAppBackupNow()

      // Simulate a restart: forget the module state, re-read from disk.
      resetAppBackup()
      setAppBackupStatePath(statePath)
      setAppBackupClock(() => now)
      setAppBackupPlan({ backup: { command: "tar", frequency: "30m", maxAge: "1d" } })
      const status = appBackupStatus()
      expect(status.configured).toBe(true)
      expect(status.lastSuccessAt).toBe(new Date(now).toISOString())
      expect(status.stale).toBe(false)
    })
  })
})
