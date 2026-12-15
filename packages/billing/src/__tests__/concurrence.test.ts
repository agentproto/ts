/**
 * STORE-CONC: the concurrency and transaction cases of the account, played
 * with TWO DISTINCT CONNECTIONS and, for the debits, two real processes over
 * one SQLite file. The engine's in-process queue cannot reach across a
 * process boundary, so these cases prove the guarantee lives in the store:
 *
 *  - STORE-CONC-DEBITS  two simultaneous debits on one account;
 *  - STORE-CONC-SAME-KEY the same idempotency key twice, once per process;
 *  - STORE-CONC-CUT     a cut between the journal and the state.
 *
 * No double debit, no payment without its period. The two debit cases spawn
 * `concurrence-child.ts` through vite-node (the child imports the engine from
 * src, like the suite itself); the barrier files inside the child pin the
 * read-before-write interleaving, so before the per-account unit exists the
 * race is not left to luck: it is forced, and it loses exactly what the
 * invariants say it must not lose.
 */
import { spawn } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { createRequire } from "node:module"
import { DatabaseSync } from "node:sqlite"
import { describe, expect, it } from "vitest"
import type { WalletEvent } from "@agentproto/wallet"
import { applyPayment, traceOf } from "../payment.js"
import type { BillingDeps } from "../ports.js"
import type { PaymentFact } from "../settlement.js"
import { loadBillingManifestForTest } from "./cases-kit.js"
import { InMemoryBillingState, InMemoryStorage, ManualClock } from "../testing/index.js"

const PKG_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..")
const CHILD = join(dirname(fileURLToPath(import.meta.url)), "concurrence-child.ts")
const NOW = Date.UTC(2026, 10, 20, 12, 0, 0)
const ACCOUNT = "acct"
const ASSET = "DEMO_CREDITS"

/** vite-node ships with vitest: it runs the child's TypeScript imports the same way this suite runs. */
function viteNode(): string {
  const req = createRequire(import.meta.url)
  const fromVitest = createRequire(req.resolve("vitest/package.json"))
  return fromVitest.resolve("vite-node/vite-node.mjs")
}

interface Dir {
  dir: string
  db: string
  file(name: string): string
}

function makeCase(): Dir {
  const dir = mkdtempSync(join(tmpdir(), "store-conc-"))
  const db = join(dir, "journal.db")
  const d = new DatabaseSync(db)
  d.exec("CREATE TABLE events (seq INTEGER PRIMARY KEY AUTOINCREMENT, account_id TEXT NOT NULL, payload TEXT NOT NULL)")
  d.close()
  return { dir, db, file: name => join(dir, name) }
}

function seed(d: Dir, amount: number): void {
  const mint: WalletEvent = {
    id: "m1",
    accountId: ACCOUNT,
    kind: "mint",
    asset: ASSET,
    partitionId: "DEMO_CREDITS:purchased",
    restriction: [],
    amount,
    lotId: "L",
    occurredAt: NOW,
  }
  const db = new DatabaseSync(d.db)
  const insert = db.prepare("INSERT INTO events (account_id, payload) VALUES (?, ?)")
  insert.run(ACCOUNT, JSON.stringify(mint))
  db.close()
}

function journal(d: Dir): WalletEvent[] {
  const db = new DatabaseSync(d.db)
  const rows = db.prepare("SELECT payload FROM events WHERE account_id = ? ORDER BY seq").all(ACCOUNT) as { payload: string }[]
  db.close()
  return rows.map(r => JSON.parse(r.payload) as WalletEvent)
}

interface ChildReport {
  exit: number
  ok?: boolean
  charged?: number
  shortfall?: number
  replayed?: boolean
  error?: string
}

function spawnChild(d: Dir, index: 0 | 1, req: { key: string; amount: number }, shortfall: "absorb" | "refuse", scenario?: string): Promise<{ code: number; stderr: string }> {
  // The scenario travels in the environment: vite-node owns the child's
  // command line and would eat flag arguments itself.
  const p = spawn(
    process.execPath,
    [viteNode(), CHILD],
    {
      cwd: PKG_DIR,
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        STORE_CONC_DB: d.db,
        STORE_CONC_TMP: d.dir,
        STORE_CONC_INDEX: String(index),
        STORE_CONC_PEER: String(1 - index),
        STORE_CONC_KEY: req.key,
        STORE_CONC_AMOUNT: String(req.amount),
        STORE_CONC_ASSET: ASSET,
        STORE_CONC_SHORTFALL: shortfall,
        STORE_CONC_SCENARIO: scenario,
      },
    },
  )
  let stderr = ""
  p.stderr.on("data", chunk => (stderr += String(chunk)))
  return new Promise(resolve => p.on("close", code => resolve({ code: code ?? -1, stderr })))
}

function report(d: Dir, index: 0 | 1): ChildReport {
  const raw = readFileSync(d.file(`result-${index}.json`), "utf8")
  const parsed = JSON.parse(raw) as { exit: number; result?: Record<string, unknown>; error?: string }
  const r = parsed.result
  return {
    exit: parsed.exit,
    ok: typeof r?.ok === "boolean" ? r.ok : undefined,
    charged: typeof r?.charged === "number" ? r.charged : undefined,
    shortfall: typeof r?.shortfall === "number" ? r.shortfall : undefined,
    replayed: typeof r?.replayed === "boolean" ? r.replayed : undefined,
    error: parsed.error,
  }
}

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))
async function waitFor(file: string, timeoutMs: number, what: string): Promise<void> {
  for (const deadline = Date.now() + timeoutMs; ; await sleep(20)) {
    if (existsSync(file)) return
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
  }
}

describe("STORE-CONC", () => {
  it(
    "STORE-CONC-DEBITS: two simultaneous debits on one account from two processes: both answer, the lot is never drawn below its floor",
    async () => {
      const d = makeCase()
      try {
        seed(d, 10_000)
        const children = [spawnChild(d, 0, { key: "a", amount: 6_000 }, "absorb"), spawnChild(d, 1, { key: "b", amount: 6_000 }, "absorb")]
        await Promise.all([waitFor(d.file("boot-0"), 90_000, "child 0 to boot"), waitFor(d.file("boot-1"), 90_000, "child 1 to boot")])
        writeFileSync(d.file("go"), "1")
        const rs = await Promise.all(children)
        const x = rs[0]!
        const y = rs[1]!
        expect(x.code, `child 0 exited ${x.code}\n${x.stderr}`).toBe(0)
        expect(y.code, `child 1 exited ${y.code}\n${y.stderr}`).toBe(0)
        const a = report(d, 0)
        const b = report(d, 1)
        // Both debits answered ok (a stale read would make one of them fail).
        expect(a.ok && b.ok, `a=${JSON.stringify(a)} b=${JSON.stringify(b)}`).toBe(true)
        // No double debit, nothing drawn below the floor: the two charges are
        // exactly the balance, the shortfall the rest.
        expect((a.charged ?? 0) + (b.charged ?? 0)).toBe(10_000)
        expect((a.shortfall ?? 0) + (b.shortfall ?? 0)).toBe(2_000)
        expect(a.charged).toBeLessThanOrEqual(6_000)
        expect(b.charged).toBeLessThanOrEqual(6_000)
        const burns = journal(d).filter(e => e.kind === "burn")
        expect(burns.reduce((s, e) => s + e.amount, 0)).toBe(10_000)
        expect(journal(d).every(e => e.amount >= 0)).toBe(true)
      } finally {
        rmSync(d.dir, { recursive: true, force: true })
      }
    },
    120_000,
  )

  it(
    "STORE-CONC-SAME-KEY: the same key twice, once per process: one charge, one replay",
    async () => {
      const d = makeCase()
      try {
        seed(d, 20_000)
        const children = [spawnChild(d, 0, { key: "k", amount: 6_000 }, "absorb"), spawnChild(d, 1, { key: "k", amount: 6_000 }, "absorb")]
        await Promise.all([waitFor(d.file("boot-0"), 90_000, "child 0 to boot"), waitFor(d.file("boot-1"), 90_000, "child 1 to boot")])
        writeFileSync(d.file("go"), "1")
        const rs = await Promise.all(children)
        const x = rs[0]!
        const y = rs[1]!
        expect(x.code, `child 0 exited ${x.code}\n${x.stderr}`).toBe(0)
        expect(y.code, `child 1 exited ${y.code}\n${y.stderr}`).toBe(0)
        const a = report(d, 0)
        const b = report(d, 1)
        expect(a.ok && b.ok, `a=${JSON.stringify(a)} b=${JSON.stringify(b)}`).toBe(true)
        // One key charges once: the journal holds ONE burn for the key, not
        // one per process.
        const forK = journal(d).filter(e => e.correlationId === "k")
        expect(forK.reduce((s, e) => s + e.amount, 0)).toBe(6_000)
        expect([a.replayed, b.replayed].sort()).toEqual([false, true])
        expect(a.charged).toBe(6_000)
        expect(b.charged).toBe(6_000)
      } finally {
        rmSync(d.dir, { recursive: true, force: true })
      }
    },
    120_000,
  )

  it("STORE-CONC-CUT: a cut between the journal and the state leaves no payment effect without its period, and a replay repairs whole", async () => {
    const clock = new ManualClock(NOW)
    const storage = new InMemoryStorage(clock)
    const state = new InMemoryBillingState()
    const manifest = loadBillingManifestForTest("demo")
    const fact: PaymentFact = {
      type: "payment",
      movement: "stripe:pi_cut",
      rail: "stripe",
      offerId: "demo_go_month_eur",
      owner: { userId: "u1" },
      amountMinor: 500,
      taxMinor: 0,
      currency: "EUR",
      paidAt: clock.nowMs(),
    }
    // The cut: the state dies after the journal write, before the period.
    let cut = true
    const deps: BillingDeps = {
      manifest,
      storage,
      clock,
      state: new Proxy(state, {
        get(target, prop, receiver) {
          if (prop === "putPeriod") {
            return async (p: unknown) => {
              if (cut) throw new Error("cut between journal and state")
              return (target as unknown as { putPeriod(p: unknown): Promise<void> }).putPeriod(p)
            }
          }
          return Reflect.get(target, prop, receiver)
        },
      }),
    }
    await expect(applyPayment(deps, fact)).rejects.toThrow(/cut between journal and state/)
    // The invariant: no effect in the journal without its period. The fiat mint
    // alone would be owed money (rule 4); an effect without its period is a
    // paid subscription the state does not know, which is what a cut makes.
    const trace = (await traceOf(storage, "u1", fact.movement)) as { id: string }[]
    expect(trace.filter(e => e.id !== `${fact.movement}:fiat`)).toEqual([])
    expect(await state.listPeriods({ accountId: "u1" })).toEqual([])

    // The cut heals: the replay applies the payment whole, journal and period together.
    cut = false
    const again = await applyPayment({ manifest, storage, clock, state }, fact)
    expect(again.status).toBe("applied")
    const period = await state.getPeriod(fact.movement)
    expect(period?.status).toBe("active")
    expect(period?.offerId).toBe("demo_go_month_eur")
    const repaired = (await traceOf(storage, "u1", fact.movement)) as { id: string }[]
    expect(repaired.some(e => e.id === `${fact.movement}:fiat`)).toBe(true)
    expect(repaired.filter(e => e.id !== `${fact.movement}:fiat`).length).toBeGreaterThan(0)
  })

  it(
    "STORE-COMP-COMMIT on the SQLite store: a repayment lands whole under the repay guard and an over-repay is refused",
    async () => {
      const d = makeCase()
      try {
        const children = [spawnChild(d, 0, { key: "repay", amount: 0 }, "absorb", "repay"), spawnChild(d, 1, { key: "repay", amount: 0 }, "absorb", "repay")]
        await Promise.all([waitFor(d.file("boot-0"), 90_000, "child 0 to boot"), waitFor(d.file("boot-1"), 90_000, "child 1 to boot")])
        writeFileSync(d.file("go"), "1")
        const rs = await Promise.all(children)
        expect(rs[0]!.code, `child 0 exited ${rs[0]!.code}\n${rs[0]!.stderr}`).toBe(0)
        expect(rs[1]!.code, `child 1 exited ${rs[1]!.code}\n${rs[1]!.stderr}`).toBe(0)
        const out = JSON.parse(readFileSync(d.file("result-0.json"), "utf8")) as { exit: number; result: { ok: boolean; debt: number; bought: number; overRefused: boolean } }
        expect(out.exit).toBe(0)
        expect(out.result.ok).toBe(true)
        expect(out.result.debt).toBe(0)
        expect(out.result.bought).toBe(700)
        expect(out.result.overRefused).toBe(true)
      } finally {
        rmSync(d.dir, { recursive: true, force: true })
      }
    },
    120_000,
  )
})
