/**
 * One announcement per change of account state, from fake logins, a fake health
 * list and a fake clock.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { AuthProfile, ProfileAuthStatus } from "@agentproto/auth"
import type { AccountHealthView } from "@agentproto/accounts"
import type { RuntimeEvent } from "../../events.js"
import { createSessionEventBus, type SessionTurnEndEvent } from "../../sessions/event-bus.js"
import { startAccountStates, type AccountStates } from "../account-state.js"

const T0 = Date.parse("2026-11-15T10:00:00Z")
const MIN = 60_000
const profile = (id: string, over: Partial<AuthProfile> = {}): AuthProfile => ({ id, endpoint: "openai", method: "oauth-bearer", source: "codex", ...over })

let profiles: AuthProfile[]
let login: Partial<ProfileAuthStatus>
let fingerprint: string
let unreadable: boolean
let spent: AccountHealthView[]
let sent: RuntimeEvent[]
let finishLogin: () => void
let bus: ReturnType<typeof createSessionEventBus>
let states: AccountStates

const start = () =>
  startAccountStates({
    events: { emit: ev => void sent.push(ev) },
    sessionEvents: bus,
    profileOf: id => (id === "sess_a" ? "a" : undefined),
    listProfiles: async () => profiles,
    loginStatus: async () => login as ProfileAuthStatus,
    loginFingerprint: async () => {
      if (unreadable) throw new Error("keychain locked")
      return fingerprint
    },
    onLoginFinished: l => ((finishLogin = l), () => {}),
    health: { list: async () => spent },
  })

beforeEach(async () => {
  vi.useFakeTimers({ now: T0 })
  profiles = [profile("a")]
  login = { state: "ok", expiresAt: "2026-12-15T10:00:00.000Z", parent: { source: "codex", loggedIn: true } }
  fingerprint = "one"
  unreadable = false
  spent = []
  sent = []
  bus = createSessionEventBus()
  states = start()
  await vi.advanceTimersByTimeAsync(MIN)
})
afterEach(() => {
  states.dispose()
  vi.useRealTimers()
})

const turnEnd = (over: Partial<SessionTurnEndEvent>) =>
  bus.emit({ type: "session:turn-end", sessionId: "sess_a", awaitingInput: false, ts: "t", ...over })
const later = (ms: number) => vi.advanceTimersByTimeAsync(ms)
const status = async () => (await states.read())[0]

describe("account states", () => {
  it("says nothing of the states found at boot, nor of a state that does not change", async () => {
    await later(60 * MIN)
    expect(sent).toEqual([])
    expect(await status()).toMatchObject({ profileRef: "a", status: "ok", loginExpiresAt: "2026-12-15T10:00:00.000Z" })
  })

  it("a login that ends, goes missing and comes back is announced once each", async () => {
    login = { state: "expired", expiresAt: null, parent: { source: "codex", loggedIn: false } }
    await later(10 * MIN)
    login = { state: "ok", expiresAt: null, parent: { source: "codex", loggedIn: true } }
    finishLogin()
    await later(3_000)
    expect(sent).toEqual([
      expect.objectContaining({ type: "account.state", profileRef: "a", previous: "ok", status: "login_required", loginProblem: "missing" }),
      expect.objectContaining({ previous: "login_required", status: "ok" }),
    ])
  })

  it("a spent account is announced at the failed turn, without the provider's words, and again when it returns", async () => {
    const until = new Date(T0 + 5 * MIN).toISOString()
    const view: AccountHealthView = { profileRef: "a", state: "exhausted", until, untilBasis: "observed", reason: "usage limit reached for someone", since: until, strikes: 1, remainingMs: 1 }
    spent = [view]
    turnEnd({ reason: "error", error: "usage limit reached (5-hour, resets in 5m)" })
    await later(3_000)
    expect(sent).toEqual([expect.objectContaining({ status: "exhausted", until, untilBasis: "observed" })])
    expect(JSON.stringify(sent)).not.toContain("someone")
    expect(await status()).toMatchObject({ reason: "usage limit reached for someone" })
    spent = [{ ...view, state: "probing", remainingMs: 0 }]
    await later(5 * MIN)
    expect(sent.at(-1)).toMatchObject({ previous: "exhausted", status: "probing" })
  })

  it("a login the provider refuses needs a person, until another login is stored or a turn works", async () => {
    turnEnd({ reason: "error", error: "401 unauthorized" })
    await later(3_000)
    expect(sent.at(-1)).toMatchObject({ status: "login_required", loginProblem: "rejected" })
    fingerprint = "two"
    expect(await status()).toMatchObject({ status: "ok" })

    turnEnd({ reason: "error", error: "401 unauthorized" })
    await later(3_000)
    expect(await status()).toMatchObject({ loginProblem: "rejected" })
    turnEnd({ reason: "completed" })
    expect(await status()).toMatchObject({ status: "ok" })
  })

  it("the refused login is the one stored when the turn failed: its replacement is never called refused", async () => {
    // Replaced before the first look at it.
    turnEnd({ reason: "error", error: "401 unauthorized" })
    await later(0)
    fingerprint = "two"
    await later(3_000)
    expect(await status()).toMatchObject({ status: "ok" })
    expect(sent).toEqual([])

    // Expired when the turn failed, then replaced.
    login = { state: "expired", expiresAt: null, parent: { source: "codex", loggedIn: true } }
    turnEnd({ reason: "error", error: "401 unauthorized" })
    await later(3_000)
    expect(sent.at(-1)).toMatchObject({ status: "login_required", loginProblem: "expired" })
    login = { state: "ok", expiresAt: null }
    fingerprint = "three"
    finishLogin()
    await later(3_000)
    expect(sent.at(-1)).toMatchObject({ previous: "login_required", status: "ok" })
    expect(sent).toHaveLength(2)
  })

  it("a login that could not be read when it was refused stays refused until it changes", async () => {
    unreadable = true
    turnEnd({ reason: "error", error: "401 unauthorized" })
    await later(3_000)
    expect(await status()).toMatchObject({ status: "login_required", loginProblem: "rejected" })
    unreadable = false
    expect(await status()).toMatchObject({ status: "login_required", loginProblem: "rejected" })
    fingerprint = "two"
    expect(await status()).toMatchObject({ status: "ok" })
  })

  it("a turn that fails before the first check is announced", async () => {
    states.dispose()
    sent = []
    states = start()
    turnEnd({ reason: "error", error: "401 unauthorized" })
    await later(3_000)
    expect(sent).toEqual([expect.objectContaining({ previous: "unknown", status: "login_required", loginProblem: "rejected" })])
    await later(30 * MIN)
    expect(sent).toHaveLength(1)
  })

  it("an unreadable login is unknown until a real turn works; an empty or interrupted turn proves nothing", async () => {
    login = { state: "unknown", expiresAt: null }
    expect(await status()).toMatchObject({ status: "unknown" })
    turnEnd({ reason: "completed", empty: true })
    turnEnd({ reason: "cancelled", interrupted: true })
    expect(await status()).toMatchObject({ status: "unknown" })
    turnEnd({ reason: "completed" })
    expect(await status()).toMatchObject({ status: "ok" })
  })

  it("a disabled profile is left out, a new one is not announced, and nothing is sent once stopped", async () => {
    profiles = [profile("a", { disabled: true }), profile("b")]
    await later(10 * MIN)
    expect((await states.read()).map(s => s.profileRef)).toEqual(["b"])
    expect(sent).toEqual([])
    states.dispose()
    login = { state: "expired", parent: { source: "codex", loggedIn: true } }
    await later(60 * MIN)
    expect(sent).toEqual([])
  })
})
