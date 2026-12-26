const MAX_REDIRECTS = 10
const REDIRECTS: ReadonlySet<number> = new Set([301, 302, 303, 307, 308])

/**
 * GET `address`; when it is https, every redirect must be https too, so that
 * nothing on the way can change what is read. Each hop is checked before it is
 * requested (an https end after an http hop is refused as well). An address
 * that is not https to begin with follows its redirects as `fetch` does.
 *
 * The same headers go to every hop, other hosts included: never give it an
 * entitlement or any other secret header (see `entitled/credential.ts`).
 */
export async function fetchHttpsAllTheWay(address: string, init: RequestInit, fetchImpl: typeof fetch = fetch): Promise<Response> {
  let url = new URL(address)
  if (url.protocol !== "https:") return fetchImpl(address, init)
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const res = await fetchImpl(url.href, { ...init, redirect: "manual" })
    const location = REDIRECTS.has(res.status) ? res.headers.get("location") : null
    if (location === null) return res
    await res.body?.cancel()
    url = new URL(location, url)
    // The target is not repeated: a redirect may carry a signature.
    if (url.protocol !== "https:") throw new Error("redirected from https to an address that is not https; not followed")
  }
  throw new Error("redirected too many times")
}
