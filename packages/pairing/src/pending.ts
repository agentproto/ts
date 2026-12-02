/**
 * A pending pairing: the credential built from the offer handshake (the pair
 * root is already derived client-side), held until the daemon's operator
 * confirms it (AIP-59 §3.7).
 *
 * The pair page must keep waiting across the whole human-confirmation window.
 * If it only keeps the pending secret in page memory, a reload, a discarded
 * tab or a killed webview loses it — and the daemon is left with a half-made
 * pairing (confirmed in `pairings.json`, no client that can ever claim it).
 * Persisting this record lets the page resume the wait after a reload.
 *
 * Storing it early grants NOTHING: the daemon refuses every request on a
 * pending pairing (`pairing_pending`, 403) until it is confirmed, and it does
 * not even park a reconnect channel for it. The record becomes a usable
 * credential only when the pair page writes it to the CREDENTIAL store after
 * `connect()` has actually opened (i.e. after the confirmation). It lives in
 * its own store/database so it is never listed or used as a credential.
 */

import type { PairCredential } from "./credential.js"

/** The client's first-handshake fingerprint and its short code, both shown on
 *  the phone and on the daemon while the pairing waits for confirmation. */
export interface PendingPairingRecord {
  /** Store key: the daemon fingerprint (same as the eventual credential id). */
  id: string
  /** The credential, already built from the handshake's pair root. */
  credential: PairCredential
  /** Offer expiry (ISO-8601). After this the daemon has dropped the pending
   *  pairing and this record is stale; the page must not resume it. */
  expiresAt: string
  /** Short, human-comparable client code (AIP-59 §3.7). */
  code: string
  /** This client's first-handshake fingerprint. */
  clientFingerprint: string
  /** The recovery record to install when the pairing is confirmed and the
   *  credential is persisted. */
  recovery?: import("./recovery.js").RecoveryRecord
  /** ISO-8601 when this pending record was written. */
  createdAt: string
}

export interface PendingPairingStore {
  get(id: string): Promise<PendingPairingRecord | undefined>
  /** Insert or replace (keyed by `id`). */
  put(record: PendingPairingRecord): Promise<void>
  /** Returns whether something was removed. */
  delete(id: string): Promise<boolean>
  list(): Promise<PendingPairingRecord[]>
}

/** Minimal shape check for a record read back from storage. */
export function isPendingPairingRecord(value: unknown): value is PendingPairingRecord {
  if (!value || typeof value !== "object") return false
  const r = value as Partial<PendingPairingRecord>
  const c = r.credential as Partial<PairCredential> | undefined
  return (
    typeof r.id === "string" &&
    typeof r.expiresAt === "string" &&
    typeof r.code === "string" &&
    typeof r.clientFingerprint === "string" &&
    typeof r.createdAt === "string" &&
    !!c &&
    typeof c.id === "string" &&
    typeof c.fingerprint === "string"
  )
}

/** In-memory store (tests, or a page that must not persist). */
export function createMemoryPendingPairingStore(initial: PendingPairingRecord[] = []): PendingPairingStore {
  const byId = new Map(initial.map(r => [r.id, r]))
  return {
    async get(id) {
      return byId.get(id)
    },
    async put(record) {
      byId.set(record.id, record)
    },
    async delete(id) {
      return byId.delete(id)
    },
    async list() {
      return [...byId.values()]
    },
  }
}

export interface IndexedDbPendingPairingStoreOptions {
  /** Database name. Default `agentproto-pair-pending` — deliberately distinct
   *  from the credential database so a pending pairing is never read as one. */
  dbName?: string
  /** Object store name. Default `pending`. */
  storeName?: string
  /** The IndexedDB factory. Default `globalThis.indexedDB` (window or worker). */
  indexedDB?: IDBFactory
}

/**
 * IndexedDB-backed pending store. Like the credential store, the pair root is
 * a non-extractable `CryptoKey` and survives reload by structured clone. The
 * separate database keeps a pending pairing out of `CredentialStore.list()`.
 */
export function createIndexedDbPendingPairingStore(
  opts: IndexedDbPendingPairingStoreOptions = {},
): PendingPairingStore {
  const dbName = opts.dbName ?? "agentproto-pair-pending"
  const storeName = opts.storeName ?? "pending"
  let dbPromise: Promise<IDBDatabase> | null = null

  const open = (): Promise<IDBDatabase> => {
    if (dbPromise) return dbPromise
    const factory = opts.indexedDB ?? globalThis.indexedDB
    if (!factory) return Promise.reject(new Error("IndexedDB is not available in this context"))
    dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
      const req = factory.open(dbName, 1)
      req.onupgradeneeded = () => {
        if (!req.result.objectStoreNames.contains(storeName)) {
          req.result.createObjectStore(storeName, { keyPath: "id" })
        }
      }
      req.onsuccess = () => resolve(req.result)
      req.onerror = () => reject(req.error ?? new Error("IndexedDB open failed"))
    })
    dbPromise.catch(() => {
      dbPromise = null
    })
    return dbPromise
  }

  const run = async <T>(mode: IDBTransactionMode, op: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> => {
    const db = await open()
    return new Promise<T>((resolve, reject) => {
      const tx = db.transaction(storeName, mode)
      const req = op(tx.objectStore(storeName))
      tx.oncomplete = () => resolve(req.result)
      tx.onerror = () => reject(tx.error ?? req.error ?? new Error("IndexedDB request failed"))
      tx.onabort = () => reject(tx.error ?? new Error("IndexedDB transaction aborted"))
    })
  }

  return {
    async get(id) {
      const value = await run<PendingPairingRecord | undefined>("readonly", s => s.get(id))
      return isPendingPairingRecord(value) ? value : undefined
    },
    async put(record) {
      await run("readwrite", s => s.put(record))
    },
    async delete(id) {
      const existing = await run<number>("readonly", s => s.count(id))
      if (existing === 0) return false
      await run("readwrite", s => s.delete(id))
      return true
    },
    async list() {
      const rows = await run<unknown[]>("readonly", s => s.getAll())
      return rows.filter(isPendingPairingRecord)
    },
  }
}
