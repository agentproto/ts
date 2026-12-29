/**
 * The single state of each account (`@agentproto/accounts` `accountState`), and
 * its announcement: one `account.state` runtime event when it changes.
 *
 * Read from what is already recorded: the login behind the profile (its
 * vendor's store, through `profileAuthStatus`) and the health file. This module
 * only adds, in memory, what the last real turn on the account said: refused by
 * the provider (`rejected`) or accepted. It never blocks a spawn.
 */
import {
  findReauthAdapter,
  listAuthProfiles,
  loginOperations,
  profileAuthStatus,
  type AuthProfile,
  type ProfileAuthStatus,
} from "@agentproto/auth"
import { accountState, accountStateChanged, type AccountLogin, type AccountState } from "@agentproto/accounts"
import type { RuntimeEvents } from "../events.js"
import { classifyTurnError, NON_CLEAN_REASONS } from "../lifecycle/turn-retry.js"
import type { SessionEventBus } from "../sessions/event-bus.js"
import { createAccountHealthStore, type AccountHealthStore } from "./health.js"

const CHECK_EVERY_MS = 10 * 60_000
/** Not in the way of the boot. */
const FIRST_CHECK_MS = 30_000
/** Lets the health write of the same turn land first. */
const SETTLE_MS = 2_000

export interface AccountStatesDeps {
  events: Pick<RuntimeEvents, "emit">
  sessionEvents: Pick<SessionEventBus, "on">
  /** The profile a session bills. */
  profileOf: (sessionId: string) => string | undefined
  listProfiles?: () => Promise<AuthProfile[]>
  loginStatus?: (profile: AuthProfile) => Promise<ProfileAuthStatus>
  /** Digest of the stored login, to notice that it was replaced. Undefined when
   *  none is stored; throws when that could not be read. */
  loginFingerprint?: (profile: AuthProfile) => Promise<string | undefined>
  onLoginFinished?: (listener: () => void) => () => void
  health?: Pick<AccountHealthStore, "list">
  now?: () => number
}

export interface AccountStates {
  /** The state of every enabled profile, now. */
  read(): Promise<AccountState[]>
  dispose(): void
}

/** What was stored at some moment; undefined when that could not be read. */
type Stored = { fingerprint: string | undefined } | undefined
/** `refused`: the login the provider refused, read when it did. */
type LastTurn = { accepted: true } | { accepted: false; refused: Promise<Stored> }

export function startAccountStates(deps: AccountStatesDeps): AccountStates {
  const now = deps.now ?? Date.now
  const health = deps.health ?? createAccountHealthStore()
  const listProfiles = deps.listProfiles ?? (async () => listAuthProfiles())
  const loginStatus = deps.loginStatus ?? (p => profileAuthStatus(p))
  const loginFingerprint =
    deps.loginFingerprint ??
    (async p => {
      const adapter = findReauthAdapter(p.source)
      if (!adapter) return undefined
      const info = await adapter.inspect({ source: adapter.source, profile: p })
      if (info.undetermined) throw new Error("stored login unreadable")
      return info.fingerprint
    })
  const onLoginFinished = deps.onLoginFinished ?? (l => loginOperations.onFinished(l))

  const lastTurn = new Map<string, LastTurn>()
  let known: Map<string, AccountState> | undefined
  /** Accounts a turn failed on before the first check: what it finds there is news. */
  const failedEarly = new Set<string>()
  let disposed = false
  let timer: NodeJS.Timeout | undefined
  let dueAt = Infinity
  let running: Promise<void> | undefined

  async function loginOf(profile: AuthProfile): Promise<AccountLogin> {
    const status = await loginStatus(profile).catch(() => undefined)
    const expiresAt = status?.expiresAt ? { expiresAt: status.expiresAt } : {}
    if (status?.state === "expired") return { state: status.parent?.loggedIn === false ? "missing" : "expired", ...expiresAt }
    const turn = lastTurn.get(profile.id)
    if (turn?.accepted === false) {
      const refused = await turn.refused
      const current = await storedLogin(profile)
      if (!refused && current) turn.refused = Promise.resolve(current)
      if (!refused || !current || refused.fingerprint === current.fingerprint) return { state: "rejected", ...expiresAt }
      // Another login is stored since: it has not been tried yet.
      if (lastTurn.get(profile.id) === turn) lastTurn.delete(profile.id)
    }
    return { state: status?.state ?? "unknown", ...expiresAt, ...(turn?.accepted ? { proven: true } : {}) }
  }

  const storedLogin = (profile: AuthProfile): Promise<Stored> =>
    loginFingerprint(profile).then(fingerprint => ({ fingerprint }), () => undefined)

  async function storedLoginOf(ref: string): Promise<Stored> {
    const profile = (await listProfiles().catch(() => [])).find(p => p.id === ref)
    return profile && storedLogin(profile)
  }

  async function read(): Promise<AccountState[]> {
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

  async function check(): Promise<void> {
    const states = await read()
    if (disposed) return
    for (const s of states) {
      const before: AccountState | undefined =
        known?.get(s.profileRef) ?? (failedEarly.has(s.profileRef) ? { profileRef: s.profileRef, status: "unknown" } : undefined)
      if (!before || !accountStateChanged(before, s)) continue
      // `reason` stays out: it quotes the provider. `account_health_list` has it.
      const { reason: _reason, ...shown } = s
      deps.events.emit({ type: "account.state", at: new Date(now()).toISOString(), previous: before.status, ...shown })
    }
    known = new Map(states.map(s => [s.profileRef, s]))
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
    deps.sessionEvents.on("session:turn-end", ev => {
      const ref = deps.profileOf(ev.sessionId)
      if (ref === undefined || ev.interrupted) return
      if (ev.reason === "error" || ev.error !== undefined) {
        const kind = classifyTurnError(ev.error)
        if (kind !== "auth" && kind !== "usage-limit") return
        // Read now: by the next check another login may be stored.
        if (kind === "auth") lastTurn.set(ref, { accepted: false, refused: storedLoginOf(ref) })
        if (!known) failedEarly.add(ref)
        schedule(SETTLE_MS)
      } else if (!ev.empty && !NON_CLEAN_REASONS.has(ev.reason ?? "")) {
        lastTurn.set(ref, { accepted: true })
        if (known?.get(ref)?.status !== "ok") schedule(SETTLE_MS)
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
