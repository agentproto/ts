/**
 * The ports of the account engine. The engine never touches a file, a config or a
 * clock by itself: it talks to these interfaces. In-memory implementations live in
 * `memory.ts`; the daemon (files, `config.json`) and a server (Postgres, Redis)
 * bring their own adapters.
 */
import type { AccountFields } from "./account.js"
import type { AccountHealthFile } from "./health.js"

/** Epoch milliseconds, injectable. */
export interface Clock {
  now(): number
}

/** What a slot points at: one account id, or an ORDERED list (first eligible wins). */
export type AccountSlotTarget = string | string[]
export type AccountSlots = Record<string, AccountSlotTarget>

/** The slot map (`slot name -> account ids`). Writes are optional: a read-only source is valid. */
export interface SlotSource {
  load(): Promise<AccountSlots>
  save?(slots: AccountSlots): Promise<void>
}

/** The part of an account the engine reads. Extra fields of the real profile are ignored. */
export interface AccountProfile extends Partial<AccountFields> {
  disabled?: boolean
  /** Per-account model curation, opaque to the engine: only the {@link ModelAllowlist} reads it. */
  models?: unknown
}

/** Account lookup by id; `undefined` when it does not exist. */
export interface ProfileSource {
  get(id: string): Promise<AccountProfile | undefined>
}

/** Whether an account may run a model. */
export interface ModelAllowlist {
  allows(profile: AccountProfile, modelId: string): boolean
}

/**
 * Persistence of the health file. `update` is one atomic read-modify-write: the store
 * serialises concurrent calls (two sessions failing together must not lose each other's
 * entry). `read` never throws: a missing or corrupt store reads as empty.
 */
export interface HealthStore {
  read(): Promise<AccountHealthFile>
  update<T>(
    fn: (file: AccountHealthFile) => {
      next: AccountHealthFile | undefined
      result: T
    }
  ): Promise<T>
}

/** Conversation to account pins (used by the rendez-vous choice). Entries expire. */
export interface PinStore {
  get(key: string): Promise<string | undefined>
  set(key: string, accountId: string, ttlMs: number): Promise<void>
  delete(key: string): Promise<void>
}
