/**
 * Contract tests for the account-limit log (`BillingOverdraftStore`, rule 22
 * and the R8 cases), framework-free:
 *
 *   for (const c of overdraftStoreContractCases(ctx)) it(c.name, c.run)
 *
 * The log is append-only: every change is a new, gap-free entry per
 * (account, asset), the asset is normalised by the one rule, a fiat asset
 * carries no limit, and every refusal writes nothing.
 */
import { FiatAssetLimitError, InvalidLimitAssetError, type BillingOverdraftStore } from "../ports.js"
import type { ConformanceCase } from "../testing/conformance.js"
import { canonicalJson } from "./support.js"

export interface OverdraftStoreContractContext {
  /** A fresh, empty account-limit log for one case. */
  store: () => BillingOverdraftStore | Promise<BillingOverdraftStore>
}

class OverdraftContractError extends Error {}
const check = (c: unknown, msg: string): void => {
  if (!c) throw new OverdraftContractError(msg)
}
/** Equality of JSON values, whatever the key order a store reads back (a JSONB column reorders keys). */
const eq = (a: unknown, b: unknown, msg: string): void => check(canonicalJson(a) === canonicalJson(b), `${msg}: expected ${canonicalJson(b)}, got ${canonicalJson(a)}`)

/** The call must reject with an error `is` accepts. */
async function rejects(call: () => Promise<unknown>, is: (e: unknown) => boolean, msg: string): Promise<void> {
  try {
    await call()
  } catch (e) {
    check(is(e), `${msg}: wrong error ${String((e as Error)?.name)}: ${String((e as Error)?.message ?? e)}`)
    return
  }
  throw new OverdraftContractError(`${msg}: accepted`)
}
const isRange = (e: unknown) => e instanceof RangeError

export function overdraftStoreContractCases(ctx: OverdraftStoreContractContext): ConformanceCase[] {
  const cases: ConformanceCase[] = []
  const add = (name: string, run: (s: BillingOverdraftStore) => Promise<void>) =>
    cases.push({ name: `OVERDRAFT-STORE ${name}`, run: async () => run(await ctx.store()) })

  add("answers undefined and an empty history when no limit was ever set", async s => {
    eq(await s.getAccountLimit("a1", "credits"), undefined, "the limit")
    eq(await s.listAccountLimitHistory("a1", "credits"), [], "the history")
  })
  add("keeps 0 (prepaid), the word unlimited and undefined (absent) distinct", async s => {
    await s.appendAccountLimit("a2", "credits", { limit: 0, setAt: 1, setBy: "t" })
    eq(await s.getAccountLimit("a2", "credits"), 0, "after 0")
    await s.appendAccountLimit("a2", "credits", { limit: "unlimited", setAt: 2, setBy: "t" })
    eq(await s.getAccountLimit("a2", "credits"), "unlimited", "after unlimited")
    await s.appendAccountLimit("a2", "credits", { limit: 500, setAt: 3, setBy: "ops", reason: "raise" })
    eq(await s.getAccountLimit("a2", "credits"), 500, "after 500")
    eq(await s.getAccountLimit("a2", "other"), undefined, "another asset")
  })
  add("never replaces: every change is a new gap-free entry", async s => {
    for (const [i, limit] of ([100, "unlimited", 0] as const).entries()) await s.appendAccountLimit("a3", "credits", { limit, setAt: i, setBy: "t" })
    eq((await s.listAccountLimitHistory("a3", "credits")).map(e => [e.seq, e.limit]), [[1, 100], [2, "unlimited"], [3, 0]], "the history")
  })
  add("refuses null, other words, negative, fractional, non-finite and beyond-safe limits, and writes nothing", async s => {
    for (const bad of [null, "Unlimited", "null", "", -1, 1.5, Number.NaN, Infinity, 2 ** 53, "5"]) {
      await rejects(() => s.appendAccountLimit("a4", "credits", { limit: bad as never, setAt: 1, setBy: "t" }), isRange, `limit ${String(bad)}`)
    }
    eq(await s.listAccountLimitHistory("a4", "credits"), [], "the history")
  })
  add("removes the account tier by an entry, never by null; the history keeps it", async s => {
    await s.appendAccountLimit("rm", "credits", { limit: 50, setAt: 1, setBy: "t" })
    await s.appendAccountLimit("rm", "credits", { remove: true, setAt: 2, setBy: "t", reason: "back to the offer tier" })
    eq(await s.getAccountLimit("rm", "credits"), undefined, "after the removal")
    await s.appendAccountLimit("rm", "credits", { limit: "unlimited", setAt: 3, setBy: "t" })
    eq(await s.getAccountLimit("rm", "credits"), "unlimited", "after a new limit")
    const h = await s.listAccountLimitHistory("rm", "credits")
    eq(h.map(e => [e.seq, e.limit ?? null]), [[1, 50], [2, null], [3, "unlimited"]], "the history")
    check(!("limit" in h[1]!), "the removal entry carries a limit key")
    await rejects(() => s.appendAccountLimit("rm", "credits", { setAt: 4, setBy: "t" } as never), isRange, "an entry with neither limit nor remove")
    await rejects(() => s.appendAccountLimit("rm", "credits", { remove: true, limit: 1, setAt: 4, setBy: "t" } as never), isRange, "an entry with both")
  })
  add("normalises the asset by the one rule 22: prefix removed, ASCII upper case, one asset whatever the case", async s => {
    await s.appendAccountLimit("as", "APP_CREDITS", { limit: 10, setAt: 1, setBy: "t" })
    await s.appendAccountLimit("as", "aip://49/APP_CREDITS", { limit: "unlimited", setAt: 2, setBy: "t" })
    await s.appendAccountLimit("as", "APP_CREDITS", { limit: 5, setAt: 3, setBy: "t" })
    for (const a of ["APP_CREDITS", "aip://49/APP_CREDITS", "app_credits", "aip://49/app_credits", "App_Credits"]) {
      eq(await s.getAccountLimit("as", a), 5, `the limit read as ${a}`)
      eq((await s.listAccountLimitHistory("as", a)).map(e => [e.seq, e.limit, e.asset]), [[1, 10, "APP_CREDITS"], [2, "unlimited", "APP_CREDITS"], [3, 5, "APP_CREDITS"]], `the history read as ${a}`)
    }
    await s.appendAccountLimit("as", "app_credits", { limit: 7, setAt: 4, setBy: "t" })
    eq(await s.getAccountLimit("as", "aip://49/APP_CREDITS"), 7, "after a write in lower case")
    eq((await s.listAccountLimitHistory("as", "APP_CREDITS")).map(e => e.seq), [1, 2, 3, 4], "one history")
  })
  add("refuses every line on a fiat asset, whatever its spelling, and writes nothing", async s => {
    const lines = [
      { limit: 100, setAt: 1, setBy: "t" },
      { limit: "unlimited" as const, setAt: 1, setBy: "t" },
      { remove: true as const, setAt: 1, setBy: "t" },
    ]
    for (const asset of ["EUR", "USD", "usd", "aip://49/usd", "aip://49/USD", "XXX", "gem", "GEM"]) {
      for (const line of lines) await rejects(() => s.appendAccountLimit("fi", asset, line), e => e instanceof FiatAssetLimitError, `a line on ${asset}`)
      eq(await s.listAccountLimitHistory("fi", asset), [], `the history of ${asset}`)
      eq(await s.getAccountLimit("fi", asset), undefined, `the limit of ${asset}`)
    }
    await rejects(() => s.appendAccountLimit("fi", "EUR", lines[0]!), e => (e as { code?: string; asset?: string }).code === "FIAT_ASSET_LIMIT" && (e as { asset?: string }).asset === "EUR", "the error's code and asset")
  })
  add("refuses a ref that fails rule 22 on every call, and writes nothing: no Unicode case mapping, no trimming, one pattern", async s => {
    const bad = ["ı", "ıxx", "ſxx", "uſd", "ßx", "ﬁx", "_X", "A", "A".repeat(81), "AIP://49/x", "AIP://49/USD", "APP-CREDITS", "APP:CREDITS", "APP/CREDITS", "APP_CREDITS\n", " APP", "ÀPP", "aip://49/aip://49/USD"]
    const invalid = (e: unknown) => e instanceof InvalidLimitAssetError && e instanceof RangeError
    for (const asset of bad) {
      await rejects(() => s.appendAccountLimit("iv", asset, { limit: 1, setAt: 1, setBy: "t" }), invalid, `append on ${JSON.stringify(asset)}`)
      await rejects(() => s.getAccountLimit("iv", asset), invalid, `get on ${JSON.stringify(asset)}`)
      await rejects(() => s.listAccountLimitHistory("iv", asset), invalid, `history on ${JSON.stringify(asset)}`)
    }
    await rejects(() => s.appendAccountLimit("iv", "ıxx", { limit: 1, setAt: 1, setBy: "t" }), e => (e as { code?: string }).code === "INVALID_LIMIT_ASSET" && (e as { asset?: string }).asset === "ıxx", "the error's code and asset")
  })
  add("accepts the same lines on a non-fiat ref", async s => {
    for (const asset of ["APP_CREDITS", "XP", "G3M", "GEM_X", "APP_CREDITS2", "APP_CREDITS_2", "3M"]) {
      await s.appendAccountLimit("nf", asset, { limit: 1, setAt: 1, setBy: "t" })
      await s.appendAccountLimit("nf", asset, { limit: "unlimited", setAt: 2, setBy: "t" })
      await s.appendAccountLimit("nf", asset, { remove: true, setAt: 3, setBy: "t" })
      eq((await s.listAccountLimitHistory("nf", asset)).map(e => e.seq), [1, 2, 3], `the history of ${asset}`)
      eq(await s.getAccountLimit("nf", asset), undefined, `the limit of ${asset}`)
    }
  })
  add("refuses an empty or blank asset, on every call", async s => {
    for (const asset of ["", "  ", "\t", "aip://49/", "aip://49/  ", " aip://49/ "]) {
      await rejects(() => s.appendAccountLimit("em", asset, { limit: 1, setAt: 1, setBy: "t" }), isRange, `append on ${JSON.stringify(asset)}`)
      await rejects(() => s.getAccountLimit("em", asset), isRange, `get on ${JSON.stringify(asset)}`)
      await rejects(() => s.listAccountLimitHistory("em", asset), isRange, `history on ${JSON.stringify(asset)}`)
    }
  })
  add("refuses remove: false", async s => {
    await rejects(() => s.appendAccountLimit("rf", "credits", { remove: false, limit: 5, setAt: 1, setBy: "t" } as never), isRange, "remove false with a limit")
    await rejects(() => s.appendAccountLimit("rf", "credits", { remove: false, setAt: 1, setBy: "t" } as never), isRange, "remove false alone")
    eq(await s.listAccountLimitHistory("rf", "credits"), [], "the history")
  })
  add("refuses a bad setAt and a missing author", async s => {
    for (const setAt of [1.5, Number.NaN, Infinity, 2 ** 60]) {
      await rejects(() => s.appendAccountLimit("a5", "credits", { limit: 1, setAt, setBy: "t" }), isRange, `setAt ${setAt}`)
    }
    for (const setBy of ["", "  ", undefined as unknown as string]) {
      await rejects(() => s.appendAccountLimit("a5", "credits", { limit: 1, setAt: 1, setBy }), isRange, `setBy ${JSON.stringify(setBy)}`)
    }
    eq(await s.listAccountLimitHistory("a5", "credits"), [], "the history")
  })
  add("numbers each (account, asset) history on its own, 1..n", async s => {
    const put = (a: string, asset: string, limit: number) => s.appendAccountLimit(a, asset, { limit, setAt: 1, setBy: "t" })
    await put("m1", "credits", 1); await put("m1", "tokens", 1); await put("m1", "credits", 2); await put("m2", "credits", 9)
    await put("m1", "tokens", 2); await put("m1", "credits", 3)
    eq((await s.listAccountLimitHistory("m1", "credits")).map(e => e.seq), [1, 2, 3], "m1 credits")
    eq((await s.listAccountLimitHistory("m1", "tokens")).map(e => e.seq), [1, 2], "m1 tokens")
    eq((await s.listAccountLimitHistory("m2", "credits")).map(e => [e.seq, e.limit]), [[1, 9]], "m2 credits")
    eq(await s.getAccountLimit("m1", "credits"), 3, "m1 credits limit")
  })
  add("returns the same shape whether or not an optional field was given", async s => {
    const row = await s.appendAccountLimit("n1", "credits", { limit: 1, setAt: 1, setBy: "t", reason: undefined })
    eq(Object.keys(row).sort(), ["accountId", "asset", "limit", "seq", "setAt", "setBy"], "the appended row")
    eq(Object.keys((await s.listAccountLimitHistory("n1", "credits"))[0]!).sort(), Object.keys(row).sort(), "the row read back")
  })

  return cases
}
