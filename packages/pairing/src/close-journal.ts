/**
 * The client's small local journal of why its channels ended.
 *
 * A channel that dies right after it came up leaves no trace on the phone and
 * only a bare "transport.closed" on the daemon. The client therefore notes the
 * cause itself (WebSocket code and reason, keepalive, decrypt failure, page
 * lifecycle events), keeps the last few entries here, and seals them into its
 * next hello (`closeReports`) so the daemon can log them.
 *
 * Diagnostic only: every operation is best-effort and must never fail a
 * connection.
 */

import { MAX_CLOSE_REPORTS, type ClientCloseReport } from "@agentproto/secrets/pairing/browser"

export interface CloseJournalState {
  /** Reports not yet delivered to the daemon (oldest first). */
  entries: ClientCloseReport[]
  /** The channel that is up right now. Still present at the next load means
   *  the page or worker ended without closing it (a reload, a killed tab). */
  open?: { at: string; alive: string; ctx?: string }
}

export interface CloseJournal {
  load(): Promise<CloseJournalState>
  save(state: CloseJournalState): Promise<void>
}

export function createMemoryCloseJournal(initial: CloseJournalState = { entries: [] }): CloseJournal {
  let state = structuredCloneState(initial)
  return {
    async load() {
      return structuredCloneState(state)
    },
    async save(next) {
      state = structuredCloneState(next)
    },
  }
}

function structuredCloneState(s: CloseJournalState): CloseJournalState {
  return JSON.parse(JSON.stringify(s)) as CloseJournalState
}

/** Keep the newest entries only. */
export function trimReports(entries: ClientCloseReport[]): ClientCloseReport[] {
  return entries.slice(-MAX_CLOSE_REPORTS)
}

export interface IndexedDbCloseJournalOptions {
  dbName?: string
  storeName?: string
  indexedDB?: IDBFactory
}

/**
 * IndexedDB-backed journal. `key` separates writers that share an origin (the
 * window and the service worker each keep their own entry).
 */
export function createIndexedDbCloseJournal(key: string, opts: IndexedDbCloseJournalOptions = {}): CloseJournal {
  const dbName = opts.dbName ?? "agentproto-pair-diag"
  const storeName = opts.storeName ?? "close-journal"
  let dbPromise: Promise<IDBDatabase> | null = null
  const open = (): Promise<IDBDatabase> => {
    if (dbPromise) return dbPromise
    const factory = opts.indexedDB ?? globalThis.indexedDB
    if (!factory) return Promise.reject(new Error("IndexedDB is not available in this context"))
    dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
      const req = factory.open(dbName, 1)
      req.onupgradeneeded = () => {
        if (!req.result.objectStoreNames.contains(storeName)) req.result.createObjectStore(storeName, { keyPath: "key" })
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
    async load() {
      const row = await run<{ key: string; state: CloseJournalState } | undefined>("readonly", s => s.get(key))
      const state = row?.state
      return { entries: Array.isArray(state?.entries) ? state.entries : [], ...(state?.open ? { open: state.open } : {}) }
    },
    async save(state) {
      await run("readwrite", s => s.put({ key, state }))
    },
  }
}

/** What the page-lifecycle observer saw during one channel's life. */
export interface LifecycleObserver {
  /** `window`/`worker`, `nav:reload`, and `visibility:hidden@1200ms,pagehide@1500ms`-style events. */
  context(): string
  stop(): void
}

interface EventTargetLike {
  addEventListener(type: string, handler: () => void): void
  removeEventListener(type: string, handler: () => void): void
}

const LIFECYCLE_EVENTS = ["pagehide", "pageshow", "freeze", "resume", "online", "offline", "beforeunload"] as const

/** An optional browser global, read untyped (absent in a worker or Node). */
function readGlobal<T>(key: string): T | undefined {
  return Reflect.get(globalThis, key)
}

/**
 * Watch the page lifecycle while a channel is up. In a service worker there is
 * nothing to observe beyond the context itself. `onEvent` lets the caller
 * persist a hint right away (a page may die before its WebSocket reports).
 */
export function observeLifecycle(now: () => number, onEvent?: (context: string) => void): LifecycleObserver {
  const win = readGlobal<Partial<EventTargetLike>>("window") ?? {}
  const doc = readGlobal<Partial<EventTargetLike> & { visibilityState?: string }>("document")
  const perf = readGlobal<{ getEntriesByType?: (t: string) => ArrayLike<{ type?: string }> }>("performance")
  const worker = doc === undefined
  const startedAt = now()
  const events: string[] = []
  const cleanups: Array<() => void> = []
  let nav = ""
  try {
    const type = perf?.getEntriesByType?.("navigation")?.[0]?.type
    if (type && type !== "navigate") nav = `nav:${type}`
  } catch {
    /* ignore */
  }
  const context = (): string =>
    [worker ? "worker" : "window", nav, ...events].filter(Boolean).join(",").slice(0, 120)
  const note = (name: string): void => {
    if (events.length < 6) events.push(`${name}@${Math.max(0, now() - startedAt)}ms`)
    onEvent?.(context())
  }
  if (!worker) {
    for (const name of LIFECYCLE_EVENTS) {
      const handler = (): void => note(name)
      win.addEventListener?.(name, handler)
      cleanups.push(() => win.removeEventListener?.(name, handler))
    }
    const visibility = (): void => note(`visibility:${doc?.visibilityState ?? "?"}`)
    doc?.addEventListener?.("visibilitychange", visibility)
    cleanups.push(() => doc?.removeEventListener?.("visibilitychange", visibility))
  }
  return { context, stop: () => cleanups.forEach(c => c()) }
}
