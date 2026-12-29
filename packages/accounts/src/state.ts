/**
 * One state per account, from the two things that can stop it: its login and
 * its quota. They are recorded apart (a login by the vendor's own store, a
 * quota by `health.ts`); a client that shows an account needs one answer.
 *
 * `login_required` comes first: waiting for a quota does not bring a login back.
 */
import type { AccountHealthView, AccountUntilBasis } from "./health.js"

export type AccountLoginProblem = "expired" | "missing" | "rejected"

/** What is known of the login behind an account. */
export interface AccountLogin {
  /** `unknown`: nothing says (an API key, a login that cannot be read). */
  state: "ok" | "expiring" | "unknown" | AccountLoginProblem
  /** ISO-8601 end of the login, when known. Left out of the state when
   *  `unknown`: it is then the end of a short token that renews itself. */
  expiresAt?: string
  /** The provider accepted this account on its last real use. */
  proven?: boolean
}

export const ACCOUNT_STATUSES = ["ok", "expiring", "exhausted", "probing", "login_required", "unknown"] as const
/**
 * - `ok`: usable; its login is valid, or its last real use worked;
 * - `expiring`: usable, its login ends soon;
 * - `exhausted`: quota spent until `until`;
 * - `probing`: `until` has passed, the next real use is the trial;
 * - `login_required`: only a person can bring it back (see `loginProblem`);
 * - `unknown`: nothing says that it works. Not to be shown as connected.
 */
export type AccountStatus = (typeof ACCOUNT_STATUSES)[number]

export interface AccountState {
  profileRef: string
  status: AccountStatus
  /** Why a login is needed. */
  loginProblem?: AccountLoginProblem
  loginExpiresAt?: string
  /** When a spent account comes back, and where that figure comes from. */
  until?: string
  untilBasis?: AccountUntilBasis
  /** Why the account is spent. */
  reason?: string
}

export function accountState(
  profileRef: string,
  from: { health?: AccountHealthView; login?: AccountLogin },
): AccountState {
  const { health, login } = from
  const expiry = login?.expiresAt !== undefined && login.state !== "unknown" ? { loginExpiresAt: login.expiresAt } : {}
  if (login?.state === "expired" || login?.state === "missing" || login?.state === "rejected") {
    return { profileRef, status: "login_required", loginProblem: login.state, ...expiry }
  }
  if (health) {
    const { until, untilBasis, reason } = health
    return { profileRef, status: health.state, until, untilBasis, reason, ...expiry }
  }
  const status = login?.state === "ok" || login?.state === "expiring" ? login.state : login?.proven ? "ok" : "unknown"
  return { profileRef, status, ...expiry }
}

/** Worth telling someone: another status, or another reason to log in. A moved `until` is not. */
export function accountStateChanged(a: AccountState, b: AccountState): boolean {
  return a.status !== b.status || a.loginProblem !== b.loginProblem
}
