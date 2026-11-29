/**
 * The page's and the worker's copies of the recovery record (see
 * `@agentproto/pairing` `recoverPairing`): a cookie and a dedicated IndexedDB
 * database, so a browser that loses one of them can still reattach to its
 * daemon without a new QR.
 *
 * ## Why the cookie is not HttpOnly
 *
 * `HttpOnly` can only be set by a `Set-Cookie` header on a network response, and
 * the only server here is the edge Worker. Letting it set the cookie would
 * hand it the recovery secret in clear (the page would have to post it), and
 * the secret is exactly what lets a party reattach to the daemon through the
 * rendezvous: the pair page's host would gain that power, which the E2E design
 * denies it. And a cookie the script cannot read cannot be presented in the
 * sealed handshake anyway. So the cookie is written by script (`cookieStore`
 * where available, `document.cookie` otherwise) with every protection script
 * can ask for: `Secure` (also enforced by the `__Secure-` prefix), `SameSite=Strict`,
 * host-only (no `Domain`, so it is the daemon origin's and no sibling's), and
 * `Path=/d/<id>` so the browser only attaches it to requests under that
 * daemon's scope (which the service worker answers itself, without touching the
 * network).
 *
 * Reading: the worker uses `cookieStore` (Chromium, Android Chrome and
 * WebView); a window reads `document.cookie` on `/d/<id>` pages. A browser
 * with neither (cookie-less service worker) falls back to the IndexedDB copy.
 */

import {
  combineRecoveryStores,
  createIndexedDbRecoveryStore,
  isRecoveryRecord,
  type RecoveryRecord,
  type RecoveryStore,
} from "@agentproto/pairing"
import { isPairingId } from "./pair"

const COOKIE_PREFIX = "__Secure-ap-rec-"
const MAX_AGE_S = 400 * 86_400 // the longest a browser keeps a cookie (Chrome caps at 400 days)

interface CookieStoreLike {
  get(options: { name: string; url?: string }): Promise<{ value?: string } | null | undefined>
  set(options: {
    name: string
    value: string
    path?: string
    expires?: number
    sameSite?: "strict" | "lax" | "none"
    secure?: boolean
    domain?: string | null
  }): Promise<void>
  delete(options: { name: string; path?: string }): Promise<void>
}

export interface CookieRecoveryOptions {
  /** `globalThis.cookieStore` by default. */
  cookieStore?: CookieStoreLike | null
  /** The window's `document` (a worker has none). */
  document?: { cookie: string } | null
  /** URL inside the scope the worker reads with (required in a worker). */
  scopeUrl?: string
}

function encode(record: RecoveryRecord): string {
  const bytes = new TextEncoder().encode(JSON.stringify(record))
  let bin = ""
  for (const b of bytes) bin += String.fromCharCode(b)
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
}

function decode(value: string): RecoveryRecord | undefined {
  try {
    const b64 = value.replace(/-/g, "+").replace(/_/g, "/")
    const bin = atob(b64 + "=".repeat((4 - (b64.length % 4)) % 4))
    const parsed: unknown = JSON.parse(new TextDecoder().decode(Uint8Array.from(bin, c => c.charCodeAt(0))))
    return isRecoveryRecord(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

export function recoveryCookieName(fingerprint: string): string {
  return `${COOKIE_PREFIX}${fingerprint}`
}

export function createCookieRecoveryStore(opts: CookieRecoveryOptions = {}): RecoveryStore {
  const cookies: CookieStoreLike | null =
    opts.cookieStore !== undefined ? opts.cookieStore : ((globalThis as { cookieStore?: CookieStoreLike }).cookieStore ?? null)
  const doc: { cookie: string } | null =
    opts.document !== undefined ? opts.document : ((globalThis as { document?: { cookie: string } }).document ?? null)
  const pathOf = (fp: string): string => `/d/${fp}`

  return {
    async get(fp) {
      if (!isPairingId(fp)) return undefined
      const name = recoveryCookieName(fp)
      if (cookies) {
        const c = await cookies.get({ name, ...(opts.scopeUrl ? { url: opts.scopeUrl } : {}) })
        return c?.value ? decode(c.value) : undefined
      }
      if (doc) {
        for (const part of doc.cookie.split(";")) {
          const [k, ...v] = part.trim().split("=")
          if (k === name) return decode(v.join("="))
        }
      }
      return undefined
    },
    async put(record) {
      if (!isPairingId(record.fingerprint)) throw new Error("not a daemon fingerprint")
      const name = recoveryCookieName(record.fingerprint)
      const value = encode(record)
      if (cookies) {
        await cookies.set({
          name,
          value,
          path: pathOf(record.fingerprint),
          expires: Date.now() + MAX_AGE_S * 1000,
          sameSite: "strict",
          // Required: a `__Secure-` cookie without the attribute is rejected.
          secure: true,
          domain: null,
        })
        return
      }
      if (doc) {
        doc.cookie = `${name}=${value}; Path=${pathOf(record.fingerprint)}; Max-Age=${MAX_AGE_S}; Secure; SameSite=Strict`
        return
      }
      throw new Error("no cookie API in this context")
    },
    async delete(fp) {
      if (!isPairingId(fp)) return
      const name = recoveryCookieName(fp)
      if (cookies) {
        await cookies.delete({ name, path: pathOf(fp) })
        return
      }
      if (doc) doc.cookie = `${name}=; Path=${pathOf(fp)}; Max-Age=0; Secure; SameSite=Strict`
    },
  }
}

/** Cookie + IndexedDB, written together, read in that order. */
export function pageRecoveryStore(opts: CookieRecoveryOptions = {}): RecoveryStore {
  return combineRecoveryStores(createCookieRecoveryStore(opts), createIndexedDbRecoveryStore())
}
