/**
 * EXPERIMENTAL. A verified entitlement ready to be presented to the catalog
 * that issued it, and to nobody else. The token is held privately: printing,
 * logging or serialising the object does not show it.
 */

import { inspect } from "node:util"

const MAX_REDIRECTS = 5
const REDIRECTS: ReadonlySet<number> = new Set([301, 302, 303, 307, 308])
const HIDDEN = "[entitlement]"

export class EntitlementCredential {
  readonly #token: string
  readonly #origin: string

  /** `catalogUrl` is the https address of the catalog that issued the token. */
  constructor(token: string, catalogUrl: string) {
    const url = new URL(catalogUrl)
    if (url.protocol !== "https:") throw new Error("an entitlement is only sent over https")
    this.#token = token
    this.#origin = url.origin
  }

  /** The request headers for `url`: the entitlement for the exact origin
   *  (scheme, host and port) of the issuing catalog, nothing for any other. */
  headersFor(url: URL): Record<string, string> {
    return url.protocol === "https:" && url.origin === this.#origin ? { Authorization: `Bearer ${this.#token}` } : {}
  }

  toString(): string {
    return HIDDEN
  }

  toJSON(): string {
    return HIDDEN
  }

  [inspect.custom](): string {
    return HIDDEN
  }
}

function httpsOnly(raw: string, base?: URL): URL {
  let url: URL | undefined
  try {
    url = new URL(raw, base)
  } catch {
    // refused below
  }
  // The address is not repeated: a redirect may carry a signature.
  if (url?.protocol !== "https:" || url.username !== "" || url.password !== "") {
    throw new Error("an app that needs an entitlement is only downloaded over https, redirects included")
  }
  return url
}

/**
 * GET `rawUrl` with the entitlement. Redirects are followed here, one by one,
 * so that each address is judged on its own: once a redirect leaves the
 * issuing origin the entitlement is dropped for good, even if a later one comes
 * back to it.
 */
export async function fetchWithEntitlement(
  rawUrl: string,
  signal: AbortSignal,
  credential: EntitlementCredential,
  fetchImpl: typeof fetch = fetch,
): Promise<Response> {
  let url = httpsOnly(rawUrl)
  let presenting = true
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const headers: Record<string, string> = presenting ? credential.headersFor(url) : {}
    presenting = Object.keys(headers).length > 0
    const res = await fetchImpl(url, { headers, signal, redirect: "manual" })
    const location = REDIRECTS.has(res.status) ? res.headers.get("location") : null
    if (location === null) return res
    await res.body?.cancel()
    url = httpsOnly(location, url)
  }
  throw new Error("the download was redirected too many times")
}
