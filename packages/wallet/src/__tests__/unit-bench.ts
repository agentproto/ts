/**
 * Manual bench, NOT a vitest file: the two serialization mechanisms of the
 * per-account unit, measured against the reference in-memory adapter over one
 * shared `MemoryStore` (the numbers cited in the STORE-CONC pull request come
 * from a run of this file). Run it with:
 *
 *   pnpm --filter @agentproto/wallet exec vite-node src/__tests__/unit-bench.ts
 *
 * What it measures: `lock` holds the account for the whole unit, so concurrent
 * units queue; `version` lets every body run and re-runs the ones whose
 * journal version moved at flush. Same bodies, same store, same workers; only
 * the mechanism differs. A `withAccount` body here is what an engine's
 * read-compute-write is: read the journal (a fold), stage a small burn.
 */
import type { WalletEvent } from "../fold.js"
import { InMemoryStorage, MemoryStore, type UnitMode } from "./in-memory-storage.js"

const NOW = Date.UTC(2026, 10, 20, 12, 0, 0)
const CREDIT = "BENCH_CREDITS"

function mint(accountId: string, amount: number): WalletEvent {
  return { id: `m-${accountId}`, accountId, kind: "mint", asset: CREDIT, partitionId: `${CREDIT}:main`, restriction: [], amount, lotId: `L-${accountId}`, occurredAt: NOW }
}
function burn(accountId: string, n: number): WalletEvent {
  return { id: `u${n}:burn:L-${accountId}`, accountId, kind: "burn", asset: CREDIT, partitionId: `${CREDIT}:main`, restriction: [], amount: 1, lotId: `L-${accountId}`, occurredAt: NOW }
}

interface Result {
  mode: UnitMode
  accounts: number
  workers: number
  units: number
  ms: number
  bodyRuns: number
  retries: number
}

async function scenario(mode: UnitMode, accounts: number, workers: number, units: number): Promise<Result> {
  const db = new MemoryStore()
  const accountIds = Array.from({ length: accounts }, (_, i) => `acct-${i}`)
  const seeder = new InMemoryStorage(NOW, { store: db })
  for (const a of accountIds) await seeder.commit(a, [mint(a, 1_000_000)])

  // One connection per worker: several connections over one store, the shape
  // the STORE-CONC cases play. The version rows get a generous retry budget
  // (1000, not the default 5): with the default, one contended account
  // exhausts the retries outright — a unit lost its race 6 times in a row on
  // the first run of this bench — which is itself a finding, reported in the
  // pull request, not a number this table shows.
  const conns = Array.from({ length: workers }, () => new InMemoryStorage(NOW, { store: db, unitMode: mode, maxRetries: 1000 }))
  let issued = 0
  let bodyRuns = 0
  const t0 = performance.now()
  await Promise.all(
    conns.map(async conn => {
      for (;;) {
        const n = issued++
        if (n >= units) break
        const accountId = accountIds[n % accountIds.length]!
        // The body is what a retried unit re-runs: count every invocation.
        await conn.withAccount(accountId, async () => {
          bodyRuns++
          await conn.loadEvents(accountId)
          await conn.commit(accountId, [burn(accountId, n)])
        })
      }
    }),
  )
  const ms = performance.now() - t0
  return { mode, accounts, workers, units, ms, bodyRuns, retries: bodyRuns - units }
}

async function main(): Promise<void> {
  const units = 400
  const scenarios: [UnitMode, number, number][] = [
    ["lock", 1, 16],
    ["version", 1, 16],
    ["lock", 8, 16],
    ["version", 8, 16],
    ["lock", 8, 1],
    ["version", 8, 1],
  ]
  const rows: Result[] = []
  for (const [mode, accounts, workers] of scenarios) {
    // Three runs each; the median is the number to read.
    const runs: number[] = []
    let median: Result | undefined
    for (let i = 0; i < 3; i++) {
      const r = await scenario(mode, accounts, workers, units)
      runs.push(r.ms)
      median = r
    }
    const sorted = [...runs].sort((a, b) => a - b)
    const mid = sorted[1]!
    rows.push({ ...median!, ms: mid })
  }
  console.log(`${units} units per scenario, median of 3 runs, one shared in-memory store`)
  console.log("mode     accounts workers   ms  units/s  retries")
  for (const r of rows) {
    console.log(
      `${r.mode.padEnd(8)} ${String(r.accounts).padStart(8)} ${String(r.workers).padStart(7)} ${String(Math.round(r.ms)).padStart(4)}  ${String(Math.round((r.units / r.ms) * 1000)).padStart(7)}  ${String(r.retries).padStart(7)}`,
    )
  }
}

await main()
