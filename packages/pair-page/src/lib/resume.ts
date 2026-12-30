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

/** One origin holds one daemon pairing, so one slot is enough. */
export const RESUME_KEY = "agentproto-pair:resume"

/** Long enough to finish pairing, short enough not to redirect a later visit. */
export const RESUME_TTL_MS = 10 * 60_000

interface ResumeRecord {
  id: string
  path: string
  expiresAt: number
}

/**
 * The same rules the status page applies to its hand-off target: this
 * pairing's own scope, a relative path, no `//` or backslash (so never an
 * absolute or protocol-relative URL), and no query string or fragment.
 */
export function validResumePath(id: string, candidate: unknown): candidate is string {
  if (typeof candidate !== "string" || !isPairingId(id)) return false
  if (!candidate.startsWith(pairingScope(id))) return false
  if (candidate.includes("//") || candidate.includes("\\")) return false
  if (candidate.includes("?") || candidate.includes("#")) return false
  return true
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
 * null for a foreign daemon, an invalid/absolute/`//` path, an expired record
 * or a second read. A rejected record is dropped too, never retried.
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
    storage.removeItem(RESUME_KEY)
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
  if (typeof expiresAt !== "number" || !(expiresAt > now)) return null
  if (!validResumePath(id, path)) return null
  return path
}
