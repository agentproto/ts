/**
 * One announcement per change of account state, from fake logins, a fake health
 * list and a fake clock.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { registerReauthAdapter, unregisterReauthAdapter, type AuthProfile, type ParentAccountInfo, type ProfileAuthStatus } from "@agentproto/auth"
import type { AccountHealthView } from "@agentproto/accounts"
import type { RuntimeEvent } from "../../events.js"
import { createSessionEventBus, type SessionTurnEndEvent } from "../../sessions/event-bus.js"
import { isLoginRefused, sessionAccount, startAccountStates, type AccountStates, type AccountStatesDeps, type StoredLogin } from "../account-state.js"

const T0 = Date.parse("2026-11-15T10:00:00Z")
const MIN = 60_000
const profile = (id: string, over: Partial<AuthProfile> = {}): AuthProfile => ({ id, endpoint: "openai", method: "oauth-bearer", source: "codex", ...over })

let profiles: AuthProfile[]
let login: Partial<ProfileAuthStatus>
let fingerprint: string
let accountId: string | undefined
let renews: boolean
let copied: boolean
let reads: number
let unreadable: boolean
let spent: AccountHealthView[]
let sent: RuntimeEvent[]
let finishLogin: () => void
let bus: ReturnType<typeof createSessionEventBus>
let states: AccountStates

const start = (over: Partial<AccountStatesDeps> = {}) =>
  startAccountStates({
    events: { emit: ev => void sent.push(ev) },
    sessionEvents: bus,
    accountOf: id => (id.startsWith("sess_a") ? { profileRef: "a", copied } : undefined),
    listProfiles: async () => profiles,
    loginStatus: async () => login as ProfileAuthStatus,
    storedLogin: async (): Promise<StoredLogin> => {
      reads++
      if (unreadable) throw new Error("keychain locked")
      return { account: accountId ?? fingerprint, login: fingerprint, renews }
    },
    onLoginFinished: l => ((finishLogin = l), () => {}),
    health: { list: async () => spent },
    ...over,
  })

beforeEach(async () => {
  vi.useFakeTimers({ now: T0 })
  profiles = [profile("a")]
  login = { state: "ok", expiresAt: "2026-12-15T10:00:00.000Z", parent: { source: "codex", loggedIn: true } }
  fingerprint = "one"
  unreadable = false
  accountId = undefined
  renews = true
  copied = false
  reads = 0
  spent = []
  sent = []
  bus = createSessionEventBus()
  states = start()
  spawned()
  await vi.advanceTimersByTimeAsync(MIN)
})
afterEach(() => {
  states.dispose()
  vi.useRealTimers()
})

const turnEnd = (over: Partial<SessionTurnEndEvent>) =>
  bus.emit({ type: "session:turn-end", sessionId: "sess_a", awaitingInput: false, ts: "t", ...over })
const spawned = (sessionId = "sess_a") => bus.emit({ type: "session:spawned", sessionId, depth: 0, ts: "t" })
const refuse = (sessionId = "sess_a") => turnEnd({ sessionId, reason: "error", error: "401 unauthorized" })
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
    refuse()
    await later(3_000)
    expect(sent.at(-1)).toMatchObject({ status: "login_required", loginProblem: "rejected" })
    fingerprint = "two"
    expect(await status()).toMatchObject({ status: "ok" })

    spawned("sess_a2")
    refuse("sess_a2")
    await later(3_000)
    expect(await status()).toMatchObject({ loginProblem: "rejected" })
    turnEnd({ sessionId: "sess_a2", reason: "completed" })
    await later(0)
    expect(await status()).toMatchObject({ status: "ok" })
  })

  it("a session that holds a copy says nothing of a login that renews itself", async () => {
    // The copy ended; the login was renewed, and another session just worked.
    copied = true
    spawned("sess_a_box")
    refuse("sess_a_box")
    await later(3_000)
    expect(await status()).toMatchObject({ status: "ok" })
    fingerprint = "renewed"
    refuse("sess_a_box")
    await later(5 * 60 * MIN)
    expect(sent).toEqual([])
  })

  it("a copy of a key that nothing renews is the key itself", async () => {
    copied = true
    renews = false
    spawned()
    refuse()
    await later(3_000)
    expect(sent).toEqual([expect.objectContaining({ loginProblem: "rejected" })])
  })

  it("an older process that fails after a new login does not make the new one refused", async () => {
    refuse()
    await later(3_000)
    fingerprint = "two"
    finishLogin()
    await later(3_000)
    refuse()
    await later(60 * MIN)
    expect(sent.map(e => (e as { status?: string }).status)).toEqual(["login_required", "ok"])
  })

  it("a session whose start was not seen, or whose login could not be read then, accuses no login", async () => {
    refuse("sess_a_unseen")
    unreadable = true
    spawned("sess_a_blind")
    await later(0)
    unreadable = false
    refuse("sess_a_blind")
    await later(3_000)
    expect(sent).toEqual([])
  })

  it("two profiles on the same login are refused together", async () => {
    profiles = [profile("a"), profile("b")]
    refuse()
    await later(3_000)
    expect((await states.read()).map(s => s.loginProblem)).toEqual(["rejected", "rejected"])
  })

  it("a turn that fails before the first check is announced once; a profile added later is not", async () => {
    states.dispose()
    sent = []
    states = start()
    spawned()
    refuse()
    await later(3_000)
    expect(sent).toEqual([expect.objectContaining({ previous: "unknown", status: "login_required", loginProblem: "rejected" })])
    // Gone from the list, then back with the same problem: nothing remembers the early failure.
    profiles = []
    await later(10 * MIN)
    profiles = [profile("a")]
    await later(30 * MIN)
    expect(sent).toHaveLength(1)
  })

  it("a profile that first appears already spent or logged out is announced once, from unknown", async () => {
    login = { state: "expired", expiresAt: null, parent: { source: "codex", loggedIn: false } }
    profiles = [profile("a"), profile("b")]
    await later(10 * MIN)
    expect(sent).toEqual([
      expect.objectContaining({ profileRef: "a", previous: "ok", status: "login_required" }),
      expect.objectContaining({ profileRef: "b", previous: "unknown", status: "login_required", loginProblem: "missing" }),
    ])
    await later(60 * MIN)
    expect(sent).toHaveLength(2)
  })

  it("a profile that first appears spent is announced once, and its return is announced too", async () => {
    const until = new Date(T0 + 40 * MIN).toISOString()
    spent = [{ profileRef: "b", state: "exhausted", until, untilBasis: "observed", reason: "limit", since: until, strikes: 1, remainingMs: 1 }]
    profiles = [profile("a"), profile("b")]
    await later(10 * MIN)
    expect(sent).toEqual([expect.objectContaining({ profileRef: "b", previous: "unknown", status: "exhausted" })])
    spent = []
    await later(40 * MIN)
    expect(sent.map(e => (e as { status?: string }).status)).toEqual(["exhausted", "ok"])
  })

  it("a restart announces nothing for a profile that is already in a bad state", async () => {
    states.dispose()
    sent = []
    login = { state: "expired", expiresAt: null, parent: { source: "codex", loggedIn: false } }
    states = start()
    await later(10 * MIN)
    await later(60 * MIN)
    expect(sent).toEqual([])
  })

  describe("across a restart", () => {
    const memoryStore = (initial?: Record<string, { status: string; loginProblem?: string }>) => {
      let saved = initial
      return {
        load: async () => saved,
        save: async (v: Record<string, { status: string; loginProblem?: string }>) => void (saved = v),
        get saved() {
          return saved
        },
      }
    }
    const restart = async (store: ReturnType<typeof memoryStore>) => {
      states.dispose()
      sent = []
      states = start({ store })
      await later(MIN)
    }
    const lost = () => {
      login = { state: "expired", expiresAt: null, parent: { source: "codex", loggedIn: false } }
    }

    it("announces an account that went bad while the daemon was stopped, once", async () => {
      lost()
      await restart(memoryStore({ a: { status: "ok" } }))
      expect(sent).toEqual([expect.objectContaining({ profileRef: "a", previous: "ok", status: "login_required", loginProblem: "missing" })])
      await later(60 * MIN)
      expect(sent).toHaveLength(1)
    })

    it("says nothing when the stored state is the one found, or when nothing was stored", async () => {
      await restart(memoryStore({ a: { status: "ok" } }))
      expect(sent).toEqual([])
      lost()
      await restart(memoryStore({ a: { status: "login_required", loginProblem: "missing" } }))
      expect(sent).toEqual([])
      await restart(memoryStore())
      expect(sent).toEqual([])
    })

    it("keeps what it announced, so the next run repeats nothing", async () => {
      const store = memoryStore({ a: { status: "ok" } })
      lost()
      await restart(store)
      expect(sent).toHaveLength(1)
      expect(store.saved).toEqual({ a: { status: "login_required", loginProblem: "missing" } })
      await restart(store)
      expect(sent).toEqual([])
    })

    it("a store that throws at once, not through a promise, never stops the checks", async () => {
      lost()
      const throwing = {
        load: () => {
          throw new Error("sync")
        },
        save: () => {
          throw new Error("sync")
        },
      }
      await restart(throwing as never)
      expect(sent).toEqual([])
      expect((await status())?.status).toBe("login_required")
    })

    it("a write that failed is tried again at the next check", async () => {
      let fail = true
      const saves: unknown[] = []
      const store = {
        load: async () => ({ a: { status: "ok" } }),
        save: async (v: unknown) => {
          if (fail) throw new Error("disk")
          saves.push(v)
        },
      }
      lost()
      await restart(store as never)
      expect(saves).toEqual([])
      fail = false
      await later(11 * MIN)
      expect(saves).toEqual([{ a: { status: "login_required", loginProblem: "missing" } }])
    })

    it("a store that cannot be read or written never stops the checks", async () => {
      lost()
      await restart({ load: async () => Promise.reject(new Error("disk")), save: async () => Promise.reject(new Error("disk")) } as never)
      expect(sent).toEqual([])
      expect((await status())?.status).toBe("login_required")
    })
  })

  it("a proof is worth what it was given for: another login, or one that cannot be read, is unknown again", async () => {
    login = { state: "unknown", expiresAt: null }
    expect(await status()).toMatchObject({ status: "unknown" })
    turnEnd({ reason: "completed", empty: true })
    // As the daemon sends it: the reason alone does not say it was cut.
    turnEnd({ reason: "completed", interrupted: true })
    turnEnd({ reason: "cancelled" })
    await later(0)
    expect(await status()).toMatchObject({ status: "unknown" })
    turnEnd({ reason: "completed" })
    await later(0)
    expect(await status()).toMatchObject({ status: "ok" })
    unreadable = true
    expect(await status()).toMatchObject({ status: "unknown" })
    unreadable = false
    fingerprint = "two"
    expect(await status()).toMatchObject({ status: "unknown" })
  })

  it("a renewed login keeps its proof when the account is known to be the same", async () => {
    login = { state: "unknown", expiresAt: null }
    accountId = "acct"
    spawned()
    turnEnd({ reason: "completed" })
    await later(0)
    fingerprint = "renewed"
    expect(await status()).toMatchObject({ status: "ok" })
  })

  it("no login is stored, but the program works with an access of its own", async () => {
    login = { state: "expired", expiresAt: null, parent: { source: "codex", loggedIn: false } }
    expect(await status()).toMatchObject({ loginProblem: "missing" })
    turnEnd({ reason: "completed" })
    await later(0)
    expect(await status()).toMatchObject({ status: "ok" })
  })

  it("a login that ends soon is not read again at every turn", async () => {
    login = { state: "expiring", expiresAt: "2026-11-15T11:00:00.000Z" }
    await later(10 * MIN)
    turnEnd({ reason: "completed" })
    await later(0)
    reads = 0
    for (let i = 0; i < 20; i++) {
      turnEnd({ reason: "completed" })
      await later(5_000)
    }
    expect(reads).toBe(0)
  })

  it("a read that never ends gives unknown, and does not stop the checks", async () => {
    states.dispose()
    let stuck = true
    states = start({ loginStatus: () => (stuck ? new Promise(() => {}) : Promise.resolve(login as ProfileAuthStatus)) })
    await later(2 * MIN)
    expect(sent).toEqual([])
    stuck = false
    await later(10 * MIN)
    expect(sent).toEqual([expect.objectContaining({ previous: "unknown", status: "ok" })])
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

describe("sessionAccount", () => {
  const own = { profileRef: "a", endpoint: "openai", method: "oauth-bearer", ownLogin: true } as const
  it("only an unconfined session of this machine, on the login itself, holds no copy", () => {
    expect(sessionAccount({ accessProfile: own })).toEqual({ profileRef: "a", copied: false })
    expect(sessionAccount({ accessProfile: own, commandSandbox: "off" })?.copied).toBe(false)
    expect(sessionAccount({ accessProfile: own, commandSandbox: "workspace" })?.copied).toBe(true)
    expect(sessionAccount({ accessProfile: own, remote: true })?.copied).toBe(true)
    expect(sessionAccount({ accessProfile: own, sandboxId: "box" })?.copied).toBe(true)
    expect(sessionAccount({ accessProfile: { ...own, ownLogin: undefined } })?.copied).toBe(true)
    expect(sessionAccount({ accessProfile: { ...own, ownLogin: false } })).toBeUndefined()
    expect(sessionAccount({})).toBeUndefined()
  })
})

describe("isLoginRefused", () => {
  it.each([
    "401 unauthorized",
    "HTTP 401: OAuth token has expired",
    "403 forbidden: OAuth token has been revoked",
    "authentication_error: invalid x-api-key",
  ])("yes: %s", error => expect(isLoginRefused(error)).toBe(true))
  it.each([
    "EACCES: permission denied, open '/x'",
    "403 forbidden: model not available in your region",
    "429 too many requests",
    undefined,
  ])("no: %s", error => expect(isLoginRefused(error)).toBe(false))
})

/** The module on real adapters, with fake documents: what is stored decides. */
describe("on a real login adapter", () => {
  let raw: () => Promise<unknown>
  const info = async (): Promise<ParentAccountInfo> => {
    try {
      return { loggedIn: true, fingerprint: String(await raw()) }
    } catch {
      return { loggedIn: false, occupied: true, undetermined: true }
    }
  }
  const real = () => {
    states.dispose()
    states = start({ loginStatus: undefined, storedLogin: undefined })
  }
  beforeEach(() => {
    raw = async () => "t1"
    registerReauthAdapter({
      source: "fake-login",
      displayName: "Fake",
      inspect: info,
      plan: () => ({ kind: "manual", steps: [] }) as never,
      verify: async () => ({ status: "verified", checked: [], notChecked: [], problems: [], sideEffects: [] }),
    })
    profiles = [profile("a", { source: "fake-login" })]
    real()
  })
  afterEach(() => void unregisterReauthAdapter("fake-login"))

  it("a refused login is rejected; unreadable it is unknown, never missing or refused", async () => {
    spawned()
    refuse()
    await later(3_000)
    expect(await status()).toMatchObject({ loginProblem: "rejected" })
    raw = async () => Promise.reject(new Error("locked"))
    expect(await status()).toEqual({ profileRef: "a", status: "unknown" })
    // Started while unreadable: nothing to accuse, nor to prove.
    spawned("sess_a2")
    turnEnd({ sessionId: "sess_a2", reason: "completed" })
    await later(0)
    expect(await status()).toEqual({ profileRef: "a", status: "unknown" })
  })

  it("a sub-account that is refused does not accuse the others of the same login", async () => {
    profiles = [
      profile("a", { source: "fake-login", subaccount: { kind: "org", id: "o1" } }),
      profile("b", { source: "fake-login", subaccount: { kind: "org", id: "o2" } }),
    ]
    spawned()
    refuse()
    await later(3_000)
    expect((await states.read()).map(s => s.loginProblem)).toEqual(["rejected", undefined])
  })
})
