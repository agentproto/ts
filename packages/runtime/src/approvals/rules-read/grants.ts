/**
 * The read grant of the rules panel: a one-time CODE the operator's command hands to the browser, and the TOKEN the page gets for it.
 *
 *   - The code lives 60 s and is used once. The page presents it with its first read of the rules and gets the token back in a response
 *     header; the code is then spent. A spent or late code is refused with a code of its own, so the page can say what to do.
 *   - The token lives 15 min from the exchange, never longer, and is never in an address.
 *
 * Only a SHA-256 of each secret is kept, in memory: a daemon restart empties the store. A presented value is compared with every live
 * entry in constant time (the walk never stops at a match). Both are capped. Nothing is logged, here or by the callers.
 *
 * Why not `embed-tokens.ts` or the app call tokens: an embed token is one per boot, valid for every panel and an `/mcp` credential, with no
 * expiry and no single use; an app call token is bound to an app, a tool and a call. Neither can say "once" or "15 minutes".
 */

import { createHash, randomBytes, timingSafeEqual } from "node:crypto"

export const GRANT_CODE_TTL_MS = 60_000
export const GRANT_TOKEN_TTL_MS = 15 * 60_000
/** The most codes (spent ones included, until they would have expired) and the most tokens alive at once. */
export const GRANT_MAX_CODES = 8
export const GRANT_MAX_TOKENS = 8

const CODE_PREFIX = "arc_"
const TOKEN_PREFIX = "art_"
/** 32 random bytes, base64url, no padding. */
const BODY = "[A-Za-z0-9_-]{43}"
const CODE_RE = new RegExp(`^${CODE_PREFIX}${BODY}$`)
const TOKEN_RE = new RegExp(`^${TOKEN_PREFIX}${BODY}$`)

const hashOf = (secret: string): Buffer => createHash("sha256").update(secret).digest()

interface Entry { hash: Buffer; expiresAt: number; spent: boolean }

/** The entry `secret` stands for among `entries`, comparing with every one of them whatever the answer. */
function find(entries: readonly Entry[], secret: string): Entry | undefined {
  const probe = hashOf(secret)
  let found: Entry | undefined
  for (const entry of entries) if (timingSafeEqual(entry.hash, probe)) found = entry
  return found
}

export type CodeExchange = { ok: true; token: string; expiresInMs: number } | { ok: false; error: "grant_code_invalid" | "grant_code_used" | "grant_code_expired" }
export type TokenCheck = "ok" | "grant_invalid" | "grant_expired"

export interface RulesGrants {
  /** A new code, or undefined when too many are alive (they free themselves within a minute). */
  mintCode(): { code: string; expiresInMs: number } | undefined
  /** Spends `code` and gives the token for it. Synchronous: two presentations of one code cannot both win. */
  exchange(code: string): CodeExchange
  check(token: string): TokenCheck
  /** Would `exchange(code)` succeed now? Spends nothing. */
  codeUsable(code: string): boolean
}

export function createRulesGrants(opts: { now?: () => number; codeTtlMs?: number; tokenTtlMs?: number } = {}): RulesGrants {
  const now = opts.now ?? (() => Date.now())
  const codeTtl = opts.codeTtlMs ?? GRANT_CODE_TTL_MS
  const tokenTtl = opts.tokenTtlMs ?? GRANT_TOKEN_TTL_MS
  let codes: Entry[] = []
  let tokens: Entry[] = []
  const sweep = (): void => {
    const t = now()
    codes = codes.filter(e => e.expiresAt > t)
    tokens = tokens.filter(e => e.expiresAt > t)
  }
  return {
    mintCode() {
      sweep()
      if (codes.length >= GRANT_MAX_CODES) return undefined
      const code = `${CODE_PREFIX}${randomBytes(32).toString("base64url")}`
      codes.push({ hash: hashOf(code), expiresAt: now() + codeTtl, spent: false })
      return { code, expiresInMs: codeTtl }
    },
    exchange(code) {
      if (!CODE_RE.test(code)) return { ok: false, error: "grant_code_invalid" }
      const t = now()
      // A code that expired is still in the list until a sweep: tell it from one that never existed, then drop what expired.
      const entry = find(codes, code)
      sweep()
      if (entry === undefined) return { ok: false, error: "grant_code_invalid" }
      if (entry.expiresAt <= t) return { ok: false, error: "grant_code_expired" }
      if (entry.spent) return { ok: false, error: "grant_code_used" }
      entry.spent = true
      if (tokens.length >= GRANT_MAX_TOKENS) tokens.shift()
      const token = `${TOKEN_PREFIX}${randomBytes(32).toString("base64url")}`
      tokens.push({ hash: hashOf(token), expiresAt: t + tokenTtl, spent: false })
      return { ok: true, token, expiresInMs: tokenTtl }
    },
    codeUsable(code) {
      if (!CODE_RE.test(code)) return false
      const entry = find(codes, code)
      return entry !== undefined && !entry.spent && entry.expiresAt > now()
    },
    check(token) {
      if (!TOKEN_RE.test(token)) return "grant_invalid"
      const entry = find(tokens, token)
      if (entry === undefined) return "grant_invalid"
      return entry.expiresAt > now() ? "ok" : "grant_expired"
    },
  }
}

let shared: RulesGrants | undefined
/**
 * The daemon's store: one per process, empty at every start. A daemon runs once per process and the operator's proof is the same for every server in it,
 * so they share it; a test can hand its own store through `auth.rulesGrants`.
 */
export const rulesGrants = (): RulesGrants => (shared ??= createRulesGrants())

/** Empties the daemon's store, for a test that mints more than the cap across its cases. */
export const resetRulesGrantsForTests = (): void => { shared = undefined }
