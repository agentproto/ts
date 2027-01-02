/**
 * Where the value of a named variable or header of a consented import comes from. There is ONE source:
 * the OS keychain, under the namespace the daemon creates for that request,
 * `agentproto/mcp-consent/<requestId>/<NAME>`, filled by the owner in person after the card named it.
 *
 * Everything else is refused: the daemon's environment, a caller's or a command line's environment, a
 * file or `.env`, `imported-mcps.json`, and the namespace of another request. A name is never a right by
 * itself, and there is no fallback: a name that is not in the namespace refuses the commit.
 *
 * A value holding `${NAME}` is refused too: connecting would replace it with the daemon's own variable,
 * which is not what the owner provided. (Servers imported by other ways keep that expansion.)
 *
 * Nothing stores into this namespace or commits yet: this is the contract the commit step consumes.
 */

import { hasEnvPlaceholder } from "../client-pool.js"

const REQUEST_ID = /^[A-Za-z0-9_-]{1,128}$/
const NAME = /^[A-Za-z0-9_][A-Za-z0-9_-]{0,127}$/

export function consentSecretRef(requestId: string, name: string): string {
  if (!REQUEST_ID.test(requestId) || !NAME.test(name)) throw new Error("not a consent secret reference")
  return `agentproto/mcp-consent/${requestId}/${name}`
}

/** Reads one keychain item by its reference; `undefined` when there is none. Never an environment lookup. */
export type ConsentKeychainRead = (ref: string) => Promise<string | undefined>

export type ConsentSecretResolution =
  | { ok: true; values: ReadonlyMap<string, string> }
  /** `missing`: names the owner has not provided. `placeholders`: names whose value would be expanded. */
  | { ok: false; missing: readonly string[]; placeholders?: readonly string[] }

/** The values for exactly these names of this request, or the names that cannot be used. */
export async function resolveConsentSecrets(requestId: string, names: readonly string[], read: ConsentKeychainRead): Promise<ConsentSecretResolution> {
  const values = new Map<string, string>()
  const missing: string[] = []
  const placeholders: string[] = []
  for (const name of names) {
    const value = await read(consentSecretRef(requestId, name))
    if (value === undefined || value === "") missing.push(name)
    else if (hasEnvPlaceholder(value)) placeholders.push(name)
    else values.set(name, value)
  }
  if (placeholders.length > 0) return { ok: false, missing, placeholders }
  return missing.length > 0 ? { ok: false, missing } : { ok: true, values }
}
