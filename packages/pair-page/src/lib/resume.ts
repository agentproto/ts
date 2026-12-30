/**
 * The app path a not-paired browser asked for, remembered on this origin so
 * that a pairing confirmed a moment later opens that app instead of the
 * Control Center. Short-lived, single-use, and only ever inside this
 * pairing's own scope: never an absolute URL, never another daemon's path,
 * and nothing read from the query string.
 *
 * Kept free of DOM-only imports: the caller passes the storage, so the rules
 * run under node in tests.
 */

import { isPairingId, pairingScope } from "./pair"

export interface ResumeStorage {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem(key: string): void
}

/** Only used to normalise a relative candidate; absolute candidates are
 *  refused before the URL parser sees them. */
const DEFAULT_ORIGIN = "https://pair.invalid"

/** Longest path the resume slot will accept. */
export const MAX_RESUME_PATH = 2048

/** `window.localStorage`, or undefined when it is unavailable or denied. */
export function pageResumeStorage(): ResumeStorage | undefined {
  try {
    return (globalThis as { localStorage?: ResumeStorage }).localStorage
  } catch {
    return undefined
  }
}

/** One origin holds one daemon pairing, so one slot is enough. */
export const RESUME_KEY = "agentproto-pair:resume"

/** Long enough to finish pairing, short enough not to redirect a later visit. */
export const RESUME_TTL_MS = 10 * 60_000

interface ResumeRecord {
  id: string
  path: string
  expiresAt: number
}

/** Decode one layer of valid %XX escapes; leave malformed `%` sequences alone
 *  so a literal encoded percent sign (`100%25.txt`) is accepted. */
function decodePercentOnce(value: string): string {
  return value.replace(/%[0-9a-fA-F]{2}/g, seq => {
    try {
      return decodeURIComponent(seq)
    } catch {
      return seq
    }
  })
}

/** Does `value` contain a `.` or `..` segment, raw or up to double-encoded? */
function hasDotSegment(value: string): boolean {
  let current = value
  for (let depth = 0; depth < 4; depth++) {
    for (const segment of current.split(/[/\\?#]/)) {
      if (segment === "." || segment === "..") return true
    }
    const decoded = decodePercentOnce(current)
    if (decoded === current) return false
    current = decoded
  }
  return false
}

/** An encoded `?` or `#` followed by dot segments: decoding the separator
 *  would turn the dot segments into query/fragment text and hide them from a
 *  second normalisation. Refuse it. */
function encodedSeparatorBeforeDots(value: string): boolean {
  const match = /%(?:3f|23)/i.exec(value)
  if (!match) return false
  return hasDotSegment(value.slice(match.index + 3))
}

function separatorBeforeDots(value: string): boolean {
  const index = value.search(/[?#]/)
  if (index < 0) return false
  return hasDotSegment(value.slice(index + 1))
}

/**
 * Shared path check for the status page's hand-off (`resolveNext`) and the
 * resume slot: `candidate` must be a relative path inside this pairing's own
 * scope. Dot segments that would escape the scope — raw, percent-encoded or
 * double-encoded — are refused by normalising `new URL(candidate, origin)`
 * and checking its pathname (and its decoded form) still starts with the
 * pairing scope. In-scope dot segments normalize inside the scope and are
 * left to the browser. Only the path is checked, never the query or fragment.
 * Encoded slashes in app ids (`%40scope%2Fname`) stay encoded and are allowed,
 * as is an encoded percent sign (`100%25.txt`).
 */
export function safePairingPath(
  id: string,
  candidate: string | null | undefined,
  origin: string = DEFAULT_ORIGIN,
): string | null {
  if (typeof candidate !== "string" || !isPairingId(id)) return null
  if (!candidate.startsWith("/") || candidate.startsWith("//")) return null
  if (candidate.includes("\\")) return null
  const pathPart = candidate.split(/[?#]/, 1)[0] ?? ""
  if (encodedSeparatorBeforeDots(pathPart)) return null
  const scope = pairingScope(id)
  let base: URL
  try {
    base = new URL(origin)
  } catch {
    return null
  }
  let current = pathPart
  const seen = new Set<string>()
  // Check the normalised pathname, then decode and normalise again so
  // percent-encoded and double-encoded dot segments cannot escape the scope.
  // Stop once decoding reveals nothing new (URL re-encodes spaces, braces,
  // UTF-8, etc., so comparing decoded strings — not the re-encoded path — is
  // what converges).
  for (let depth = 0; depth < 6; depth++) {
    if (encodedSeparatorBeforeDots(current)) return null
    let url: URL
    try {
      url = new URL(current, base)
    } catch {
      return null
    }
    if (url.origin !== base.origin) return null
    if (!url.pathname.startsWith(scope) || url.pathname.includes("//")) return null
    if (encodedSeparatorBeforeDots(url.pathname)) return null
    const decoded = decodePercentOnce(url.pathname)
    if (separatorBeforeDots(decoded)) return null
    if (decoded === url.pathname || seen.has(decoded)) return candidate
    seen.add(decoded)
    current = decoded
  }
  return null
}

/**
 * The same rules the status page applies to its hand-off target: this
 * pairing's own scope, a relative path, no `//` or backslash (so never an
 * absolute or protocol-relative URL), no dot segments that could escape the
 * scope, no query string or fragment, and at most 2048 characters.
 */
export function validResumePath(id: string, candidate: unknown, origin: string = DEFAULT_ORIGIN): candidate is string {
  if (typeof candidate !== "string") return false
  if (candidate.length > MAX_RESUME_PATH) return false
  if (candidate.includes("?") || candidate.includes("#")) return false
  return safePairingPath(id, candidate, origin) !== null
}

/** Remove the remembered path for `id` (or any record when `id` is omitted).
 *  Never drops another daemon's slot when `id` is given. */
export function clearResume(storage: ResumeStorage | undefined, id?: string): void {
  if (!storage) return
  try {
    if (id !== undefined) {
      const raw = storage.getItem(RESUME_KEY)
      if (raw === null) return
      let parsed: unknown
      try {
        parsed = JSON.parse(raw)
      } catch {
        parsed = null
      }
      if (typeof parsed === "object" && parsed !== null) {
        const storedId = (parsed as { id?: unknown }).id
        if (typeof storedId === "string" && storedId !== id) return
      }
    }
    storage.removeItem(RESUME_KEY)
  } catch {
    // Storage denied: nothing was remembered here anyway.
  }
}

/** "Forget this daemon" (and the pair home Forget button): drop the slot too. */
export async function forgetDaemonPairing(
  id: string,
  storage: ResumeStorage | undefined,
  forget: (id: string) => Promise<void>,
): Promise<void> {
  clearResume(storage, id)
  await forget(id)
}

/** Remember `path` for `id`; refuses anything outside the pairing's scope. */
export function rememberResume(
  storage: ResumeStorage | undefined,
  id: string,
  path: string,
  now: number = Date.now(),
): boolean {
  if (!storage || !validResumePath(id, path)) return false
  const record: ResumeRecord = { id, path, expiresAt: now + RESUME_TTL_MS }
  try {
    storage.setItem(RESUME_KEY, JSON.stringify(record))
    return true
  } catch {
    return false
  }
}

/**
 * Read the remembered path and remove it in the same call: one use. Returns
 * null for a foreign daemon, an invalid/absolute/`//` path, an expired or
 * over-long-validity record, or a second read. A rejected record is dropped
 * too, never retried.
 */
export function consumeResume(
  storage: ResumeStorage | undefined,
  id: string,
  now: number = Date.now(),
): string | null {
  if (!storage) return null
  let raw: string | null
  try {
    raw = storage.getItem(RESUME_KEY)
    if (raw === null) return null
  } catch {
    return null
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (typeof parsed !== "object" || parsed === null) return null
  const { id: storedId, path, expiresAt } = parsed as Partial<ResumeRecord>
  if (storedId !== id) return null
  clearResume(storage, id)
  if (typeof expiresAt !== "number" || !(expiresAt > now) || expiresAt > now + RESUME_TTL_MS) return null
  if (!validResumePath(id, path)) return null
  return path
}
