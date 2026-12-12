/**
 * Choosing the account of a conversation: rendez-vous hashing, a pin, a switch budget.
 *
 * Why not `hash % healthy accounts`: as soon as one account rests or returns, the divisor changes
 * and almost every conversation changes account, each repaying its cache prefix. Rendez-vous hashing
 * scores EVERY account of the full list for the conversation; the highest score among the eligible
 * ones wins. When an account falls, only its conversations go to their second choice; when it
 * returns, only those can go back. The pin keeps a chaud conversation where it is.
 */
import { createHash } from "node:crypto"
import type { AccountHealthStore, AccountHealthView } from "./health.js"
import type { Clock, PinStore } from "./ports.js"

/** Score of an account for a conversation: SHA-256 of `conversation 0x00 account`, first 8 bytes. */
export function rendezvousScore(conversationId: string, accountId: string): bigint {
  const h = createHash("sha256")
    .update(conversationId)
    .update(Uint8Array.of(0))
    .update(accountId)
    .digest()
  return h.readBigUInt64BE(0)
}

/** The accounts ranked best first for a conversation (ties broken by account id). */
export function rankAccounts(conversationId: string, accountIds: readonly string[]): string[] {
  return accountIds
    .map(id => ({ id, score: rendezvousScore(conversationId, id) }))
    .sort((a, b) => (a.score === b.score ? (a.id < b.id ? -1 : 1) : a.score > b.score ? -1 : 1))
    .map(x => x.id)
}

export type PinOutcome = "hit" | "new" | "moved" | "none"

export interface ChooseInput {
  /** The FULL account list of the provider, healthy or not, in config order. */
  accounts: readonly string[]
  /** Hard refusals (plan, use, model, data class, disabled, spent budget): a reason, or undefined. */
  refuse?: (accountId: string) => string | undefined
  health: Pick<AccountHealthStore, "get">
  pins: PinStore
  /** Pin time to live: the cache duration of the route (5 min at least; 1 h when unknown). */
  pinTtlMs: number
  /** Pin namespace, so two providers or models never share a pin. */
  scope: string
  /** Explicit conversation identity. Absent: not pinned, spread over the healthy accounts. */
  conversationId?: string
  /** Requests in flight per account, for calls without a conversation (least loaded first). */
  load?: (accountId: string) => number
}

export interface Choice {
  account: string
  pin: PinOutcome
  /** The eligible accounts, best first (the second choice is `ranked[1]`). */
  ranked: string[]
}

/** Every eligible account is resting: nothing may be started until the nearest return. */
export class AllAccountsRestingError extends Error {
  readonly code = "all_accounts_resting"
  readonly retryAfterSeconds: number
  readonly accounts: Array<{ account: string; until: string }>
  constructor(accounts: AccountHealthView[], clock: Clock) {
    const nearest = Math.min(...accounts.map(a => Date.parse(a.until)))
    super(
      `all accounts are resting (${accounts.map(a => `${a.profileRef} until ${a.until}`).join(", ")})`
    )
    this.name = "AllAccountsRestingError"
    this.retryAfterSeconds = Math.max(1, Math.ceil((nearest - clock.now()) / 1000))
    this.accounts = accounts.map(a => ({ account: a.profileRef, until: a.until }))
  }
}

/** No account passes the hard refusals: a configuration problem, not a wait. */
export class NoEligibleAccountError extends Error {
  readonly code = "no_eligible_account"
  constructor(readonly reasons: Record<string, string>) {
    super(
      `no account may serve this request (${Object.entries(reasons)
        .map(([a, r]) => `${a}: ${r}`)
        .join("; ")})`
    )
    this.name = "NoEligibleAccountError"
  }
}

/**
 * The choice, in the order of the router contract: hard refusals on the full list, then the pin
 * (while its account is eligible and healthy), then the best rendez-vous score among the healthy
 * accounts, which becomes the pin. A call without a conversation is not pinned: the least loaded
 * healthy account wins, ties broken by id.
 */
export async function chooseAccount(input: ChooseInput, clock: Clock): Promise<Choice> {
  const refused: Record<string, string> = {}
  const eligible: string[] = []
  for (const a of input.accounts) {
    const why = input.refuse?.(a)
    if (why) refused[a] = why
    else eligible.push(a)
  }
  if (eligible.length === 0) throw new NoEligibleAccountError(refused)

  const closed: AccountHealthView[] = []
  const healthy: string[] = []
  for (const a of eligible) {
    const v = await input.health.get(a).catch(() => undefined)
    if (v !== undefined && v.state === "exhausted") closed.push(v)
    else healthy.push(a)
  }
  if (healthy.length === 0) throw new AllAccountsRestingError(closed, clock)

  if (input.conversationId === undefined) {
    const load = input.load ?? (() => 0)
    const ranked = [...healthy].sort((a, b) => load(a) - load(b) || (a < b ? -1 : 1))
    return { account: ranked[0]!, pin: "none", ranked }
  }

  // rank among the eligible accounts of the full list (the hash itself ignores health)
  const ranked = rankAccounts(input.conversationId, eligible).filter(a => healthy.includes(a))
  const key = `${input.scope}\u0000${input.conversationId}`
  const pinned = await input.pins.get(key)
  if (pinned !== undefined && healthy.includes(pinned)) {
    await input.pins.set(key, pinned, input.pinTtlMs)
    return { account: pinned, pin: "hit", ranked }
  }
  const account = ranked[0]!
  await input.pins.set(key, account, input.pinTtlMs)
  return { account, pin: pinned === undefined ? "new" : "moved", ranked }
}

/** Defaults of the switch budget (route settings, initial values to recalibrate). */
export const DEFAULT_SWITCH = { maxWaitSeconds: 10, minPrefixTokens: 2000 } as const

export interface SwitchInput {
  /** What the failing account announced; undefined when it did not. */
  retryAfterSeconds?: number
  /** Tokens of the warm prefix a switch would rewrite on the new account. */
  prefixTokens: number
  /** A 401 or a disabled account: always switch (once). */
  hardError?: boolean
  /** The request already changed account once. */
  alreadySwitched: boolean
  maxWaitSeconds?: number
  minPrefixTokens?: number
}

export type SwitchDecision =
  | { action: "wait"; seconds: number }
  | { action: "switch"; prefixTokensRepaid: number; reason: "hard_error" | "rate_limited" }
  | { action: "fail" }

/**
 * A request changes account at most once, except on a hard error. On a soft failure with a known,
 * short `Retry-After` and a big warm prefix, waiting beats rewriting the prefix; otherwise switch.
 * A second failure after a switch is returned to the caller (`fail`).
 */
export function decideSwitch(i: SwitchInput): SwitchDecision {
  if (i.alreadySwitched && !i.hardError) return { action: "fail" }
  if (i.hardError) return { action: "switch", prefixTokensRepaid: i.prefixTokens, reason: "hard_error" }
  const maxWait = i.maxWaitSeconds ?? DEFAULT_SWITCH.maxWaitSeconds
  const minPrefix = i.minPrefixTokens ?? DEFAULT_SWITCH.minPrefixTokens
  if (
    i.retryAfterSeconds !== undefined &&
    i.retryAfterSeconds <= maxWait &&
    i.prefixTokens >= minPrefix
  )
    return { action: "wait", seconds: i.retryAfterSeconds }
  return { action: "switch", prefixTokensRepaid: i.prefixTokens, reason: "rate_limited" }
}
