/**
 * `debit`: a direct spend with no reserve first (a short call, an after-the-fact
 * charge). The core EXECUTES it on the journal's own `burn` verb, one per lot
 * drawn, in the one shared draw order (see `order.ts`): owned lots first, the
 * overdraft last, then soonest expiry, then oldest. Policy comes in as named,
 * ordered, pure `rules` that decide an amount or a refusal (see `rules.ts`);
 * they never get write access to the journal.
 *
 * The reads of a call are three and each is the smallest one that answers
 * (no call replays the whole journal, whatever the account's size — AIP-74
 * rule 57):
 *  - the key's own events, through the store's targeted lookup
 *    (`loadEventsByKey`, amendment A-LOOKUP): the replay check asks what THIS
 *    key already wrote, never a scan of the journal;
 *  - the lot projection (`loadLots`, maintained in the transaction of every
 *    commit): the draw is planned on what the store already folded;
 *  - the history a rule asked to see: a window declared ON the rule
 *    (`history: { sinceMs?, limit? }`), so a rule sees exactly the slice it
 *    needs and a rule that asks for nothing costs the journal no read at all.
 *
 * Invariants no rule can lift:
 *  - one key charges once: a replay writes nothing and returns the first charge;
 *  - a rule can only LOWER the requested amount (never raise it); a rule that
 *    lowers it hands the lower amount to the next rule, a refusal stops the run
 *    (so a lowering rule placed first does not hide a cap placed after it);
 *  - a lot is never drawn below its `floor` (0 for a prepaid lot; a postpaid
 *    account holds a lot with a negative floor);
 *  - a rule that throws or answers badly refuses the spend.
 *
 * A shortfall is named by the caller (no default): `refuse` writes nothing when
 * the account cannot cover the amount; `absorb` charges what the account has
 * and reports the rest as `shortfall`. A debit that charges nothing writes
 * nothing, so it leaves no trace to replay. A replay of a key that charged
 * ignores the new amount and reports the charge with `shortfall: 0` and no rule
 * (the first outcome is not stored). The amount must be an integer. Lots are chosen by asset and the optional
 * `lotFilter` (restrictions and policies are the host's to apply there).
 */
import type { Lot, WalletEvent } from "@agentproto/wallet"
import type { ClockPort, StoragePort } from "@agentproto/wallet/ports"
import type { CauseEvent } from "../ports.js"
import { serial } from "../payment.js"
import { availableOn, drawOrder } from "./order.js"
import { ruleProblems, runRules, type Rule, type RuleTrace } from "./rules.js"

export interface DebitDeps {
  storage: StoragePort
  clock: ClockPort
}

/** What a rule sees: a frozen snapshot, never a handle on the journal. */
export interface DebitContext {
  accountId: string
  key: string
  asset: string
  /** The amount the caller asked for, minor units. */
  requested: number
  /** What the account could pay right now (sum over the eligible lots). */
  spendable: number
  now: number
  /**
   * The slice of the account's history this rule asked to see: the window
   * declared on the rule (`history`), and nothing more. A rule that declares
   * no window sees an empty array and costs the journal no read; a rule that
   * wants the whole journal asks for it explicitly (`history: {}`) — the
   * whole is the rule's to ask for, never the default.
   */
  history: readonly Readonly<WalletEvent>[]
}

/** `refuse` stops the spend; `amount` charges that much instead (an integer from 1 to the requested amount). */
export type DebitDecision = { refuse: string } | { amount: number }

export type DebitRule = Rule<DebitContext, DebitDecision> & {
  /**
   * The history window this rule asks to see, in addition to its name and
   * `decide`: `sinceMs` bounds how far back (events after `now − sinceMs`),
   * `limit` caps how many of the most recent events reach the rule. Absent:
   * the rule wants no history — it sees `ctx.history === []` and the journal
   * is not read for it. An empty object `{}` asks for the whole journal.
   * The window is the rule's own declaration: two rules see two windows,
   * each exactly what it asked for.
   */
  history?: DebitHistoryWindow
}

/**
 * The slice of the account's history a rule asks to see: `sinceMs` bounds how
 * far back (events with `occurredAt > now − sinceMs`), `limit` caps how many
 * of the most recent events reach the rule (`0`: none). Both absent (an empty
 * object): the whole journal, what every rule received before windows existed
 * — the whole is asked for, never assumed. An invalid window (a negative or
 * fractional `limit`, a negative `sinceMs`) refuses at construction, with the
 * other rule problems.
 */
export interface DebitHistoryWindow {
  /** Only events after `now − sinceMs`. Absent: no time bound. */
  sinceMs?: number
  /** At most the last `limit` events, in occurrence order. Absent: no count bound. `0`: no events. */
  limit?: number
}

export interface DebitOptions {
  asset: string
  /** Narrows which lots may be drawn (e.g. by partition or restriction). */
  lotFilter?: (lot: Lot) => boolean
  /** The host's policy, in the order they apply. */
  rules?: readonly DebitRule[]
}

export interface DebitRequest {
  accountId: string
  /** Idempotency key. Required. */
  key: string
  /** Minor units of the asset. */
  amount: number
  /** What to do when the account cannot cover the amount. No default. */
  shortfall: "absorb" | "refuse"
  /** The movement or action that caused this debit (journal `cause`). */
  cause?: string
}

export type DebitResult =
  | { ok: true; charged: number; shortfall: number; replayed: boolean; decidedBy?: string; trace: RuleTrace[] }
  | { ok: false; reason: "insufficient_funds" | "invalid_amount" | "invalid_key"; trace: RuleTrace[] }
  | { ok: false; reason: "refused_by_rule" | "rule_error" | "invalid_decision"; rule: string; detail?: string; trace: RuleTrace[] }

export interface DebitEngine {
  debit(req: DebitRequest): Promise<DebitResult>
}

function deepFreeze<T>(o: T): T {
  if (o && typeof o === "object" && !Object.isFrozen(o)) {
    Object.freeze(o)
    for (const v of Object.values(o as Record<string, unknown>)) deepFreeze(v)
  }
  return o
}

const EMPTY_HISTORY: readonly Readonly<WalletEvent>[] = Object.freeze([])

/** The window's own slice of the journal: the rule's declaration, frozen. */
function historyFor(journal: readonly WalletEvent[], window: DebitHistoryWindow | undefined, now: number): readonly Readonly<WalletEvent>[] {
  if (!window) return EMPTY_HISTORY
  const sinceMs = window.sinceMs
  const since = sinceMs !== undefined ? journal.filter(e => e.occurredAt > now - sinceMs) : journal
  const limit = window.limit
  // `slice(-0)` would return everything, so the `0` window is empty by hand.
  const capped = limit === undefined ? since : limit === 0 ? [] : since.slice(-limit)
  return deepFreeze(structuredClone(capped))
}

const isDecision = (d: unknown): d is DebitDecision =>
  typeof d === "object" && d !== null && (("refuse" in d && typeof (d as { refuse: unknown }).refuse === "string") || ("amount" in d && typeof (d as { amount: unknown }).amount === "number"))

const burnId = (key: string, lotId: string) => `${key}:burn:${lotId}`

export function createDebit(deps: DebitDeps, opts: DebitOptions): DebitEngine {
  const rules = opts.rules ?? []
  const problems = ruleProblems(rules as readonly Rule<never, unknown>[])
  // A window the engine cannot honour is a caller bug, not a policy: it is
  // refused with the other rule problems, before any spend runs.
  for (const r of rules) {
    const w = r.history
    if (!w) continue
    if (w.sinceMs !== undefined && (!Number.isFinite(w.sinceMs) || w.sinceMs < 0)) problems.push(`rule '${r.name}' declares an invalid history window: sinceMs must be a non-negative number`)
    if (w.limit !== undefined && (!Number.isInteger(w.limit) || w.limit < 0)) problems.push(`rule '${r.name}' declares an invalid history window: limit must be a non-negative integer`)
  }
  if (problems.length > 0) throw new Error(`invalid debit rules: ${problems.join("; ")}`)
  // Whether any rule asks to see history: the journal is read for the rules
  // only when one does (the whole journal is never the default view).
  const wantsHistory = rules.some(r => r.history !== undefined)
  return {
    async debit({ accountId, key, amount, shortfall, cause }) {
      if (typeof key !== "string" || key.length === 0) return { ok: false, reason: "invalid_key", trace: [] }
      if (!Number.isInteger(amount) || amount <= 0) return { ok: false, reason: "invalid_amount", trace: [] }
      const want = amount
      return serial(`spend:${accountId}`, async () =>
        // One unit per account (STORE-CONC): the draw is planned from a read
        // no concurrent spend can pass in front of. The chain is the
        // in-process optimization; the unit is the guarantee.
        deps.storage.withAccount(accountId, async () => {
          // One key charges once: the store's targeted lookup (A-LOOKUP)
          // answers what this key wrote, never a scan of the journal.
          const written = await deps.storage.loadEventsByKey(accountId, key)
          const done = written.filter(e => e.kind === "burn" && e.id.startsWith(`${key}:burn:`))
          if (done.length > 0) {
            // The first outcome is not stored: a replay reports the charge, no shortfall and no rule.
            const charged = done.reduce((s, e) => s + e.amount, 0)
            return { ok: true as const, charged, shortfall: 0, replayed: true, trace: [] }
          }
          const now = deps.clock.nowMs()
          // The draw is planned on the lot projection the store maintains in
          // every commit (AIP-74 rule 57), not on a replay of the journal.
          const lots = (await deps.storage.loadLots(accountId))
            .filter(l => l.asset === opts.asset && availableOn(l, now) > 0 && (opts.lotFilter?.(l) ?? true))
            .sort(drawOrder)
          const spendable = lots.reduce((s, l) => s + availableOn(l, now), 0)
          // The rules' history: one read of the journal, only because a rule
          // asked for a window; each rule then sees exactly its own slice.
          const journal = wantsHistory ? await deps.storage.loadEvents(accountId) : undefined

          let target = want
          let decidedBy: string | undefined
          let trace: RuleTrace[] = []
          if (rules.length > 0) {
            const ctx: DebitContext = Object.freeze({ accountId, key, asset: opts.asset, requested: want, spendable, now, history: EMPTY_HISTORY })
            // Each rule sees its own declared window (a rule that declares none
            // sees the empty history of the shared context), and the amount the
            // earlier rules lowered, exactly as before.
            const windowed: DebitRule[] = rules.map(r => {
              const window = r.history
              if (!window) return r
              const history = historyFor(journal ?? [], window, now)
              return { name: r.name, decide: (c: Readonly<DebitContext>) => r.decide(Object.freeze({ ...c, history })) }
            })
            // A rule that lowers the amount passes the lowered amount to the next rule; a refusal stops the run.
            const run = runRules(windowed, ctx, (c, d) => (isDecision(d) && "amount" in d && Number.isInteger(d.amount) && d.amount >= 1 && d.amount <= c.requested ? { ctx: Object.freeze({ ...c, requested: d.amount }), stop: false } : { ctx: c, stop: true }))
            trace = run.trace
            if (run.error) return { ok: false as const, reason: "rule_error" as const, rule: run.error.rule, detail: run.error.message, trace }
            if (run.decision !== undefined) {
              const d = run.decision
              if (!isDecision(d)) return { ok: false as const, reason: "invalid_decision" as const, rule: run.decidedBy!, detail: "a rule answers undefined, { refuse } or { amount }", trace }
              if ("refuse" in d) return { ok: false as const, reason: "refused_by_rule" as const, rule: run.decidedBy!, detail: d.refuse, trace }
              if (!Number.isInteger(d.amount) || d.amount < 1 || d.amount > run.ctx.requested) return { ok: false as const, reason: "invalid_decision" as const, rule: run.decidedBy!, detail: `a rule may only lower the amount to an integer between 1 and ${run.ctx.requested}, got ${d.amount}`, trace }
              decidedBy = run.decidedBy
              target = run.ctx.requested
            }
          }

          if (shortfall === "refuse" && spendable < target) return { ok: false as const, reason: "insufficient_funds" as const, trace }
          const take = Math.min(target, spendable)
          if (take === 0) return { ok: true as const, charged: 0, shortfall: target, replayed: false, ...(decidedBy ? { decidedBy } : {}), trace }
          let need = take
          const out: CauseEvent[] = []
          for (const l of lots) {
            if (need <= 0) break
            const part = Math.min(need, availableOn(l, now))
            out.push({
              id: burnId(key, l.id), accountId, kind: "burn", asset: l.asset, partitionId: l.partitionId, restriction: l.restriction,
              amount: part, lotId: l.id, correlationId: key, intent: "passive", occurredAt: now, ...(cause ? { cause } : {}),
            } as WalletEvent & { cause?: string })
            need -= part
          }
          await deps.storage.commit(accountId, out)
          return { ok: true as const, charged: take, shortfall: target - take, replayed: false, ...(decidedBy ? { decidedBy } : {}), trace }
        }),
      )
    },
  }
}
