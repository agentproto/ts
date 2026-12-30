/**
 * AIP-53 owner opening, the button value: what the host's own button carries so the host can tell a key opened from it. An HMAC, under
 * a key of its own, over the app, the account, the bot, an expiry and the operator's epoch. It proves nothing about who opens: the proof
 * does that, and the value only counts together with a proof of the same account and bot.
 *
 * Not a link token and never read as one: another key file, another shape (`obv1.<payload>.<mac>`) and a purpose tag inside the MAC.
 * The key is read at every use, so replacing or removing the file withdraws every value at once.
 */

import { createHmac, randomBytes, timingSafeEqual } from "node:crypto"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"

import { isSameApp } from "@agentproto/apps"

import { agentprotoHome } from "../../agentproto-home.js"

/** The query parameter of the entry page, and the field of the exchange body. */
export const BUTTON_PARAM = "button"
export const BUTTON_MAX_TTL_SECONDS = 30 * 24 * 60 * 60

const PREFIX = "obv1"
const PURPOSE = "agentproto.owner-button.v1"
const SHAPE = /^obv1\.([A-Za-z0-9_-]{1,512})\.([0-9a-f]{64})$/

export interface ButtonClaims {
  app: string
  account: string
  bot: string
  /** Epoch seconds. */
  exp: number
  epoch: number
}

export type ButtonCheck =
  | { ok: true }
  | { ok: false; reason: "malformed" | "key_unavailable" | "signature" | "expired" | "app" | "account" | "bot" | "epoch" }

export const defaultButtonKeyPath = (): string => join(agentprotoHome(), "keys", "owner_button_hmac")

function readKey(path: string): Buffer | undefined {
  try {
    const hex = readFileSync(path, "utf8").trim()
    return /^[0-9a-f]{64}$/.test(hex) ? Buffer.from(hex, "hex") : undefined
  } catch {
    return undefined
  }
}

const macOf = (payload: string, key: Buffer): Buffer => createHmac("sha256", key).update(`${PURPOSE}\n${payload}`).digest()

/** Creates the key file when there is none (0600, never overwritten). Throws when there is no usable key. */
export function mintButtonValue(claims: ButtonClaims, path: string = defaultButtonKeyPath()): string {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  try {
    writeFileSync(path, `${randomBytes(32).toString("hex")}\n`, { flag: "wx", mode: 0o600 })
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err
  }
  const key = readKey(path)
  if (key === undefined) throw new Error("the button key file is malformed")
  const payload = Buffer.from(JSON.stringify({ v: 1, ...claims })).toString("base64url")
  return `${PREFIX}.${payload}.${macOf(payload, key).toString("hex")}`
}

/** Is this value one of ours, still valid, and made for this app, account, bot and epoch? */
export function checkButtonValue(
  value: unknown,
  expected: { app: string; account: string; bot: string; epoch: number },
  nowMs: number,
  path: string = defaultButtonKeyPath(),
): ButtonCheck {
  const refuse = (reason: Extract<ButtonCheck, { ok: false }>["reason"]): ButtonCheck => ({ ok: false, reason })
  const parts = typeof value === "string" ? SHAPE.exec(value) : null
  if (parts === null) return refuse("malformed")
  const key = readKey(path)
  if (key === undefined) return refuse("key_unavailable")
  if (!timingSafeEqual(macOf(parts[1]!, key), Buffer.from(parts[2]!, "hex"))) return refuse("signature")
  let claims: Partial<ButtonClaims> & { v?: unknown }
  try {
    claims = JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8")) as typeof claims
  } catch {
    return refuse("malformed")
  }
  if (claims?.v !== 1 || typeof claims.app !== "string" || typeof claims.exp !== "number") return refuse("malformed")
  const left = claims.exp - nowMs / 1000
  // The expiry is mandatory and never further away than the cap, whoever signed the value.
  if (!(left > 0 && left <= BUTTON_MAX_TTL_SECONDS)) return refuse("expired")
  if (!isSameApp(claims.app, expected.app)) return refuse("app")
  if (claims.account !== expected.account) return refuse("account")
  if (claims.bot !== expected.bot) return refuse("bot")
  if (claims.epoch !== expected.epoch) return refuse("epoch")
  return { ok: true }
}
