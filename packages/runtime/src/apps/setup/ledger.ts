/**
 * App setup ledger: one record per `(app, workspace, user)`, stored through
 * the provider-kit setup ledger (`~/.agentproto/setup/<slug>.json`, 0600).
 * Holds statuses, fingerprints, slot names and non-secret answers; never a
 * secret value, a token or a pairing identity.
 */

import { makeSetupLedger, type SetupLedger, type SetupLedgerRecord, type SetupLedgerStep } from "@agentproto/provider-kit"

export interface AppSetupKey {
  appId: string
  workspaceId: string
  userId: string
}

/** Ledger slug: flat (no `/`), and unlike a harness slug it carries the `app.` prefix. */
export function appSetupSlug(key: AppSetupKey): string {
  const e = (s: string): string => encodeURIComponent(s).replace(/\./g, "%2E")
  return `app.${e(key.appId)}.${e(key.workspaceId)}.${e(key.userId)}`
}

export interface AppSetupStore {
  read(): Promise<SetupLedgerRecord | null>
  write(record: SetupLedgerRecord): Promise<void>
}

const chains = new Map<string, Promise<unknown>>()

/** Serialises runs on one ledger slug inside this process. */
export function withSetupLock<T>(slug: string, fn: () => Promise<T>): Promise<T> {
  const prev = chains.get(slug) ?? Promise.resolve()
  const next = prev.then(fn, fn)
  chains.set(slug, next.catch(() => undefined))
  return next
}

export function makeAppSetupStore(key: AppSetupKey, ledger: SetupLedger = makeSetupLedger()): AppSetupStore & { slug: string } {
  const slug = appSetupSlug(key)
  return {
    slug,
    read: () => ledger.read(slug),
    write: record => ledger.write(slug, { ...record, slug, appId: key.appId, workspaceId: key.workspaceId, userId: key.userId }),
  }
}

/** A step entry that counts as `done`: a record written before the extended format has no status. */
export function entryStatus(entry: SetupLedgerStep): NonNullable<SetupLedgerStep["status"]> {
  return entry.status ?? "done"
}
