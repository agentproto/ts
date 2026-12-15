/**
 * The child process of the STORE-CONC cases (run by `concurrence.test.ts`).
 * NOT a test file: vitest does not pick it up. The driver spawns it twice, as
 * two real processes over one SQLite file, each with its own connection — the
 * only honest simulation of two workers that share a store, because the
 * engine's in-process queue stops at the process boundary.
 *
 *   STORE_CONC_DB=<file> STORE_CONC_TMP=<dir> STORE_CONC_INDEX=0 STORE_CONC_PEER=1 \
 *     STORE_CONC_KEY=k STORE_CONC_AMOUNT=6000 STORE_CONC_ASSET=DEMO_CREDITS \
 *     STORE_CONC_SHORTFALL=absorb node <vite-node> concurrence-child.ts
 *
 * It waits for the driver's `go` file (both processes booted), then runs ONE
 * debit through the real engine over its own connection. `loadEvents` writes
 * a `read-<index>` marker AFTER its SQL read; a bare `commit` waits for the
 * peer's marker before it opens its write transaction. Before the
 * per-account unit exists, this pins the interleaving a lost race needs —
 * both processes read the same journal, then both write what they computed
 * from it — instead of leaving it to the scheduler. With the unit, the
 * commit happens inside the winner's transaction and the loser reads fresh
 * state after it, so the marker never gates anything again.
 *
 * The result goes to `<tmp>/result-<index>.json`; the exit code is real: 0
 * when the debit answered, 1 when it rejected.
 */
import { existsSync, mkdirSync, writeFileSync } from "node:fs"
import { DatabaseSync } from "node:sqlite"
import { assertCommitGuard, fold, type Lot, type WalletEvent } from "@agentproto/wallet"
import type { StoragePort } from "@agentproto/wallet/ports"
import { createDebit } from "../spend/index.js"
import { ManualClock } from "../testing/index.js"
import { debtLotId, planCompensation } from "../overdraft.js"

const NOW = Date.UTC(2026, 10, 20, 12, 0, 0)

// The driver passes the scenario through the environment: vite-node owns the
// command line, so flags would be eaten by its own parser.
const env = (name: string): string | undefined => {
  const v = process.env[`STORE_CONC_${name}`]
  return v === undefined || v === "" ? undefined : v
}
const need = (name: string): string => {
  const v = env(name)
  if (!v) throw new Error(`missing STORE_CONC_${name}`)
  return v
}

const DB_PATH = need("DB")
const TMP = need("TMP")
const INDEX = need("INDEX")
const PEER = env("PEER")
const SCENARIO = env("SCENARIO")
const BARRIER_TIMEOUT_MS = 5_000
const WAIT_TIMEOUT_MS = 60_000

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))
const marker = (name: string) => `${TMP}/${name}`
async function waitFor(file: string, timeoutMs: number): Promise<boolean> {
  for (const deadline = Date.now() + timeoutMs; ; await sleep(10)) {
    if (existsSync(file)) return true
    if (Date.now() > deadline) return false
  }
}

/** One SQLite connection = one StoragePort. Guards at commit, in the write transaction. */
class SqliteStorage implements StoragePort {
  private staged: WalletEvent[] | undefined
  private unitAccount: string | undefined

  constructor(
    private readonly db: DatabaseSync,
    private readonly barrier?: { index: string; peer: string },
  ) {}

  private read(accountId: string): WalletEvent[] {
    const rows = this.db.prepare("SELECT payload FROM events WHERE account_id = ? ORDER BY seq").all(accountId) as { payload: string }[]
    return rows.map(r => JSON.parse(r.payload) as WalletEvent)
  }

  private guard(have: WalletEvent[], events: readonly WalletEvent[]): void {
    assertCommitGuard(have, events, NOW)
  }

  async loadEvents(accountId: string): Promise<WalletEvent[]> {
    if (this.staged !== undefined && accountId !== this.unitAccount) throw new Error(`unit is for account ${this.unitAccount}`)
    const base = this.read(accountId)
    // Marker AFTER the read: a commit gated on it proves the peer's read is
    // done, so before the per-account unit exists, both processes read the
    // same journal before either writes.
    if (this.barrier) writeFileSync(marker(`read-${this.barrier.index}`), String(Date.now()))
    return this.staged === undefined ? base : [...base, ...this.staged]
  }

  async loadLots(accountId: string): Promise<Lot[]> {
    return fold(await this.loadEvents(accountId), NOW)
  }

  async loadEventsByKey(accountId: string, key: string): Promise<WalletEvent[]> {
    // The targeted lookup (A-LOOKUP), through loadEvents so the barrier
    // marker and the unit's staged writes behave like every other read; this
    // store keeps no key index, so it filters — same answer at its own cost.
    return (await this.loadEvents(accountId)).filter(e => e.correlationId === key)
  }

  async commit(accountId: string, events: readonly WalletEvent[]): Promise<void> {
    if (this.staged !== undefined) {
      if (accountId !== this.unitAccount) throw new Error(`unit is for account ${this.unitAccount}`)
      this.guard([...this.read(accountId), ...this.staged], events)
      this.staged.push(...events)
      return
    }
    // A bare commit is its own transaction: BEGIN IMMEDIATE takes the database
    // write lock (SQLite has no account rows; one account under test, the
    // database write lock is its row lock), the guard runs on the events the
    // transaction itself reads. The barrier waits for the peer's READ marker:
    // with no unit to serialize the two processes, this is what pins both
    // reads before either write, instead of leaving the race to the scheduler.
    if (this.barrier) await waitFor(marker(`read-${this.barrier.peer}`), BARRIER_TIMEOUT_MS)
    this.db.exec("BEGIN IMMEDIATE")
    try {
      const have = this.read(accountId)
      this.guard(have, events)
      const insert = this.db.prepare("INSERT INTO events (account_id, payload) VALUES (?, ?)")
      for (const e of events) insert.run(accountId, JSON.stringify(e))
      this.db.exec("COMMIT")
    } catch (e) {
      this.db.exec("ROLLBACK")
      throw e
    }
  }

  async spendableBalance(accountId: string, asset: string): Promise<number> {
    const lots = fold(await this.loadEvents(accountId), NOW)
    return lots.filter(l => l.asset === asset).reduce((s, l) => s + Math.max(0, l.remaining - l.reserved), 0)
  }

  /**
   * One unit per account: BEGIN IMMEDIATE holds the database write lock for
   * the whole read-compute-write, so two processes on one account serialize
   * here, at the store, not in any queue. Staged commits flush at the end;
   * a throw rolls the unit back.
   */
  async withAccount<T>(accountId: string, unit: () => Promise<T>): Promise<T> {
    if (this.staged !== undefined) {
      if (accountId !== this.unitAccount) throw new Error(`unit is for account ${this.unitAccount}`)
      return unit()
    }
    this.db.exec("BEGIN IMMEDIATE")
    this.staged = []
    this.unitAccount = accountId
    try {
      const out = await unit()
      const staged = this.staged
      const have = this.read(accountId)
      this.guard(have, staged)
      const insert = this.db.prepare("INSERT INTO events (account_id, payload) VALUES (?, ?)")
      for (const e of staged) insert.run(accountId, JSON.stringify(e))
      this.db.exec("COMMIT")
      return out
    } catch (e) {
      this.db.exec("ROLLBACK")
      throw e
    } finally {
      this.staged = undefined
      this.unitAccount = undefined
    }
  }
}

const ACCOUNT = "acct"
const ASSET = need("ASSET")

/** STORE-COMP-COMMIT on the SQLite store: a repayment lands whole under the repay guard, an over-repay is refused. */
async function runRepay(storage: SqliteStorage): Promise<{ debt: number; bought: number; overRefused: boolean }> {
  const debt = debtLotId(ACCOUNT, ASSET)
  // Seed the debt lot: a mint of 0 with a null floor, then a burn of 300.
  await storage.commit(ACCOUNT, [
    { id: "s0", accountId: ACCOUNT, kind: "mint", asset: ASSET, partitionId: `${ASSET}:debt`, restriction: [], amount: 0, lotId: debt, occurredAt: NOW, cause: "seed", origin: "seed", floor: null },
    { id: "s1", accountId: ACCOUNT, kind: "burn", asset: ASSET, partitionId: `${ASSET}:debt`, restriction: [], amount: 300, lotId: debt, occurredAt: NOW, cause: "seed", origin: "seed" },
  ])
  const journal = await storage.loadEvents(ACCOUNT)
  const landed = [{ id: "c2", accountId: ACCOUNT, kind: "mint", asset: ASSET, partitionId: `${ASSET}:purchased`, restriction: [], amount: 1000, lotId: "BOUGHT", occurredAt: NOW, cause: "pay-1", origin: "pay-1" }] as WalletEvent[]
  const comp = planCompensation(journal, landed, "pay-1", ACCOUNT, NOW)
  await storage.commit(ACCOUNT, [...landed, ...comp])
  const lots = await storage.loadLots(ACCOUNT)
  const debtLot = lots.find(l => l.id === debt)
  const bought = lots.find(l => l.id === "BOUGHT")
  if (debtLot === undefined) throw new Error("the debt lot vanished")
  if (bought === undefined) throw new Error("the bought lot vanished")
  // A repay past the (now zero) debt must be refused as a whole, the credits included.
  let overRefused = false
  try {
    await storage.commit(ACCOUNT, [{ id: "s9", accountId: ACCOUNT, kind: "repay", asset: ASSET, partitionId: `${ASSET}:debt`, restriction: [], amount: 500, lotId: debt, occurredAt: NOW, cause: "pay-1", origin: "pay-1" }])
  } catch {
    overRefused = true
  }
  return { debt: debtLot.remaining, bought: bought.remaining, overRefused }
}

async function main(): Promise<void> {
  mkdirSync(TMP, { recursive: true })
  writeFileSync(marker(`boot-${INDEX}`), String(Date.now()))
  if (!(await waitFor(marker("go"), WAIT_TIMEOUT_MS))) throw new Error("driver never wrote go")

  const db = new DatabaseSync(DB_PATH)
  db.exec("PRAGMA busy_timeout = 30000")
  const barrier = SCENARIO === "repay" ? undefined : PEER === undefined ? undefined : { index: INDEX, peer: PEER }
  const storage = new SqliteStorage(db, barrier)
  if (SCENARIO === "repay") {
    // The repayment is a single-process guard test: only index 0 runs it, index 1 is a silent peer.
    if (INDEX !== "0") {
      writeFileSync(marker(`result-${INDEX}.json`), JSON.stringify({ exit: 0, result: { skipped: true } }))
      return
    }
    const out = await runRepay(storage)
    writeFileSync(marker(`result-${INDEX}.json`), JSON.stringify({ exit: 0, result: { ok: true, ...out } }))
    return
  }
  const engine = createDebit({ storage, clock: new ManualClock(NOW) }, { asset: need("ASSET") })
  const result = await engine.debit({
    accountId: ACCOUNT,
    key: need("KEY"),
    amount: Number(need("AMOUNT")),
    shortfall: need("SHORTFALL") === "absorb" ? "absorb" : "refuse",
  })
  writeFileSync(marker(`result-${INDEX}.json`), JSON.stringify({ exit: 0, result }))
}

try {
  await main()
  process.exit(0)
} catch (e) {
  try {
    writeFileSync(marker(`result-${INDEX}.json`), JSON.stringify({ exit: 1, error: String((e as Error).message ?? e) }))
  } catch {
    // The barrier dir is gone: nothing more to report.
  }
  console.error(e)
  process.exit(1)
}
