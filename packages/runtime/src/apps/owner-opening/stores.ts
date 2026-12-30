/**
 * The bounded in-memory stores for owner opening. The persistent runtime uses a durable proof binding store.
 * A restart cuts every grant, code and key. These secrets are looked up by their sha256.
 */

import { createHash, randomBytes } from "node:crypto"

export const sha256hex = (s: string): string => createHash("sha256").update(s).digest("hex")

/** `prefix` + 32 random bytes, base64url: unguessable, opaque, and of a kind no other token of the daemon has. */
export const newSecret = (prefix: string): string => `${prefix}${randomBytes(32).toString("base64url")}`

export const MAX_PROOF_BINDINGS = 4096
/** The one use a proof is put to: the door without a button value, the door with one, the launcher, or `link-auth`. */
export type ProofBindingMode = "app" | "button" | "launcher" | "link"
/** `expired`: the proof is no longer valid at `nowMs`. It is never `bound`, and nothing is recorded. */
export type ProofBindingResult = "bound" | "other_app" | "expired" | "full" | "unavailable"
export interface ProofBindingStore {
  bind(proofHash: string, appId: string, expiresAtMs: number, nowMs: number, mode?: ProofBindingMode): ProofBindingResult
}

/** Proofs remembered until they expire: one proof, one use. The same use for the same app (for `link-auth`, the same link) may come again, except the launcher's. */
export class ProofBindings implements ProofBindingStore {
  private readonly byProof = new Map<string, { appId: string; expiresAtMs: number; mode: ProofBindingMode }>()
  constructor(private readonly max = MAX_PROOF_BINDINGS) {}

  private sweep(nowMs: number): void {
    for (const [hash, b] of this.byProof) if (b.expiresAtMs <= nowMs) this.byProof.delete(hash)
  }

  /**
   * Binds the proof to this use and `appId` (for `link`, the hash of the link) unless it is bound to another. Never evicts a live binding to make room: forgetting one would let its
   * proof open a second app, so a full table refuses a new proof instead (`full`).
   */
  bind(proofHash: string, appId: string, expiresAtMs: number, nowMs: number, mode: ProofBindingMode = "app"): ProofBindingResult {
    if (expiresAtMs <= nowMs) return "expired"
    const have = this.byProof.get(proofHash)
    if (have && have.expiresAtMs > nowMs) return mode !== "launcher" && have.mode === mode && have.appId === appId ? "bound" : "other_app"
    if (this.byProof.size >= this.max) this.sweep(nowMs)
    if (this.byProof.size >= this.max) return "full"
    this.byProof.set(proofHash, { appId, expiresAtMs, mode })
    return "bound"
  }

  get size(): number {
    return this.byProof.size
  }
}

export interface Grant {
  appId: string
  telegramUserId: string
  expiresAtMs: number
}

/** A bounded table of secrets kept by hash. Past the bound the oldest goes: losing a code or a key only asks the owner to open again. */
export class SecretTable<T extends Grant = Grant> {
  private readonly byHash = new Map<string, T>()
  constructor(private readonly max: number) {}

  put(secret: string, grant: T, nowMs: number): void {
    if (this.byHash.size >= this.max) {
      for (const [hash, g] of this.byHash) if (g.expiresAtMs <= nowMs) this.byHash.delete(hash)
      while (this.byHash.size >= this.max) {
        const oldest = this.byHash.keys().next().value
        if (oldest === undefined) break
        this.byHash.delete(oldest)
      }
    }
    this.byHash.set(sha256hex(secret), grant)
  }

  /** The grant, still valid, or undefined. An expired one is dropped. */
  get(secret: string, nowMs: number): T | undefined {
    const hash = sha256hex(secret)
    const g = this.byHash.get(hash)
    if (g === undefined) return undefined
    if (g.expiresAtMs <= nowMs) {
      this.byHash.delete(hash)
      return undefined
    }
    return g
  }

  /** The grant by the sha256 of its secret (what a bound token carries instead of the secret), still valid, or undefined. */
  getByHash(hash: string, nowMs: number): T | undefined {
    const g = this.byHash.get(hash)
    if (g === undefined) return undefined
    if (g.expiresAtMs <= nowMs) {
      this.byHash.delete(hash)
      return undefined
    }
    return g
  }

  /** Forgets the grant by the sha256 of its secret. */
  dropByHash(hash: string): void {
    this.byHash.delete(hash)
  }

  /** Takes the grant out (single use), valid or not. */
  take(secret: string, nowMs: number): T | undefined {
    const hash = sha256hex(secret)
    const g = this.byHash.get(hash)
    this.byHash.delete(hash)
    return g !== undefined && g.expiresAtMs > nowMs ? g : undefined
  }

  get size(): number {
    return this.byHash.size
  }
}

/** A fixed-window limiter with a budget per client. Past the bound the oldest client is forgotten: a flood of identities never pushes the others into a shared budget. */
export class RateLimiter {
  private readonly clients = new Map<string, { start: number; count: number }>()
  constructor(
    private readonly perClient: number,
    private readonly windowMs = 60_000,
    private readonly maxClients = 4096,
  ) {}

  /** True when the call may go on. */
  take(client: string, nowMs: number): boolean {
    const key = client.slice(0, 64)
    let w = this.clients.get(key)
    if (w === undefined || nowMs - w.start >= this.windowMs) {
      if (w === undefined && this.clients.size >= this.maxClients) {
        for (const [k, c] of this.clients) if (nowMs - c.start >= this.windowMs) this.clients.delete(k)
        while (this.clients.size >= this.maxClients) {
          const oldest = this.clients.keys().next().value
          if (oldest === undefined) break
          this.clients.delete(oldest)
        }
      }
      this.clients.delete(key)
      w = { start: nowMs, count: 0 }
      this.clients.set(key, w)
    }
    if (w.count >= this.perClient) return false
    w.count += 1
    return true
  }
}

/** A count per window with a ceiling: charged for refused requests only, so it can never turn a valid request away. */
export class WindowCounter {
  private start = 0
  private count = 0
  constructor(private readonly max: number, private readonly windowMs = 60_000) {}

  /** Charges one; false once the ceiling is passed in this window. */
  charge(nowMs: number): boolean {
    if (nowMs - this.start >= this.windowMs) {
      this.start = nowMs
      this.count = 0
    }
    this.count += 1
    return this.count <= this.max
  }
}
