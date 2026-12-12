/** In-memory implementations of every port: for tests, and for a single-replica server. */
import { emptyHealthFile, type AccountHealthFile } from "./health.js"
import type {
  AccountProfile,
  AccountSlots,
  Clock,
  HealthStore,
  ModelAllowlist,
  PinStore,
  ProfileSource,
  SlotSource,
} from "./ports.js"

/** A clock you move by hand. */
export class ManualClock implements Clock {
  constructor(private ms = 0) {}
  now(): number {
    return this.ms
  }
  set(ms: number): void {
    this.ms = ms
  }
  advance(ms: number): void {
    this.ms += ms
  }
}

export const systemClock: Clock = { now: () => Date.now() }

export class MemorySlotSource implements SlotSource {
  constructor(private slots: AccountSlots = {}) {}
  async load(): Promise<AccountSlots> {
    return structuredClone(this.slots)
  }
  async save(slots: AccountSlots): Promise<void> {
    this.slots = structuredClone(slots)
  }
}

export class MemoryProfileSource implements ProfileSource {
  constructor(private readonly profiles: Record<string, AccountProfile> = {}) {}
  set(id: string, profile: AccountProfile): void {
    this.profiles[id] = profile
  }
  async get(id: string): Promise<AccountProfile | undefined> {
    return this.profiles[id]
  }
}

/** An account with no `models` list (an array of ids) may run anything; with one, only what it lists. */
export const memoryAllowlist: ModelAllowlist = {
  allows: (profile, modelId) => {
    const m = profile.models
    return !Array.isArray(m) || m.length === 0 || m.includes(modelId)
  },
}

export class MemoryHealthStore implements HealthStore {
  private file: AccountHealthFile = emptyHealthFile()
  private chain: Promise<unknown> = Promise.resolve()
  async read(): Promise<AccountHealthFile> {
    return structuredClone(this.file)
  }
  update<T>(
    fn: (file: AccountHealthFile) => { next: AccountHealthFile | undefined; result: T }
  ): Promise<T> {
    const run = async (): Promise<T> => {
      const { next, result } = fn(structuredClone(this.file))
      if (next) this.file = structuredClone(next)
      return result
    }
    const job = this.chain.then(run, run)
    this.chain = job.catch(() => undefined)
    return job
  }
}

export class MemoryPinStore implements PinStore {
  private readonly pins = new Map<string, { account: string; expiresAt: number }>()
  constructor(private readonly clock: Clock = systemClock) {}
  async get(key: string): Promise<string | undefined> {
    const p = this.pins.get(key)
    if (!p) return undefined
    if (p.expiresAt <= this.clock.now()) {
      this.pins.delete(key)
      return undefined
    }
    return p.account
  }
  async set(key: string, accountId: string, ttlMs: number): Promise<void> {
    this.pins.set(key, { account: accountId, expiresAt: this.clock.now() + ttlMs })
  }
  async delete(key: string): Promise<void> {
    this.pins.delete(key)
  }
}
