/** Keeps a call token out of anything a tool hands back (output, error text): a driver that prints its environment must not write it to a transcript. */

import { APP_CALL_TOKEN_IN_TEXT } from "./tokens.js"

const MASK = "[app-call-token]"

export function scrubCallTokens<T>(value: T, depth = 0): T {
  if (typeof value === "string") return value.replace(APP_CALL_TOKEN_IN_TEXT, MASK) as T
  if (depth > 20 || value === null || typeof value !== "object") return value
  if (Array.isArray(value)) return value.map(v => scrubCallTokens(v, depth + 1)) as T
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(value)) out[k.replace(APP_CALL_TOKEN_IN_TEXT, MASK)] = scrubCallTokens(v, depth + 1)
  return out as T
}

/** The same error with the token masked out of its message; the error itself when it holds none. */
export function scrubCallTokenError(err: unknown): unknown {
  if (!(err instanceof Error) || !new RegExp(APP_CALL_TOKEN_IN_TEXT.source).test(err.message)) return err
  const clean = new Error(scrubCallTokens(err.message))
  clean.name = err.name
  const code = (err as { code?: unknown }).code
  if (typeof code === "string") (clean as { code?: string }).code = code
  return clean
}
