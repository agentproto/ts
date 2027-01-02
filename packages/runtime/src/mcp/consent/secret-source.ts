/**
 * Where the value of a named variable or header of a consented import comes from. There is ONE source:
 * the OS keychain, under the namespace the daemon creates for that request,
 * `agentproto/mcp-consent/<requestId>/<NAME>`, filled by the owner in person after the card named it.
 *
 * Everything else is refused: the daemon's environment, a caller's or a command line's environment, a
 * file or `.env`, `imported-mcps.json`, and the namespace of another request. A name is never a right by
 * itself, and there is no fallback: a name that is not in the namespace refuses the commit.
 *
 * Nothing stores into this namespace or commits yet: this is the contract the commit step consumes.
 */

const REQUEST_ID = /^[A-Za-z0-9_-]{1,128}$/
const NAME = /^[A-Za-z0-9_][A-Za-z0-9_-]{0,127}$/

export function consentSecretRef(requestId: string, name: string): string {
  if (!REQUEST_ID.test(requestId) || !NAME.test(name)) throw new Error("not a consent secret reference")
  return `agentproto/mcp-consent/${requestId}/${name}`
}

/** Reads one keychain item by its reference; `undefined` when there is none. Never an environment lookup. */
export type ConsentKeychainRead = (ref: string) => Promise<string | undefined>

export type ConsentSecretResolution = { ok: true; values: ReadonlyMap<string, string> } | { ok: false; missing: readonly string[] }

/** The values for exactly these names of this request, or the names the owner has not provided. */
export async function resolveConsentSecrets(requestId: string, names: readonly string[], read: ConsentKeychainRead): Promise<ConsentSecretResolution> {
  const values = new Map<string, string>()
  const missing: string[] = []
  for (const name of names) {
    const value = await read(consentSecretRef(requestId, name))
    if (value === undefined || value === "") missing.push(name)
    else values.set(name, value)
  }
  return missing.length > 0 ? { ok: false, missing } : { ok: true, values }
}
