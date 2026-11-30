/**
 * Contract cases for the atomic cap admission (AIP-74 A-CAP CAP4, clause 11, BILL-CAP-*), framework-free:
 *
 *   for (const c of capAdmissionContractCases(ctx)) it(c.name, c.run)
 *
 * The store is given as TWO connections over one backing: two processes sharing one database. The cases
 * play both at ONE clock instant and prove what a standalone check followed by a record cannot: that the
 * check and the count are one operation.
 */
import type { CapEntry } from "../spend/caps.js"
import type { BillingCapStore, CapAdmission, CapAdmissionCap } from "../spend/cap-store.js"
import { capRequestHash } from "../spend/cap-store.js"
import type { ConformanceCase } from "../testing/conformance.js"

export interface CapAdmissionContractContext {
  /** A fresh, empty store for one case, as two connections to the same backing. */
  caps: () => { a: BillingCapStore; b: BillingCapStore }
}

class CapContractError extends Error {}
const check = (c: unknown, msg: string): void => {
  if (!c) throw new CapContractError(msg)
}

const AT = Date.UTC(2026, 10, 20, 12, 0, 0)
const DAY = 86_400_000

async function admission(over: Partial<CapAdmission> & { key: string }): Promise<CapAdmission> {
  const base = { accountId: "acct", categoryId: "llm", at: AT, credits: 10, providerCost: 5, caps: [] as CapAdmissionCap[], ...over }
  return { ...base, requestHash: over.requestHash ?? (await capRequestHash(base)) }
}
const account10: CapAdmissionCap = { id: "acct-10", scope: "account", measure: "credits", limit: 10, since: 0 }
const platform10: CapAdmissionCap = { id: "plat-10", scope: "platform", measure: "credits", limit: 10, since: 0 }

export function capAdmissionContractCases(ctx: CapAdmissionContractContext): ConformanceCase[] {
  return [
    {
      name: "BILL-CAP-REFUSE-CONC two simultaneous admissions on one account at a shared cap of 10: exactly one is admitted, the total is 10, the winner replays",
      run: async () => {
        const { a, b } = ctx.caps()
        const [ra, rb] = await Promise.all([
          a.admit(await admission({ key: "k1", caps: [account10] })),
          b.admit(await admission({ key: "k2", caps: [account10] })),
        ])
        const admitted = [ra, rb].filter(r => r.status === "admitted")
        check(admitted.length === 1, `expected exactly one admission, got ${admitted.length}`)
        check([ra, rb].filter(r => r.status === "refused").length === 1, "the other admission was not refused")
        check((await a.sum({ measure: "credits", since: 0 })) === 10, "the total is not 10")
        check((await b.sum({ measure: "credits", since: 0 })) === 10, "the other connection does not see a total of 10")
        const winner = ra.status === "admitted" ? { key: "k1", via: b } : { key: "k2", via: a }
        const replay = await winner.via.admit(await admission({ key: winner.key, caps: [account10] }))
        check(replay.status === "admitted" && replay.replayed, "the winning key did not replay through the other connection")
        check((await a.sum({ measure: "credits", since: 0 })) === 10, "the replay changed the total")
      },
    },
    {
      name: "BILL-CAP-REFUSE-CONC the same race on a platform cap, with two different accounts",
      run: async () => {
        const { a, b } = ctx.caps()
        const [ra, rb] = await Promise.all([
          a.admit(await admission({ key: "p1", accountId: "alice", caps: [platform10] })),
          b.admit(await admission({ key: "p2", accountId: "bob", caps: [platform10] })),
        ])
        check([ra, rb].filter(r => r.status === "admitted").length === 1, "a platform cap admitted both accounts, or neither")
        check((await b.sum({ measure: "credits", since: 0 })) === 10, "the platform total is not 10")
      },
    },
    {
      name: "BILL-CAP-REFUSE-CONC an admission under an account cap and one under a platform cap, both counted in the platform total, do not both pass",
      run: async () => {
        const { a, b } = ctx.caps()
        // alice is under her own big account cap only; bob is under the platform cap of 10.
        const big: CapAdmissionCap = { id: "acct-100", scope: "account", measure: "credits", limit: 100, since: 0 }
        const [ra, rb] = await Promise.all([
          a.admit(await admission({ key: "m1", accountId: "alice", caps: [big, platform10] })),
          b.admit(await admission({ key: "m2", accountId: "bob", caps: [big, platform10] })),
        ])
        check([ra, rb].filter(r => r.status === "admitted").length === 1, "the platform guard was not shared across accounts")
      },
    },
    {
      name: "BILL-CAP a total equal to the threshold is admitted and one unit above is refused",
      run: async () => {
        const { a } = ctx.caps()
        check((await a.admit(await admission({ key: "e1", credits: 6, caps: [account10] }))).status === "admitted", "6 of 10 refused")
        check((await a.admit(await admission({ key: "e2", credits: 4, caps: [account10] }))).status === "admitted", "a total equal to the threshold was refused")
        const over = await a.admit(await admission({ key: "e3", credits: 1, caps: [account10] }))
        check(over.status === "refused", "one unit above the threshold was admitted")
        check((await a.get("e3")) === null, "a refused attempt left a row")
        check((await a.sum({ measure: "credits", since: 0 })) === 10, "a refused attempt was counted")
      },
    },
    {
      name: "BILL-CAP a reuse of an admitted key with another request hash is a conflict and changes nothing",
      run: async () => {
        const { a, b } = ctx.caps()
        const first = await a.admit(await admission({ key: "c1", credits: 3 }))
        check(first.status === "admitted" && !first.replayed, "the first admission failed")
        const other = await b.admit(await admission({ key: "c1", credits: 4 }))
        check(other.status === "conflict", "a changed request hash was not a conflict")
        const row = await a.get("c1")
        check(row !== null && row.credits === 3 && row.requestHash === (first.status === "admitted" ? first.entry.requestHash : ""), "the conflict changed the stored row")
        const same = await b.admit(await admission({ key: "c1", credits: 3 }))
        check(same.status === "admitted" && same.replayed, "the same hash did not replay")
      },
    },
    {
      name: "BILL-CAP a refused key replayed is evaluated again, nothing was remembered, and it is admitted once usage allows",
      run: async () => {
        const { a, b } = ctx.caps()
        const day: CapAdmissionCap = { id: "acct-10-day", scope: "account", measure: "credits", limit: 10, since: AT - DAY }
        check((await a.admit(await admission({ key: "r1", caps: [day] }))).status === "admitted", "setup")
        check((await b.admit(await admission({ key: "r2", caps: [day] }))).status === "refused", "the second admission should be refused")
        check((await b.get("r2")) === null, "the refusal was remembered")
        // two days later the window has slid past r1: the same key is evaluated again
        const later = AT + 2 * DAY
        const dayLater: CapAdmissionCap = { ...day, since: later - DAY }
        const retry = await b.admit(await admission({ key: "r2", at: later, caps: [dayLater] }))
        check(retry.status === "admitted" && !retry.replayed, "the retry was not evaluated afresh and admitted")
      },
    },
    {
      name: "BILL-CAP the window's lower boundary is included in the sum",
      run: async () => {
        const { a } = ctx.caps()
        await a.admit(await admission({ key: "w1", at: AT - DAY }))
        const edge: CapAdmissionCap = { id: "edge", scope: "account", measure: "credits", limit: 10, since: AT - DAY }
        const r = await a.admit(await admission({ key: "w2", caps: [edge] }))
        check(r.status === "refused", "an entry exactly at the window start was left out of the sum")
        const after: CapAdmissionCap = { ...edge, since: AT - DAY + 1 }
        check((await a.admit(await admission({ key: "w3", caps: [after] }))).status === "admitted", "an entry before the window start was counted")
      },
    },
    {
      name: "BILL-CAP the same key simultaneously on two connections is counted once and both callers get the admission",
      run: async () => {
        const { a, b } = ctx.caps()
        const adm = await admission({ key: "s1", caps: [account10] })
        const [ra, rb] = await Promise.all([a.admit(adm), b.admit(adm)])
        check(ra.status === "admitted" && rb.status === "admitted", "a connection did not get the admission")
        check([ra, rb].filter(r => r.status === "admitted" && !r.replayed).length === 1, "the key was not counted exactly once")
        check((await a.sum({ measure: "credits", since: 0 })) === 10, "the key was counted twice")
      },
    },
    {
      name: "BILL-CAP an action with no refusing cap is recorded too, counted once by its key, and read by the next connection",
      run: async () => {
        const { a, b } = ctx.caps()
        await a.admit(await admission({ key: "o1" }))
        await b.admit(await admission({ key: "o1" }))
        check((await b.get("o1")) !== null, "an alert-only action left no row")
        check((await a.sum({ measure: "credits", since: 0 })) === 10, "an alert-only action was not counted once")
      },
    },
    {
      name: "BILL-CAP the canonical request hash is the SHA-256 of account, category, credits and provider cost",
      run: async () => {
        // "1.50" is "1.5" and zero is "0": 1.5 and 0 hash the text "acct\nllm\n1.5\n0"
        const h = await capRequestHash({ accountId: "acct", categoryId: "llm", credits: 1.5, providerCost: 0 })
        const expected = [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode("acct\nllm\n1.5\n0")))].map(b => b.toString(16).padStart(2, "0")).join("")
        check(h === expected && /^[0-9a-f]{64}$/.test(h), "the request hash is not the canonical SHA-256")
        // pinned, so two implementations can compare: SHA-256 of "acct\nllm\n1.5\n0"
        check(h === "d82d2f0188b09fc3fa4390c315f9c0a31ce807ebd0bf76ed2c6799f4c9c81662", `the request hash differs from the pinned value: ${h}`)
        check(h !== (await capRequestHash({ accountId: "acct", categoryId: "llm", credits: 1.5, providerCost: 1 })), "the provider cost is not in the hash")
      },
    },
    {
      name: "BILL-CAP the store refuses a request hash that is not the canonical one of the admitted fields, and writes nothing",
      run: async () => {
        const { a, b } = ctx.caps()
        let refused = 0
        for (const store of [a, b]) {
          try {
            await store.admit(await admission({ key: "h1", requestHash: "f".repeat(64) }))
          } catch (e) {
            if (e instanceof RangeError) refused++
          }
        }
        check(refused === 2, "a hash that does not cover the admitted fields was accepted")
        check((await a.get("h1")) === null, "a row with a foreign hash was stored")
      },
    },
    {
      name: "STORE-CAP-COUNTER a key counts once, concurrent adds of distinct keys are all kept, a row is visible to the next read from the other connection",
      run: async () => {
        const { a, b } = ctx.caps()
        const entry = (key: string, credits: number): CapEntry => ({ key, accountId: "acct", categoryId: "llm", at: AT, credits, providerCost: credits / 2 })
        await a.add(entry("k1", 4))
        await b.add(entry("k1", 4))
        check((await a.sum({ measure: "credits", since: 0 })) === 4, "the same key was counted twice")
        await Promise.all([a.add(entry("w1", 4)), b.add(entry("w2", 4))])
        check((await b.sum({ measure: "credits", since: 0 })) === 12, "a concurrent add was lost")
        check((await a.sum({ measure: "credits", since: 0 })) === 12, "the other connection does not see the same total")
        check((await a.has?.("k1")) === true && (await b.has?.("w2")) === true, "a recorded key is not visible to the other connection")
        check((await a.has?.("never")) === false, "an unrecorded key is known")
        check((await b.get("w1")) !== null, "a recorded row is not readable from the other connection")
      },
    },
  ]
}
