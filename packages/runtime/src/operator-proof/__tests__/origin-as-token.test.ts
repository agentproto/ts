/** `defaults.identity.originAsToken`: how the setting is read, with a fake config reader and a temporary home. */
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { identityOfConfigText } from "../policy.js"
import { noteOriginAsTokenChange, originAsTokenClosed, originAsTokenProblem, originAsTokenSetting, parseOriginAsToken, resetOriginAcceptance, type OriginAsTokenSetting } from "../origin-acceptance.js"

let home: string
let prev: string | undefined
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "op-origin-"))
  prev = process.env.AGENTPROTO_HOME
  process.env.AGENTPROTO_HOME = home
})
afterEach(async () => {
  if (prev === undefined) delete process.env.AGENTPROTO_HOME
  else process.env.AGENTPROTO_HOME = prev
  resetOriginAcceptance()
  vi.restoreAllMocks()
  await rm(home, { recursive: true, force: true })
})

describe("parseOriginAsToken", () => {
  it.each([
    [undefined, "allow", false],
    ["allow", "allow", false],
    ["refuse", "refuse", false],
    ["refused", "allow", true],
    [true, "allow", true],
    [{ refuse: true }, "allow", true],
  ] as const)("%j -> %s (problem %s)", (raw, value, hasProblem) => {
    const r = parseOriginAsToken(raw)
    expect(r.value).toBe(value)
    expect(r.problem !== undefined).toBe(hasProblem)
  })
})

describe("identityOfConfigText: a file that cannot be trusted is never 'no setting'", () => {
  it("reads the identity object, and says why when it cannot", () => {
    expect(identityOfConfigText("{}")).toEqual({ state: "ok", identity: undefined })
    expect(identityOfConfigText('{"defaults":{"identity":{"originAsToken":"refuse"}}}')).toEqual({ state: "ok", identity: { originAsToken: "refuse" } })
    for (const bad of ["{", "[]", '{"defaults":3}', '{"defaults":{"identity":[]}}']) expect(identityOfConfigText(bad).state, bad).toBe("unreadable")
  })
})

describe("the setting", () => {
  it("is open by default: an absent file, an absent key and \"allow\"", () => {
    resetOriginAcceptance({ read: () => ({ state: "absent" }) })
    expect(originAsTokenClosed()).toBe(false)
    resetOriginAcceptance({ read: () => ({ state: "ok", identity: undefined }) })
    expect(originAsTokenClosed()).toBe(false)
    resetOriginAcceptance({ read: () => ({ state: "ok", identity: { originAsToken: "allow" } }) })
    expect(originAsTokenSetting()).toBe("allow")
  })

  it("closes on \"refuse\", reads again after a change made here, and reuses a read for one second", () => {
    let value: OriginAsTokenSetting = "refuse"
    let reads = 0
    let t = 0
    resetOriginAcceptance({ read: () => (reads++, { state: "ok", identity: { originAsToken: value } }), now: () => t })
    expect(originAsTokenClosed()).toBe(true)
    value = "allow"
    expect(originAsTokenClosed()).toBe(true) // reused
    expect(reads).toBe(1)
    noteOriginAsTokenChange()
    expect(originAsTokenClosed()).toBe(false)
    t += 2000
    value = "refuse"
    expect(originAsTokenClosed()).toBe(true)
  })

  it("a value or a file it cannot fully read never opens what was closed", () => {
    vi.spyOn(console, "warn").mockImplementation(() => {})
    let read: ReturnType<typeof identityOfConfigText> = { state: "ok", identity: { originAsToken: "refuse" } }
    let t = 0
    resetOriginAcceptance({ read: () => read, now: () => (t += 2000) })
    expect(originAsTokenClosed()).toBe(true)
    for (const bad of [{ originAsToken: "refused" }, { originAsToken: 3 }, { originAsToken: { a: 1 } }]) {
      read = { state: "ok", identity: bad }
      expect(originAsTokenClosed(), JSON.stringify(bad)).toBe(true)
      expect(originAsTokenProblem()).toBeDefined()
    }
    read = { state: "unreadable", problem: "config file is not valid JSON" }
    expect(originAsTokenClosed()).toBe(true)
    expect(originAsTokenProblem()).toBe("config file is not valid JSON")
    // a valid value reopens it
    read = { state: "ok", identity: { originAsToken: "allow" } }
    expect(originAsTokenClosed()).toBe(false)
    expect(originAsTokenProblem()).toBeUndefined()
  })

  it("a daemon that starts on a file it cannot read still knows it was closed (state directory)", async () => {
    resetOriginAcceptance({ read: () => ({ state: "ok", identity: { originAsToken: "refuse" } }) })
    expect(originAsTokenClosed()).toBe(true)
    // a new run: nothing in memory, the file is broken
    vi.spyOn(console, "warn").mockImplementation(() => {})
    resetOriginAcceptance({ read: () => ({ state: "unreadable", problem: "config file could not be read" }) })
    expect(originAsTokenClosed()).toBe(true)
    // and with no state file, an unreadable file is not known to be closed
    await rm(join(home, "origin-as-token-state.json"), { force: true })
    resetOriginAcceptance({ read: () => ({ state: "unreadable", problem: "config file could not be read" }) })
    expect(originAsTokenClosed()).toBe(false)
  })
})
