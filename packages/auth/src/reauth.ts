/**
 * Re-authentication and expiry (AIP-69 amendment).
 *
 * Vocabulary: a PARENT account (a console login, a Claude login, …) owns zero
 * or more SUB-ACCOUNTS (orgs, workspaces, projects — `AuthProfile.subaccount`).
 * A login belongs to the parent, so re-login is per parent: one `reauth` fixes
 * every sub-account profile under it, and switching sub-account never needs one.
 *
 * This module is the generic seam, like `subaccounts.ts`: the expiry state,
 * the typed "log in again" error, the {@link ReauthAdapter} interface (one
 * small module per credential source) and a process-wide registry. Nothing here
 * names a vendor, reads a token store or spawns a process.
 */

import type { AuthProfile } from "./profile-types.js"
import { SubaccountError } from "./subaccounts.js"

/** Derived from the parent's token expiry. `unknown` = no expiry is recorded
 *  or readable (an API key, a source that does not expose one). */
export type AuthState = "ok" | "expiring" | "expired" | "unknown"

/** A session within this window of its expiry reads `expiring`. */
export const EXPIRING_WINDOW_MS = 24 * 60 * 60 * 1000
/** A session this close to its expiry is already unusable at spawn time. */
export const EXPIRY_SKEW_MS = 60_000

/** Epoch ms in, state out. `undefined`/`null`/non-finite ⇒ `unknown`. */
export function deriveAuthState(
  expiresAtMs: number | null | undefined,
  now: number = Date.now(),
  windowMs: number = EXPIRING_WINDOW_MS,
): AuthState {
  if (typeof expiresAtMs !== "number" || !Number.isFinite(expiresAtMs)) return "unknown"
  const left = expiresAtMs - now
  if (left < EXPIRY_SKEW_MS) return "expired"
  if (left <= windowMs) return "expiring"
  return "ok"
}

/** The command that fixes `target` (a profile id, or a parent/source name). */
export function reauthCommand(target: string): string {
  return `agentproto auth reauth ${/^[\w.:@-]+$/.test(target) ? target : JSON.stringify(target)}`
}

export type ReauthReason =
  /** the parent's session is past its expiry */
  | "expired"
  /** no login for the parent is stored at all */
  | "missing"
  /** the provider rejected the stored session (revoked, or not a member) */
  | "rejected"

/** Machine-readable twin of the "log in again" message. Never carries a token. */
export interface ReauthHint {
  /** The exact command to run. */
  command: string
  /** The profile that needed the login, when the failure was about one. */
  profile?: string
  /** The credential source of the parent account (`opencode-console`, …). */
  source: string
  reason: ReauthReason
  parent?: { id?: string; label?: string; expiredAt?: number }
}

/**
 * A spawn (or any resolution) failed because the parent account's session is
 * expired, missing or rejected. Subclasses may narrow `code`; consumers match on
 * {@link reauthHintOf}, which also works across duplicate package copies.
 */
export class AuthReauthRequiredError extends SubaccountError {
  readonly code: string = "auth_reauth_required"
  constructor(
    readonly reauth: ReauthHint,
    message: string,
  ) {
    super(message)
  }
}

/** Duck-typed: `instanceof` does not hold across two copies of this package. */
export function reauthHintOf(err: unknown): ReauthHint | undefined {
  if (!(err instanceof Error)) return undefined
  const hint = (err as { reauth?: Partial<ReauthHint> }).reauth
  if (
    hint &&
    typeof hint.command === "string" &&
    typeof hint.source === "string" &&
    typeof hint.reason === "string"
  ) {
    return hint as ReauthHint
  }
  return undefined
}

/** What an adapter knows about the parent account behind a profile or source. */
export interface ParentAccountInfo {
  /** Opaque parent account id. Never a token. */
  id?: string
  /** Human label of the parent (its login name). Display only. */
  label?: string
  /** Some login for this parent is stored on this host. */
  loggedIn: boolean
  /** Something is stored where this login lives, even when it is not a login
   *  that can be read (a key, a damaged or closed file). Not to be replaced
   *  without being asked, exactly like a login. */
  occupied?: boolean
  /** With `loggedIn: false`: nothing could say whether a login is stored (a
   *  locked keychain, a vendor CLI that does not answer). Not a missing login. */
  undetermined?: boolean
  /** Session/token expiry, epoch ms. */
  expiresAtMs?: number
  /** The provider's own active/default account, for a provider that has one:
   *  lets a login that moves it be reported and put back. */
  activeAccountId?: string
  /** The provider's own active sub-account (org, workspace, …) alongside
   *  {@link activeAccountId}, when its selection is an account+sub-account
   *  pair. Captured before a login so it can be restored afterwards. */
  activeSubaccountId?: string
  /** One-way digest of the stored session; changes when a login replaces it.
   *  Compared, never displayed. */
  fingerprint?: string
  /** Every login of this provider stored on this host, so a reauth can prove
   *  it left the others alone. */
  logins?: Array<{ id: string; label?: string; fingerprint: string; expiresAtMs?: number }>
  /** The provider's own CLI renews the access token by itself, so an expired
   *  access token is not by itself a reason to log in again: the state reads
   *  `unknown` (the expiry is still reported). */
  selfRefreshing?: boolean
  /** A caveat worth showing next to the data (why no expiry, …). */
  note?: string
}

/** What a reauth runs against: a profile, or a bare parent name. */
export interface ReauthTarget {
  source: string
  profile?: AuthProfile
  /** Codex only, without a profile: the login home to log in to (a workspace
   *  that has no profile yet). A profile's own `codexHome` wins. */
  codexHome?: string
}

/** How the interactive login is run. The login stays interactive: it is run
 *  with inherited stdio, the rest of the flow is automated around it. */
export type ReauthLoginPlan =
  | {
      kind: "command"
      command: string
      args: string[]
      description: string
      /** Extra env for the command (e.g. a per-profile login home). Paths only. */
      env?: Record<string, string>
      /** Directory the command needs to exist, created owner-only when missing. */
      ensureDir?: string
      /** Set ⇒ the login must be made aside. Its env comes on top of `env`. */
      stage?(): Promise<StagedLogin>
    }
  /** The provider's CLI cannot be driven from here: say what to run instead. */
  | { kind: "manual"; instructions: string }

/** What the person has to do now, read from the vendor CLI's own output. */
export interface LoginPrompt {
  /** The provider's own page (https). */
  url: string
  /** The one-time code to type on that page. */
  userCode?: string
  /** The page gives a code to bring back: the operation waits for it
   *  (`LoginOperations.submit`). */
  expectsInput?: true
  /** One sentence for the person. */
  instructions: string
}

export type LoginFailureCode =
  /** the account or workspace does not allow signing in with a device code */
  | "device_code_disabled"
  /** the provider refused the code that was brought back */
  | "code_refused"
  /** another access was stored while this login was waiting, and replacing it was not asked for */
  | "login_exists"
  /** the code was not approved in time */
  | "expired"
  /** the vendor CLI could not reach the provider */
  | "network"
  /** the vendor CLI is not installed or not on PATH */
  | "program_missing"
  /** the vendor CLI stopped for a reason that is not recognised */
  | "login_failed"
  /** the login finished but is not the one that was asked for, or not usable */
  | "verification_failed"

export interface LoginFailure {
  code: LoginFailureCode
  /** Written here, never the vendor CLI's raw output. */
  message: string
}

/** A login made aside, for a vendor CLI that drops the stored login when it
 *  starts. Nothing the person has is touched before `install`. */
export interface StagedLogin {
  /** The same target, reading the login made aside. */
  target: ReauthTarget
  /** Makes the vendor CLI write there. Paths only. */
  env: Record<string, string>
  /** Puts the login in place in one step. Without `replace`, fails when
   *  something is stored there by then. Returns what is worth saying. */
  install(opts: { replace: boolean }): Promise<string[]>
  /** Removes what was made aside. Safe to call after `install`. */
  discard(): Promise<void>
}

/** A login the vendor CLI can do without a terminal or a local browser. */
export interface HeadlessLoginPlan {
  command: string
  args: string[]
  /** Paths only, as in {@link ReauthLoginPlan}. */
  env?: Record<string, string>
  ensureDir?: string
  description: string
  /** Set ⇒ the login must be made aside. Its env comes on top of `env`. */
  stage?(): Promise<StagedLogin>
  /** How long the provider keeps the prompt valid. */
  lifetimeMs: number
  /** Reads the prompt out of everything printed so far (escape codes removed). */
  readPrompt(output: string): LoginPrompt | undefined
  /** Names a known failure. Undefined ⇒ `login_failed`. */
  readFailure?(output: string): LoginFailure | undefined
  /** The vendor CLI waits on its stdin for a code the page gives. Turns what
   *  the person pasted into the line to write; undefined ⇒ not such a code. */
  readInput?(pasted: string): string | undefined
}

export interface ReauthVerification {
  /** `verified`: nothing failed and `checked` is non-empty. `unverified`: the
   *  login could not be tested at all (see `notChecked`). `failed`: see `problems`. */
  status: "verified" | "failed" | "unverified"
  /** What was tested and passed. */
  checked: string[]
  /** What could not be tested, and why. */
  notChecked: string[]
  /** What was tested and failed. Non-empty ⇒ `status` is `failed`. */
  problems: string[]
  /** What the login changed beyond the target (e.g. a moved active account). */
  sideEffects: string[]
  parent?: ParentAccountInfo
}

/** One credential source's re-login: one small module per source. */
export interface ReauthAdapter {
  /** `AuthProfile.source` this adapter owns. */
  source: string
  /** Other names accepted for the bare `<parent>` argument. */
  aliases?: readonly string[]
  /** What the parent account is called in messages. */
  displayName: string
  /** Said after a reauth: how this source's parent/sub-account model affects
   *  what the operator has to do (e.g. one login fixes every sub-account). */
  scopeNote?: string
  /** Read-only: the parent behind `target`, its login presence and expiry. */
  inspect(target: ReauthTarget): Promise<ParentAccountInfo>
  /** The login to run for the parent. `before` is {@link inspect}'s answer.
   *  `headless`: no browser can open on this host, so prefer a login that does
   *  not need one, when the vendor CLI has it. */
  plan(target: ReauthTarget, before: ParentAccountInfo, opts?: { headless?: boolean }): ReauthLoginPlan
  /** The same login followed without a terminal (see `login-operation.ts`).
   *  Omitted ⇒ this source can only be logged in from a terminal. */
  headless?(target: ReauthTarget, before: ParentAccountInfo): HeadlessLoginPlan
  /** After the login ran (or, for `manual`, after the operator says it did). */
  verify(target: ReauthTarget, before: ParentAccountInfo): Promise<ReauthVerification>
  /** The profiles this one re-login actually fixes, beyond the target's own
   *  profile. Omitted ⇒ every profile of the same source sharing the login
   *  location (a source with sub-accounts instead matches the pins the
   *  re-logged-in parent OWNS, never "every profile of the source"). */
  affectedProfiles?(args: {
    target: ReauthTarget
    before: ParentAccountInfo
    profiles: AuthProfile[]
  }): Promise<string[]> | string[]
  /** After a login that completed, put back provider state it moved that must
   *  stay as it was (e.g. the provider's own active account). Returns what it
   *  restored, for the report; `undefined` when nothing had to be restored. */
  restore?(args: {
    target: ReauthTarget
    before: ParentAccountInfo
    after?: ParentAccountInfo
  }): Promise<string | string[] | undefined> | string | string[] | undefined
}

const adapters = new Map<string, ReauthAdapter>()

/** Register (or replace, by `source`) an adapter. Idempotent. */
export function registerReauthAdapter(adapter: ReauthAdapter): void {
  adapters.set(adapter.source, adapter)
}

export function unregisterReauthAdapter(source: string): boolean {
  return adapters.delete(source)
}

export function listReauthAdapters(): ReauthAdapter[] {
  return [...adapters.values()]
}

/** By exact source, else by alias. */
export function findReauthAdapter(name: string | undefined): ReauthAdapter | undefined {
  if (name === undefined) return undefined
  return (
    adapters.get(name) ?? listReauthAdapters().find(a => a.aliases?.includes(name))
  )
}

/**
 * True when a browser opened here would not reach the person: an SSH session,
 * or a Linux host without a display. A desktop, WSL included, is not headless.
 */
export function isHeadlessHost(
  opts: { env?: Record<string, string | undefined>; platform?: NodeJS.Platform } = {},
): boolean {
  const env = opts.env ?? process.env
  if (env.SSH_CONNECTION || env.SSH_TTY) return true
  if ((opts.platform ?? process.platform) !== "linux") return false
  return !env.DISPLAY && !env.WAYLAND_DISPLAY && !env.WSL_DISTRO_NAME
}

export interface ProfileAuthStatus {
  /** Parent token expiry, ISO-8601; null when unknown. */
  expiresAt: string | null
  state: AuthState
  /** The parent account behind the profile (a sub-account profile shows its
   *  parent's expiry and id, never a token). */
  parent?: { source: string; id?: string; label?: string; loggedIn: boolean }
  note?: string
}

/** Auth state of one profile, read from its parent account. Never throws: an
 *  unreadable parent is `unknown` with the reason in `note`. */
export async function profileAuthStatus(
  profile: AuthProfile,
  opts: { now?: number; windowMs?: number } = {},
): Promise<ProfileAuthStatus> {
  const adapter = findReauthAdapter(profile.source)
  if (!adapter) return { expiresAt: null, state: "unknown" }
  let info: ParentAccountInfo
  try {
    info = await adapter.inspect({ source: adapter.source, profile })
  } catch (err) {
    return {
      expiresAt: null,
      state: "unknown",
      parent: { source: adapter.source, loggedIn: false },
      note: `parent account unreadable: ${err instanceof Error ? err.message : String(err)}`,
    }
  }
  const expiresAt = info.expiresAtMs !== undefined ? new Date(info.expiresAtMs).toISOString() : null
  // A missing login is a state of its own: nothing to spawn with.
  const state: AuthState = !info.loggedIn && !info.undetermined
    ? "expired"
    : info.selfRefreshing || info.undetermined
      ? "unknown"
      : deriveAuthState(info.expiresAtMs, opts.now, opts.windowMs)
  return {
    expiresAt,
    state,
    parent: {
      source: adapter.source,
      ...(info.id !== undefined ? { id: info.id } : {}),
      ...(info.label !== undefined ? { label: info.label } : {}),
      loggedIn: info.loggedIn,
    },
    ...(info.note !== undefined ? { note: info.note } : {}),
  }
}
