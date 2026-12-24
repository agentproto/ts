/**
 * The host-owned secret field of an app setup step (AIP-53 `prompt` of
 * `type: secret`).
 *
 * A secret never travels through a tool call, an answer, the ledger or a log.
 * The daemon serves a page, the person types the value there, and the value
 * goes from that one request straight into the slot the manifest declares
 * (`persist.secret_slug`). This module holds the three pieces that make that
 * safe and testable without a server:
 *
 *   - {@link makeFieldTokens}: single-use, expiring submit tokens;
 *   - {@link makeSecretSlotStore}: where a slot's value lands, and whether it
 *     holds one (existence only, the value is never read back);
 *   - {@link submitProtectedField}: token check, value check, write.
 *
 * Slots this host can store: a Telegram bot token, held by the existing bot
 * credential store. There is no generic secret store behind `secret_slug` in
 * this runtime, so any other slot is refused up front (see
 * `kinds/index.ts#unsupportedReason`) instead of being sent somewhere it was
 * never meant to go.
 */

import { createHash, randomBytes } from "node:crypto"
import type { TelegramBotCredsStore } from "../../messaging/telegram-bot-creds.js"
import type { ProtectedFieldDeps } from "./types.js"

/** What a submit token is good for: one app, one step. */
export interface FieldScope {
  appId: string
  stepId: string
}

export interface FieldTokens {
  /** A fresh token for the scope. Valid once, until `ttlMs` has passed. */
  mint(scope: FieldScope): string
  /** True exactly once per token, and only for the scope it was minted for. The token is spent either way. */
  consume(token: string, scope: FieldScope): boolean
}

export const FIELD_TOKEN_TTL_MS = 10 * 60_000
const MAX_LIVE_TOKENS = 256

const digest = (token: string): string => createHash("sha256").update(token, "utf8").digest("hex")

export function makeFieldTokens(opts: { ttlMs?: number; now?: () => number } = {}): FieldTokens {
  const ttl = opts.ttlMs ?? FIELD_TOKEN_TTL_MS
  const now = opts.now ?? Date.now
  // Keyed by the token's digest: the map never holds a usable token.
  const live = new Map<string, { scope: string; expiresAt: number }>()
  const scopeKey = (s: FieldScope): string => JSON.stringify([s.appId, s.stepId])
  const prune = (): void => {
    const t = now()
    for (const [k, v] of live) if (v.expiresAt <= t) live.delete(k)
    // Map keeps insertion order: the oldest go first.
    while (live.size >= MAX_LIVE_TOKENS) live.delete(live.keys().next().value as string)
  }
  return {
    mint(scope) {
      prune()
      const token = randomBytes(32).toString("base64url")
      live.set(digest(token), { scope: scopeKey(scope), expiresAt: now() + ttl })
      return token
    },
    consume(token, scope) {
      const key = digest(token)
      const entry = live.get(key)
      if (!entry) return false
      live.delete(key)
      return entry.expiresAt > now() && entry.scope === scopeKey(scope)
    },
  }
}

/** The process-wide registry the daemon route and the setup tools share. */
export const fieldTokens: FieldTokens = makeFieldTokens()

/** A slot this host stores. `put` writes; `isStored` answers existence only. */
export interface SecretSlotStore extends Pick<ProtectedFieldDeps, "supports" | "isStored"> {
  /** Returns an error code, never a message that could carry the value. */
  put(slug: string, value: string): Promise<{ ok: true } | { ok: false; reason: "invalid_value" | "unsupported_slot" }>
}

const TELEGRAM_SLOT = /^(?:[a-z][a-z0-9-]*\/)?telegram-bot-token$/
/** What `@BotFather` issues: a numeric bot id, a colon, and a long url-safe secret. */
const TELEGRAM_TOKEN = /^\d{3,}:[A-Za-z0-9_-]{20,}$/

/**
 * Bot alias of a slot named `[<owner>/]telegram-bot-token`: the slug with its
 * `/` turned into `-` (`acme/telegram-bot-token` is the alias
 * `acme-telegram-bot-token`, and the one `telegram_bot_token_status` is asked
 * about). Anything else is not a bot token slot.
 */
export function telegramAliasOfSlug(slug: string): string | undefined {
  return TELEGRAM_SLOT.test(slug) ? slug.replace("/", "-") : undefined
}

export function makeSecretSlotStore(telegram: TelegramBotCredsStore): SecretSlotStore {
  return {
    supports: slug => telegramAliasOfSlug(slug) !== undefined,
    async isStored(slug) {
      const alias = telegramAliasOfSlug(slug)
      return alias !== undefined && (await telegram.exists(alias))
    },
    async put(slug, value) {
      const alias = telegramAliasOfSlug(slug)
      if (alias === undefined) return { ok: false, reason: "unsupported_slot" }
      if (!TELEGRAM_TOKEN.test(value)) return { ok: false, reason: "invalid_value" }
      await telegram.write(alias, { token: value })
      return { ok: true }
    },
  }
}

/** The engine's view of the same store (it never gets `put`). */
export function protectedFieldDeps(slots: SecretSlotStore): ProtectedFieldDeps {
  return { supports: slots.supports, isStored: slots.isStored, pageUrl: protectedFieldPath }
}

/** Where the page of a step lives: relative to the daemon, no token, no secret. */
export function protectedFieldPath(appId: string, stepId: string): string {
  return `/apps/${encodeURIComponent(appId)}/setup/steps/${encodeURIComponent(stepId)}`
}

export const MAX_SECRET_CHARS = 512
/** The submit body is bounded well above any real secret and far below anything costly. */
export const MAX_SUBMIT_BYTES = 4096

export type SubmitOutcome =
  | { ok: true; slug: string }
  | { ok: false; reason: "bad_token" | "invalid_value" | "unsupported_slot" | "no_such_field" }

/**
 * Spend the token, check the value, write the slot. Surrounding whitespace is
 * dropped first (a pasted token often carries a newline); an empty or
 * oversized value is then refused. The token is spent first
 * so a wrong value never lets the same page be retried without a new one; the
 * caller mints a fresh token for the retry. Nothing here returns, logs or
 * throws the value.
 */
export async function submitProtectedField(args: {
  tokens: FieldTokens
  slots: SecretSlotStore
  scope: FieldScope
  /** The step's declared slot (from the manifest, never from the request). */
  slug: string | undefined
  token: string
  value: string
}): Promise<SubmitOutcome> {
  if (!args.tokens.consume(args.token, args.scope)) return { ok: false, reason: "bad_token" }
  if (args.slug === undefined) return { ok: false, reason: "no_such_field" }
  const value = args.value.trim()
  if (value.length === 0 || value.length > MAX_SECRET_CHARS) return { ok: false, reason: "invalid_value" }
  const put = await args.slots.put(args.slug, value)
  return put.ok ? { ok: true, slug: args.slug } : { ok: false, reason: put.reason }
}
