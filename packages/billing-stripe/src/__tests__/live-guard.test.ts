/**
 * The guards of the opt-in live suite, checked offline: nothing here builds a
 * real client or makes a call. Every key is made up at run time.
 */
import { randomUUID } from "node:crypto"
import { readdirSync } from "node:fs"
import { relative } from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, describe, expect, it, vi } from "vitest"
import { createVitest } from "vitest/node"
import { STRIPE_API_VERSION } from "../api-version.js"
import { createLiveStripe } from "./live/client.js"
import globalSetup from "./live/global-setup.js"
import { liveDecision } from "./live/guard.js"

const made = (prefix: string) => `${prefix}${randomUUID().replace(/-/g, "")}`
const optedIn = (key?: string) => ({ BILLING_LIVE_TESTS: "1", ...(key !== undefined ? { STRIPE_SECRET_KEY: key } : {}) })
const sdkSpy = () => {
  const built = vi.fn()
  class Sdk {
    constructor(...args: unknown[]) {
      built(...args)
    }
  }
  return { built, Sdk: Sdk as never }
}
const messageOf = (run: () => unknown): string => {
  try {
    run()
  } catch (e) {
    return (e as Error).message
  }
  throw new Error("expected a throw")
}

afterEach(() => vi.unstubAllEnvs())

describe("live guard", () => {
  it("without BILLING_LIVE_TESTS=1: skipped, and the key is not looked at", () => {
    for (const flag of [undefined, "", "0", "true"]) {
      const env = {
        BILLING_LIVE_TESTS: flag,
        get STRIPE_SECRET_KEY(): string {
          throw new Error("the key was read")
        },
      }
      expect(liveDecision(env)).toEqual({ run: false })
    }
  })
  it("a test key runs", () => {
    for (const prefix of ["sk_test_", "rk_test_"]) {
      const key = made(prefix)
      expect(liveDecision(optedIn(key))).toEqual({ run: true, key })
    }
  })
  it("a live key is refused, naming its prefix only", () => {
    for (const prefix of ["sk_live_", "rk_live_"]) {
      const key = made(prefix)
      const message = messageOf(() => liveDecision(optedIn(key)))
      expect(message).toContain(prefix)
      expect(message).toMatch(/live-mode key/)
      expect(message).not.toContain(key.slice(prefix.length))
    }
  })
  it("no key, or a key of another kind, is refused", () => {
    expect(() => liveDecision(optedIn())).toThrow(/STRIPE_SECRET_KEY is not set/)
    expect(() => liveDecision(optedIn(""))).toThrow(/STRIPE_SECRET_KEY is not set/)
    const other = made("pk_test_")
    const message = messageOf(() => liveDecision(optedIn(other)))
    expect(message).toMatch(/neither an sk_test_ nor an rk_test_ key/)
    expect(message).not.toContain(other)
  })
  it("the client factory never builds a client with a refused key, nor without opting in", () => {
    for (const env of [optedIn(made("sk_live_")), optedIn(made("rk_live_")), optedIn(), optedIn(made("whsec_")), { STRIPE_SECRET_KEY: made("sk_test_") }]) {
      const { built, Sdk } = sdkSpy()
      expect(() => createLiveStripe(env, Sdk)).toThrow(/live tests:/)
      expect(built).not.toHaveBeenCalled()
    }
    const { built, Sdk } = sdkSpy()
    const key = made("sk_test_")
    createLiveStripe(optedIn(key), Sdk)
    expect(built).toHaveBeenCalledExactlyOnceWith(key, expect.objectContaining({ apiVersion: STRIPE_API_VERSION }))
  })
  it("the global setup of the live config refuses a live key", () => {
    vi.stubEnv("BILLING_LIVE_TESTS", "1")
    vi.stubEnv("STRIPE_SECRET_KEY", made("sk_live_"))
    expect(() => globalSetup()).toThrow(/live-mode key/)
  })
})

describe("what each vitest config collects", () => {
  const root = fileURLToPath(new URL("../../", import.meta.url))
  // Collection only: vitest lists the test files of a config, and runs none.
  async function collected(config: string) {
    const vitest = await createVitest("test", { root, config: `${root}${config}`, watch: false })
    try {
      const specs = await vitest.globTestSpecifications()
      return { files: specs.map(s => relative(root, s.moduleId)).sort(), globalSetup: [vitest.config.globalSetup].flat() }
    } finally {
      await vitest.close()
    }
  }
  const liveOnDisk = readdirSync(new URL("./live/", import.meta.url))
    .filter(f => f.endsWith(".live.test.ts"))
    .map(f => `src/__tests__/live/${f}`)
    .sort()

  it("the normal config collects no live scenario, even when opted in", async () => {
    vi.stubEnv("BILLING_LIVE_TESTS", "1")
    const { files } = await collected("vitest.config.ts")
    expect(files).toContain("src/__tests__/live-guard.test.ts")
    expect(files.filter(f => f.startsWith("src/__tests__/live/"))).toEqual([])
  })
  it("the live config collects the live scenarios only, behind the guard", async () => {
    const { files, globalSetup: setups } = await collected("vitest.live.config.ts")
    expect(liveOnDisk.length).toBeGreaterThan(0)
    expect(files).toEqual(liveOnDisk)
    expect(setups.map(s => relative(root, s))).toEqual(["src/__tests__/live/global-setup.ts"])
  })
})
