/**
 * Account health: a persistent circuit breaker per REAL auth profile.
 *
 * The daemon used to have no memory of "this account is empty until such a
 * date": every spawn retried an account known to be spent, and `model-cooldowns.ts`
 * (per model, in memory, 10 to 60 min) says nothing about a wallet. This module
 * records, in `~/.agentproto/account-health.json`, which profiles are
 * `exhausted` and until when. Keys are real `profileRef`s, never `slot:` refs.
 *
 * States, derived at read time from the file and the clock:
 *   - `ok`         no entry;
 *   - `exhausted`  an entry whose `until` is still in the future: the account
 *                  is closed, nothing should be started on it;
 *   - `probing`    an entry whose `until` has passed: the account is eligible
 *                  again and the next real use is the trial. No manual
 *                  unblock is ever needed after a renewal.
 *
 * `until` comes, in decreasing order of trust, from a quota reader's
 * `resetsAt` (`untilBasis` `provider`, or `probe` for an undocumented
 * surface), from the provider's own message (`observed`: "resets in 1d 9h",
 * "resets 12pm (Europe/Paris)", "try again at ...", Retry-After), or from a
 * backoff on `strikes` (`estimated`: 30 min, 2 h, 6 h, then 24 h at most).
 * `untilBasis` reuses the AIP-67 `basis` vocabulary, since it answers the same
 * question: where this figure came from. A successful turn on the account
 * clears the entry; a new failure of the same kind while it is `probing` adds
 * a strike and a fresh `until`.
 *
 * Same persistence style as `remaining-quota-store.ts`: versioned file, mode
 * 0600, atomic replace, a read that never throws. `dir` is injectable so tests
 * round-trip against a temp directory.
 */
import { agentprotoHome } from "../agentproto-home.js"
import { mkdir, readFile, rename, writeFile } from "node:fs/promises"
import { join } from "node:path"
import {
  accountHealthFileSchema,
  createHealthEngine,
  emptyHealthFile,
  type AccountHealthFile,
  type AccountHealthStore,
  type AccountHealthView,
  type HealthStore,
  type MarkExhaustedInput,
} from "@agentproto/accounts"

// The rules (states, strikes, backoff, message parsing, quota reconcile) live in `@agentproto/accounts`.
// This module is the daemon's ADAPTER: the file `~/.agentproto/account-health.json` behind the
// engine's `HealthStore` port. Names and behaviour are unchanged for every caller.
export {
  ACCOUNT_BACKOFF_MS,
  ACCOUNT_UNTIL_BASES,
  MAX_ACCOUNT_UNTIL_MS,
  backoffMsForStrikes,
  isAccountClosed,
  isPerAddressCapMessage,
  parseExhaustionUntil,
  reconcileHealthFromQuota,
} from "@agentproto/accounts"
export type {
  AccountHealthEntry,
  AccountHealthFile,
  AccountHealthStore,
  AccountHealthView,
  AccountUntilBasis,
  MarkExhaustedInput,
  QuotaWindowFigure,
} from "@agentproto/accounts"

export interface AccountHealthOptions {
  /** Overrides `~/.agentproto` (tests inject a temp dir). */
  dir?: string
  /** Clock, injectable for tests. */
  now?: () => number
}

function healthDir(opts?: AccountHealthOptions): string {
  return opts?.dir ?? agentprotoHome()
}

export function accountHealthPath(opts?: AccountHealthOptions): string {
  return join(healthDir(opts), "account-health.json")
}

const nowOf = (opts?: AccountHealthOptions): number => (opts?.now ?? Date.now)()

/** Read the whole file. A missing, corrupt or version-mismatched file reads as
 *  empty: a half-written health file must never stop a spawn. Never throws. */
export async function loadAccountHealth(opts?: AccountHealthOptions): Promise<AccountHealthFile> {
  try {
    return accountHealthFileSchema.parse(JSON.parse(await readFile(accountHealthPath(opts), "utf8")))
  } catch {
    return emptyHealthFile()
  }
}

// Writes are read-modify-write on one small file: serialise them per path so
// two sessions failing together cannot lose each other's entry.
const writeChains = new Map<string, Promise<unknown>>()

/** The `HealthStore` port over the daemon's health file (mode 0600, atomic replace). */
export function createFileHealthStore(opts?: AccountHealthOptions): HealthStore {
  const path = accountHealthPath(opts)
  return {
    read: () => loadAccountHealth(opts),
    update<T>(fn: (file: AccountHealthFile) => { next: AccountHealthFile | undefined; result: T }): Promise<T> {
      const run = async (): Promise<T> => {
        const file = await loadAccountHealth(opts)
        const { next, result } = fn(file)
        if (next) {
          await mkdir(healthDir(opts), { recursive: true })
          const tmp = `${path}.${process.pid}.tmp`
          await writeFile(tmp, JSON.stringify(next, null, 2) + "\n", { encoding: "utf8", mode: 0o600 })
          await rename(tmp, path)
        }
        return result
      }
      const prev = writeChains.get(path) ?? Promise.resolve()
      const job = prev.then(run, run)
      writeChains.set(path, job.catch(() => undefined))
      return job
    },
  }
}

function engineOf(opts?: AccountHealthOptions): AccountHealthStore {
  return createHealthEngine({
    store: createFileHealthStore(opts),
    clock: { now: () => nowOf(opts) },
  })
}

/** Health of one account: `undefined` means `ok` (no entry). A `probing`
 *  account is returned too, so a caller can show it, but it is eligible. */
export function accountHealthOf(
  profileRef: string,
  opts?: AccountHealthOptions,
): Promise<AccountHealthView | undefined> {
  return engineOf(opts).get(profileRef)
}

/** Every account with an entry, soonest `until` first. */
export function listAccountHealth(opts?: AccountHealthOptions): Promise<AccountHealthView[]> {
  return engineOf(opts).list()
}

/** The closed accounts only, for `daemon_health`. */
export async function exhaustedAccounts(opts?: AccountHealthOptions): Promise<AccountHealthView[]> {
  return (await listAccountHealth(opts)).filter(v => v.state === "exhausted")
}

/** Close an account (see the engine's `mark` for the strike and backoff rules). */
export function markAccountExhausted(
  profileRef: string,
  input: MarkExhaustedInput,
  opts?: AccountHealthOptions,
): Promise<AccountHealthView> {
  return engineOf(opts).mark(profileRef, input)
}

/** Forget an account's entry (a recharge, or a successful turn). Returns
 *  whether there was one. Writes nothing when there was none. */
export function clearAccountHealth(profileRef: string, opts?: AccountHealthOptions): Promise<boolean> {
  return engineOf(opts).clear(profileRef)
}

/** The store over `~/.agentproto/account-health.json` (or `opts.dir`). */
export function createAccountHealthStore(opts?: AccountHealthOptions): AccountHealthStore {
  return engineOf(opts)
}
