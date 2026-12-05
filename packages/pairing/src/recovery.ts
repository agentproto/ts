/**
 * Getting a pairing back after the browser lost its key.
 *
 * The credential (pair root, pinned daemon keys) lives in one IndexedDB
 * database. A webview that does not keep site data, or a browser eviction,
 * empties it while the daemon still holds the pairing. To reattach WITHOUT a
 * new QR, first contact also registers a random RECOVERY secret that the page
 * keeps redundantly (a cookie and a separate IndexedDB store, see the pair page)
 * together with the public material needed to dial: that is a `RecoveryRecord`.
 *
 * Security model (see `@agentproto/pairing-host`, "Recovery"):
 *   - The daemon fingerprint is not a secret and proves nothing. What proves
 *     possession is the secret: its `auth` token travels sealed in the hello
 *     (only the daemon can open it); the daemon keeps only a hash of it.
 *   - The recovery handshake generates a fresh key (pair root), and announces
 *     the NEXT secret in the same sealed hello. The daemon swaps both in one
 *     step: old key invalid, old secret spent.
 *   - Write-ahead: the next secret is stored BEFORE the hello that announces
 *     it is sent (`pending`), so a crash between the daemon's rotation and our
 *     own write loses nothing; the following attempt tries `secret`, then the
 *     `pending` ones. It is written only once a broker socket is open: an
 *     attempt that cannot even reach the rendezvous (DNS, reset, 429) cannot
 *     make the daemon rotate, so it must not push older secrets out.
 *   - Everything stays pinned: the record's X25519 key must hash to the daemon
 *     fingerprint, and the daemon's Ed25519 signature is verified by the
 *     handshake against the record's key.
 */

import {
  derivePairRoot,
  deriveRecoveryTokens,
  identityFingerprint,
  importPairRootKey,
  PAIR_VERSION,
  recoveryRegistration,
  base64UrlEncode,
} from "@agentproto/secrets/pairing/browser"
import { daemonNameFromHello, defaultWebSocket, openChannel, type ChannelTimeouts, type WebSocketConstructor } from "./channel.js"
import type { CredentialStore, PairCredential } from "./credential.js"
import { errMsg, revokedError, TunnelClientError } from "./errors.js"

/** What survives the loss of the credential. `secret` is the only secret. */
export interface RecoveryRecord {
  /** Record format. */
  v: 1
  /** Daemon fingerprint (the credential `id`). */
  fingerprint: string
  /** Daemon display name. */
  name: string
  /** Label this device announces. */
  clientName: string
  daemonX25519Pub: string
  daemonEd25519Pub: string
  rendezvousUrl: string
  /** Recovery secret (base64url, 256 bits). */
  secret: string
  /** Secrets announced by attempts that were interrupted before the outcome was
   *  stored (the daemon may or may not have switched to them). Oldest first. */
  pending?: string[]
}

/** Where a `RecoveryRecord` is kept. Several are combined for redundancy. */
export interface RecoveryStore {
  get(fingerprint: string): Promise<RecoveryRecord | undefined>
  put(record: RecoveryRecord): Promise<void>
  delete(fingerprint: string): Promise<void>
}

/**
 * How many announced-but-unconfirmed secrets are kept. The daemon rotates to
 * the one announced by the attempt it processed, so dropping that secret
 * makes the record useless for good. Each attempt whose hello may have been
 * sent adds one, so a short list lost the live secret after a couple of
 * retries against a slow daemon (its reply lost, the next attempts timing
 * out). 16 x 43 chars still fits a cookie with room to spare.
 */
export const MAX_PENDING = 16

/** 256 random bits, base64url. */
export function generateRecoverySecret(): string {
  const bytes = new Uint8Array(32)
  globalThis.crypto.getRandomValues(bytes)
  return base64UrlEncode(bytes)
}

export function isRecoveryRecord(v: unknown): v is RecoveryRecord {
  if (typeof v !== "object" || v === null) return false
  const r = v as Record<string, unknown>
  const str = (k: string): boolean => typeof r[k] === "string" && (r[k] as string).length > 0
  return (
    r["v"] === 1 &&
    str("fingerprint") &&
    str("name") &&
    str("clientName") &&
    str("daemonX25519Pub") &&
    str("daemonEd25519Pub") &&
    str("rendezvousUrl") &&
    str("secret") &&
    (r["pending"] === undefined ||
      (Array.isArray(r["pending"]) && r["pending"].every(x => typeof x === "string" && x.length > 0)))
  )
}

export function createMemoryRecoveryStore(initial: RecoveryRecord[] = []): RecoveryStore {
  const byId = new Map(initial.map(r => [r.fingerprint, r]))
  return {
    async get(id) {
      return byId.get(id)
    },
    async put(record) {
      byId.set(record.fingerprint, record)
    },
    async delete(id) {
      byId.delete(id)
    },
  }
}

/** Writes go to every store (failures of one don't stop the others); reads
 *  return the first valid record. A store that throws counts as empty. */
export function combineRecoveryStores(...stores: RecoveryStore[]): RecoveryStore {
  return {
    async get(id) {
      for (const s of stores) {
        try {
          const r = await s.get(id)
          if (r && isRecoveryRecord(r) && r.fingerprint === id) return r
        } catch {
          /* try the next one */
        }
      }
      return undefined
    },
    async put(record) {
      const results = await Promise.allSettled(stores.map(s => s.put(record)))
      if (results.length > 0 && results.every(r => r.status === "rejected")) {
        throw new Error("no recovery store accepted the write")
      }
    },
    async delete(id) {
      await Promise.allSettled(stores.map(s => s.delete(id)))
    },
  }
}

/** A dedicated IndexedDB database (`agentproto-pair-recovery`), apart from the
 *  credential store's, so a partial wipe of one does not take the other. */
export function createIndexedDbRecoveryStore(
  opts: { dbName?: string; indexedDB?: IDBFactory } = {},
): RecoveryStore {
  const dbName = opts.dbName ?? "agentproto-pair-recovery"
  const storeName = "records"
  let dbPromise: Promise<IDBDatabase> | null = null
  const open = (): Promise<IDBDatabase> => {
    if (dbPromise) return dbPromise
    const factory = opts.indexedDB ?? globalThis.indexedDB
    if (!factory) return Promise.reject(new Error("IndexedDB is not available in this context"))
    dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
      const req = factory.open(dbName, 1)
      req.onupgradeneeded = () => {
        if (!req.result.objectStoreNames.contains(storeName)) {
          req.result.createObjectStore(storeName, { keyPath: "fingerprint" })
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
  const run = async <T>(mode: IDBTransactionMode, op: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> => {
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
      const r = await run<unknown>("readonly", s => s.get(id))
      return isRecoveryRecord(r) ? r : undefined
    },
    async put(record) {
      await run("readwrite", s => s.put(record))
    },
    async delete(id) {
      await run("readwrite", s => s.delete(id))
    },
  }
}

export interface RecoverOptions extends ChannelTimeouts {
  /** Where the recovery record lives (read, write-ahead, rotated). */
  recoveryStore: RecoveryStore
  /** Where the recovered credential goes. */
  store?: CredentialStore
  WebSocket?: WebSocketConstructor
  now?: () => number
}

/**
 * Reattach to the daemon of `record` without a QR. Tries the record's secret,
 * then (only after an interrupted rotation) the `pending` ones. On success returns
 * the new credential (fresh pair root, stored when `opts.store` is given) and
 * the rotated record is persisted. Throws `TunnelClientError`: `revoked` (the
 * daemon says this device was unpaired; the record is deleted) or `offline` for
 * anything else (the record is kept: the daemon may just be away).
 */
export async function recoverPairing(record: RecoveryRecord, opts: RecoverOptions): Promise<PairCredential> {
  if (!isRecoveryRecord(record)) throw new TunnelClientError("pairing_failed", "invalid recovery record")
  // The pinned key must be the daemon this record names.
  if ((await identityFingerprint(record.daemonX25519Pub)) !== record.fingerprint) {
    throw new TunnelClientError("pairing_failed", "recovery record does not match its daemon fingerprint")
  }
  const WebSocketImpl = opts.WebSocket ?? defaultWebSocket()
  const now = opts.now ?? Date.now
  const nextSecret = generateRecoverySecret()
  const next = await recoveryRegistration(nextSecret)
  const candidates = [record.secret, ...(record.pending ?? [])]
  // Write-ahead, before the first hello that announces `nextSecret` is sent —
  // and only then: see "Write-ahead" above.
  let announced = false
  const writeAhead = async (): Promise<void> => {
    if (announced) return
    await opts.recoveryStore.put({ ...record, pending: [...(record.pending ?? []), nextSecret].slice(-MAX_PENDING) })
    announced = true
  }

  let lastErr: unknown
  for (const secret of candidates) {
    try {
      const { route, auth } = await deriveRecoveryTokens(secret)
      const ch = await openChannel({
        rendezvousUrl: record.rendezvousUrl,
        route,
        auth,
        daemonX25519Pub: record.daemonX25519Pub,
        daemonEd25519Pub: record.daemonEd25519Pub,
        clientName: record.clientName,
        WebSocket: WebSocketImpl,
        recovery: next,
        beforeHello: writeAhead,
        ...(opts.dialTimeoutMs !== undefined ? { dialTimeoutMs: opts.dialTimeoutMs } : {}),
        ...(opts.handshakeTimeoutMs !== undefined ? { handshakeTimeoutMs: opts.handshakeTimeoutMs } : {}),
        ...(opts.greetingTimeoutMs !== undefined ? { greetingTimeoutMs: opts.greetingTimeoutMs } : {}),
      })
      if (ch.greeting.kind === "revoked") {
        ch.sink.close("revoked")
        await opts.recoveryStore.delete(record.fingerprint).catch(() => {})
        throw revokedError(record.name)
      }
      if (ch.greeting.kind === "outdated") {
        ch.sink.close("outdated")
        throw new TunnelClientError("protocol_outdated", "the daemon speaks an older pairing protocol")
      }
      const hello = ch.greeting.hello
      const root = await derivePairRoot(ch.session)
      ch.sink.close("recovery complete")
      const nowIso = new Date(now()).toISOString()
      const credential: PairCredential = {
        protocol: PAIR_VERSION,
        id: record.fingerprint,
        fingerprint: record.fingerprint,
        name: daemonNameFromHello(hello, record.name),
        clientName: record.clientName,
        daemonX25519Pub: record.daemonX25519Pub,
        daemonEd25519Pub: record.daemonEd25519Pub,
        rendezvousUrl: record.rendezvousUrl,
        pairRoot: await importPairRootKey(root),
        createdAt: nowIso,
        lastSeen: nowIso,
      }
      await opts.store?.put(credential)
      // The daemon has rotated: the announced secret is now the only valid one.
      const { pending: _spent, ...rest } = record
      await opts.recoveryStore.put({ ...rest, secret: nextSecret, name: credential.name })
      return credential
    } catch (err) {
      if (err instanceof TunnelClientError && (err.code === "revoked" || err.code === "protocol_outdated")) throw err
      lastErr = err
    }
  }
  throw new TunnelClientError(
    "offline",
    `could not recover the pairing with ${record.name}: ${errMsg(lastErr)}`,
    { cause: lastErr },
  )
}
