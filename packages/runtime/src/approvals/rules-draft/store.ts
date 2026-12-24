/**
 * Where drafts are kept: in memory, immutable, a few minutes, one alive per owner (a new one replaces the old), and a ceiling on the whole.
 * A restart loses them all, and that is the point: a draft is never applied late. The store holds content only; what may be done with a
 * draft, and who may do it, is decided elsewhere.
 */

import { randomBytes } from "node:crypto"

import type { Draft } from "./draft.js"

export const DRAFT_TTL_MS = 10 * 60_000
/** The most drafts alive at once, all owners together. */
export const DRAFT_MAX = 16
/** How many expired or replaced ids are remembered, to say "expired" rather than "unknown". */
const REMEMBERED = 32

export type DraftLookup =
  | { state: "live"; draft: Draft }
  | { state: "expired" }
  | { state: "replaced" }
  | { state: "unknown" }

export interface DraftStore {
  /** A fresh id for the next draft. */
  newId(): string
  /** Keeps `draft` for its owner, replacing the one that owner had. Undefined when the store is full of other owners' drafts. */
  put(draft: Draft): Draft | undefined
  lookup(id: string): DraftLookup
  /** The draft alive for this owner, if any. */
  current(owner: string): Draft | undefined
  /** Drops a draft (no longer needed). */
  drop(id: string): void
  readonly ttlMs: number
  readonly now: () => number
}

const deepFreeze = <T>(value: T): T => {
  if (typeof value === "object" && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const v of Object.values(value)) deepFreeze(v)
  }
  return value
}

export function createDraftStore(opts: { now?: () => number; ttlMs?: number; max?: number } = {}): DraftStore {
  const now = opts.now ?? (() => Date.now())
  const ttlMs = opts.ttlMs ?? DRAFT_TTL_MS
  const max = opts.max ?? DRAFT_MAX
  const live = new Map<string, Draft>()
  const gone = new Map<string, "expired" | "replaced">()
  const remember = (id: string, why: "expired" | "replaced"): void => {
    gone.set(id, why)
    while (gone.size > REMEMBERED) gone.delete(gone.keys().next().value as string)
  }
  const sweep = (): void => {
    const t = now()
    for (const [id, d] of live) if (d.expiresAt <= t) { live.delete(id); remember(id, "expired") }
  }
  return {
    ttlMs, now,
    newId: () => `rd_${randomBytes(16).toString("base64url")}`,
    put(draft) {
      sweep()
      for (const [id, d] of live) if (d.owner === draft.owner) { live.delete(id); remember(id, "replaced") }
      if (live.size >= max) return undefined
      const frozen = deepFreeze(draft)
      live.set(frozen.id, frozen)
      return frozen
    },
    lookup(id) {
      sweep()
      const draft = live.get(id)
      if (draft !== undefined) return { state: "live", draft }
      const why = gone.get(id)
      return why !== undefined ? { state: why } : { state: "unknown" }
    },
    current(owner) {
      sweep()
      for (const d of live.values()) if (d.owner === owner) return d
      return undefined
    },
    drop(id) {
      if (live.delete(id)) remember(id, "replaced")
    },
  }
}

let shared: DraftStore | undefined
/** The daemon's store: one per process, empty at every start. */
export const draftStore = (): DraftStore => (shared ??= createDraftStore())
export const resetDraftStoreForTests = (): void => { shared = undefined }
