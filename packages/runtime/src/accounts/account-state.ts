/**
 * The single state of each account (`@agentproto/accounts` `accountState`), and
 * its announcement: one `account.state` runtime event when it changes.
 *
 * Read from what is already recorded: the login behind the profile (its
 * vendor's store, through `profileAuthStatus`) and the health file. This module
 * only adds, in memory, what real turns said: a login the provider refused
 * (`rejected`) or an account it accepted. It never blocks a spawn.
 *
 * A turn speaks for the login its session was started with, which may no longer
 * be the stored one: a login renews itself, a person logs in again, a sandbox
 * holds a copy. So a refusal counts against a login, never against a profile.
 */
import { createHash } from "node:crypto"
import {
  findReauthAdapter,
  KeychainStore,
  listAuthProfiles,
  loginOperations,
  profileAuthStatus,
  type AuthProfile,
  type ProfileAuthStatus, profileSlot } from "@agentproto/auth"
import { accountState, accountStateChanged, type AccountLogin, type AccountState } from "@agentproto/accounts"
import type { RuntimeEvents } from "../events.js"
import { classifyTurnError, NON_CLEAN_REASONS } from "../lifecycle/turn-retry.js"
import type { SessionDescriptor } from "../sessions/descriptor.js"
import type { SessionEventBus } from "../sessions/event-bus.js"
import type { AccountStateStore, AnnouncedState } from "./account-state-store.js"
export { createAccountStateStore } from "./account-state-store.js"
import { createAccountHealthStore, type AccountHealthStore } from "./health.js"

const CHECK_EVERY_MS = 10 * 60_000
/** Not in the way of the boot. */
const FIRST_CHECK_MS = 30_000
/** Lets the health write of the same turn land first. */
const SETTLE_MS = 2_000
/** Above the delays of the reads themselves: one that never ends must not stop the checks. */
const READ_TIMEOUT_MS = 60_000

/** The account a session bills. */
export interface SessionAccount {
  profileRef: string
  /** It was handed a copy of the login, which nothing renews there. */
  copied: boolean
}

/** What is stored for a profile. Digests only. */
export interface StoredLogin {
  /** The same for as long as the account is the same, when that is known. */
  account: string
  /** This very login: changes when it is renewed or replaced. Absent when none is stored. */
  login?: string
  /** Its program renews it, so a copy can end while the login is fine. */
  renews: boolean
}

export interface AccountStatesDeps {
  events: Pick<RuntimeEvents, "emit">
  sessionEvents: Pick<SessionEventBus, "on">
  accountOf: (sessionId: string) => SessionAccount | undefined
  listProfiles?: () => Promise<AuthProfile[]>
  loginStatus?: (profile: AuthProfile) => Promise<ProfileAuthStatus>
  /** Throws when what is stored could not be read. */
  storedLogin?: (profile: AuthProfile) => Promise<StoredLogin>
  onLoginFinished?: (listener: () => void) => () => void
  health?: Pick<AccountHealthStore, "list">
  /** Keeps the last announced states across runs, so a change made while the daemon was stopped is announced. */
  store?: AccountStateStore
  now?: () => number
}

export interface AccountStates {
  /** The state of every enabled profile, now. */
  read(): Promise<AccountState[]>
  dispose(): void
}

export function sessionAccount(
  desc: Pick<SessionDescriptor, "accessProfile" | "remote" | "sandboxId" | "commandSandbox"> | undefined,
): SessionAccount | undefined {
  // On a login of its own, the CLI says nothing of the profile's.
  if (!desc?.accessProfile || desc.accessProfile.ownLogin === false) return undefined
  const confined = desc.commandSandbox !== undefined && desc.commandSandbox !== "off"
  return {
    profileRef: desc.accessProfile.profileRef,
    copied: desc.accessProfile.ownLogin !== true || desc.remote === true || desc.sandboxId !== undefined || confined,
  }
}

/** The provider refused who is asking. Narrower than the retry class `auth`: a
 *  file without permission or a model closed to a region says nothing of the login. */
export function isLoginRefused(error: string | undefined): boolean {
  return (
    classifyTurnError(error) === "auth" &&
    /\b401\b|\bunauthori[sz]ed\b|\bauthentication[ _](?:failed|error|required)\b|\binvalid[ _-]?(?:api[ _-]?key|x-api-key|token|credentials?)\b|\b(?:token|key|session)\b.{0,20}\b(?:expired|revoked)\b/i.test(error ?? "")
  )
}

const digest = (secret: string) => createHash("sha256").update(secret).digest("hex").slice(0, 16)

async function readStoredLogin(profile: AuthProfile): Promise<StoredLogin> {
  const adapter = findReauthAdapter(profile.source)
  // A sub-account can be refused while the login it belongs to is fine.
  const scope = `${adapter?.source ?? profile.source ?? profile.endpoint}|${profile.subaccount?.id ?? ""}|`
  if (adapter) {
    const info = await adapter.inspect({ source: adapter.source, profile })
    if (info.undetermined) throw new Error("stored login unreadable")
    const login = info.fingerprint !== undefined ? { login: scope + info.fingerprint } : {}
    return { account: scope + (info.id ?? info.fingerprint ?? ""), ...login, renews: true }
  }
  if (profile.credentialRef === undefined) return { account: scope, renews: false }
  const key = (await new KeychainStore().read(profileSlot(profile.credentialRef)))?.value
  // The store answers the same for a missing key and one it could not read.
  if (key === undefined) throw new Error("stored key unreadable")
  return { account: scope + digest(key), login: scope + digest(key), renews: false }
}

/** `undefined` when it fails or does not end. */
function settled<T>(read: Promise<T>): Promise<T | undefined> {
  return new Promise(resolve => {
    const timer = setTimeout(() => resolve(undefined), READ_TIMEOUT_MS)
    timer.unref()
    read.then(resolve, () => resolve(undefined)).finally(() => clearTimeout(timer))
  })
}

export function startAccountStates(deps: AccountStatesDeps): AccountStates {
  const now = deps.now ?? Date.now
  const health = deps.health ?? createAccountHealthStore()
  const listProfiles = deps.listProfiles ?? (async () => listAuthProfiles())
  const loginStatus = deps.loginStatus ?? (p => profileAuthStatus(p))
  const storedLogin = deps.storedLogin ?? readStoredLogin
  const onLoginFinished = deps.onLoginFinished ?? (l => loginOperations.onFinished(l))

  /** What was stored when the process of a session started. */
  const startedWith = new Map<string, { profileRef: string; stored: Promise<StoredLogin | undefined> }>()
  /** Logins the provider refused (`StoredLogin.login`), whichever profile used them. */
  const refused = new Set<string>()
  /** By profile, the account (`StoredLogin.account`) its last good turn used. */
  const accepted = new Map<string, string>()
  let known: Map<string, AccountState> | undefined
  /** The states announced by the previous run, read once; they stand in for `known` at the first check. */
  let stored: Map<string, AccountState> | undefined
  let storedRead = false
  let lastSaved = ""
  /** Accounts a turn failed on before the first check: a problem found there is news. */
  const failedEarly = new Set<string>()
  /** Every profile this process has read, so one that comes back is not new. */
  const seen = new Set<string>()
  let disposed = false
  let timer: NodeJS.Timeout | undefined
  let dueAt = Infinity
  let running: Promise<void> | undefined
  let reading: Promise<AccountState[]> | undefined

  async function loginOf(profile: AuthProfile): Promise<AccountLogin> {
    const status = await settled(loginStatus(profile))
    const expiresAt = status?.expiresAt ? { expiresAt: status.expiresAt } : {}
    const current =
      refused.size > 0 || accepted.has(profile.id) ? await settled(storedLogin(profile)) : undefined
    const proven = current !== undefined && accepted.get(profile.id) === current.account
    if (status?.state === "expired") {
      const missing = status.parent?.loggedIn === false
      // Its program works with an access that is not a login (an API key).
      if (missing && proven) return { state: "unknown", proven }
      return { state: missing ? "missing" : "expired", ...expiresAt }
    }
    if (current?.login !== undefined && refused.has(current.login)) return { state: "rejected", ...expiresAt }
    return { state: status?.state ?? "unknown", ...expiresAt, ...(proven ? { proven } : {}) }
  }

  function sessionStarted(sessionId: string): void {
    const profileRef = deps.accountOf(sessionId)?.profileRef
    if (profileRef === undefined) return
    const read = async () => {
      const profile = (await listProfiles()).find(p => p.id === profileRef)
      if (!profile) throw new Error("no such profile")
      return storedLogin(profile)
    }
    startedWith.set(sessionId, { profileRef, stored: settled(read()) })
  }

  /** What the session was started with, unless it bills another account since. */
  async function loginOfSession(sessionId: string, account: SessionAccount): Promise<StoredLogin | undefined> {
    const start = startedWith.get(sessionId)
    return start?.profileRef === account.profileRef ? start.stored : undefined
  }

  async function readAll(): Promise<AccountState[]> {
    const profiles = (await listProfiles()).filter(p => !p.disabled)
    const views = new Map((await health.list()).map(v => [v.profileRef, v]))
    const states: AccountState[] = []
    // One after the other: profiles of one parent share its cached lookups.
    for (const p of profiles) {
      const view = views.get(p.id)
      states.push(accountState(p.id, { login: await loginOf(p), ...(view ? { health: view } : {}) }))
    }
    return states
  }

  /** Callers that ask at the same time share one read. */
  function read(): Promise<AccountState[]> {
    return (reading ??= readAll().finally(() => (reading = undefined)))
  }

  async function check(): Promise<void> {
    // Its own read: one already under way may predate what it was called for.
    const states = await readAll()
    if (disposed) return
    if (!storedRead) {
      storedRead = true
      // `async` so a store that throws before returning a promise is caught too.
      const previous = deps.store ? await (async () => deps.store!.load())().catch(() => undefined) : undefined
      if (disposed) return
      if (previous) {
        stored = new Map(Object.entries(previous).map(([profileRef, v]) => [profileRef, { profileRef, ...v } as AccountState]))
        lastSaved = JSON.stringify(previous)
        for (const ref of stored.keys()) seen.add(ref)
      }
    }
    const baseline = known ?? stored
    for (const s of states) {
      // The first round only records a baseline, so a restart does not repeat what was announced. A
      // profile that shows up after it, already spent or logged out, is announced once, from "unknown".
      const bad = s.status === "exhausted" || s.status === "login_required"
      const before: AccountState | undefined =
        baseline?.get(s.profileRef) ?? ((failedEarly.has(s.profileRef) || (baseline !== undefined && !seen.has(s.profileRef))) && bad ? { profileRef: s.profileRef, status: "unknown" } : undefined)
      if (!before || !accountStateChanged(before, s)) continue
      // `reason` stays out: it quotes the provider. `account_health_list` has it.
      const { reason: _reason, ...shown } = s
      deps.events.emit({ type: "account.state", at: new Date(now()).toISOString(), previous: before.status, ...shown })
    }
    known = new Map(states.map(s => [s.profileRef, s]))
    for (const s of states) seen.add(s.profileRef)
    if (deps.store) {
      const now = Object.fromEntries(
        states.map(s => [s.profileRef, { status: s.status, ...(s.loginProblem !== undefined ? { loginProblem: s.loginProblem } : {}) } satisfies AnnouncedState]),
      )
      const text = JSON.stringify(now)
      if (text !== lastSaved) {
        // Remembered only once written, so a failed write is tried again at the next check.
        const written = await (async () => deps.store!.save(now))().then(() => true, () => false)
        if (written) lastSaved = text
      }
    }
    failedEarly.clear()
    // A spent account is announced when it returns, not at the next round.
    const returns = states.filter(s => s.status === "exhausted" && s.until).map(s => Date.parse(s.until!) - now() + 1_000)
    schedule(Math.min(CHECK_EVERY_MS, ...returns.filter(Number.isFinite)))
  }

  /** Check in `ms`, or sooner when a check is already due before that. */
  function schedule(ms: number): void {
    const at = now() + Math.max(ms, 0)
    if (disposed || at >= dueAt) return
    clearTimeout(timer)
    dueAt = at
    timer = setTimeout(() => {
      dueAt = Infinity
      running = (running ?? Promise.resolve()).then(check).catch(() => schedule(CHECK_EVERY_MS))
    }, Math.max(ms, 0))
    timer.unref()
  }

  const off = [
    deps.sessionEvents.on("session:spawned", ev => sessionStarted(ev.sessionId)),
    deps.sessionEvents.on("session:resumed", ev => sessionStarted(ev.sessionId)),
    deps.sessionEvents.on("session:exited", ev => void startedWith.delete(ev.sessionId)),
    deps.sessionEvents.on("session:turn-end", async ev => {
      const account = deps.accountOf(ev.sessionId)
      if (account === undefined || ev.interrupted) return
      const ref = account.profileRef
      if (ev.reason === "error" || ev.error !== undefined) {
        const authRefused = isLoginRefused(ev.error)
        if (!authRefused && classifyTurnError(ev.error) !== "usage-limit") return
        if (!known) failedEarly.add(ref)
        if (authRefused) {
          const used = await loginOfSession(ev.sessionId, account)
          // A copy may only have ended while the login behind it was renewed.
          if (used?.login !== undefined && !(used.renews && account.copied)) {
            refused.add(used.login)
            if (accepted.get(ref) === used.account) accepted.delete(ref)
          }
        }
        schedule(SETTLE_MS)
      } else if (!ev.empty && !NON_CLEAN_REASONS.has(ev.reason ?? "")) {
        const used = await loginOfSession(ev.sessionId, account)
        if (!used) return
        if (used.login !== undefined) refused.delete(used.login)
        accepted.set(ref, used.account)
        const status = known?.get(ref)?.status
        if (status !== "ok" && status !== "expiring") schedule(SETTLE_MS)
      }
    }),
    onLoginFinished(() => schedule(SETTLE_MS)),
  ]
  schedule(FIRST_CHECK_MS)

  return {
    read,
    dispose() {
      disposed = true
      clearTimeout(timer)
      for (const f of off) f()
    },
  }
}
