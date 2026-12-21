/**
 * Keep an app's UI document (the Control Center is one inlined file of several
 * MB) in the browser after it arrived once, so reopening it does not cross the
 * tunnel again.
 *
 * The daemon's uplink, not the phone's, is the narrow part of the path: a 4 MB
 * page is about 2.3 MB sealed on the wire even gzipped, and a pairing channel
 * that drops before it finishes restarts it from the first byte. Once one copy
 * has arrived, every later open is served from the cache at once and checked in
 * the background with `If-None-Match`: an unchanged page costs a 304.
 *
 * Only a complete 200 that carries an `ETag` is stored (no ETag means no cheap
 * check, so a background refresh would resend the whole page). Free of Worker
 * types so vitest can drive it with a Map-backed cache.
 */

/** One entry per URL; bump the suffix to drop every stored document. */
export const UI_CACHE_NAME = "agentproto-ui-document:v1"

/** `/apps/<scope>/<name>/ui` or `/apps/<name>/ui`, with or without the trailing
 *  slash: the page itself, never its sub-routes or API. */
const UI_DOCUMENT_PATH = /^\/apps\/(?:@[^/]+\/)?[^/]+\/ui\/?$/

/** The daemon varies the document's framing headers (CSP frame-ancestors,
 *  X-Frame-Options, etag) on Origin / Referer / Sec-Fetch-Dest and on
 *  `?embed=`: a copy cached for one context must not serve another, so
 *  embedded loads always go to the daemon. */
export function isUiDocumentRequest(method: string, daemonPath: string, destination = ""): boolean {
  if (method !== "GET") return false
  if (destination === "iframe" || destination === "frame" || destination === "embed" || destination === "object") return false
  const [path = "", query = ""] = daemonPath.split("?")
  if (/(^|&)embed(=|&|$)/.test(query)) return false
  return UI_DOCUMENT_PATH.test(path)
}

export interface UiCache {
  match(request: Request): Promise<Response | undefined>
  put(request: Request, response: Response): Promise<void>
  delete?(request: Request): Promise<boolean>
}

function storable(res: Response): boolean {
  return res.status === 200 && res.headers.has("etag")
}

export async function fetchUiDocument(opts: {
  cache: UiCache
  request: Request
  /** The tunnel fetch. */
  fetcher: (request: Request) => Promise<Response>
  /** Keeps the worker alive for the background store / refresh. */
  waitUntil: (work: Promise<unknown>) => void
}): Promise<Response> {
  const { cache, request, fetcher, waitUntil } = opts
  // A bare GET: the key must not depend on request headers.
  const key = new Request(request.url)
  const hit = await cache.match(key).catch(() => undefined)

  if (!hit) {
    const res = await fetcher(request)
    // A page that never finishes (the channel drops mid-body) rejects `put`,
    // so nothing partial is stored.
    if (storable(res)) waitUntil(cache.put(key, res.clone()).catch(() => {}))
    return res
  }

  waitUntil(
    (async () => {
      const headers = new Headers(request.headers)
      const etag = hit.headers.get("etag")
      if (etag) headers.set("if-none-match", etag)
      // Not tied to the page's abort signal: leaving the page must not cancel
      // the refresh.
      const res = await fetcher(new Request(request.url, { headers }))
      if (storable(res)) await cache.put(key, res)
      // The app is gone, or the page lost its ETag: do not keep serving it.
      else if (res.status === 404 || res.status === 410 || res.status === 200) await cache.delete?.(key)
    })().catch(() => {}),
  )
  return hit
}

/** `/apps/<scope>/<name>/ui/assets/<file>`: the lazy pieces a UI loads after
 *  its document (pdf.js, split chunks, stylesheets). The daemon serves them
 *  with an immutable cache-control, and the app names them by version or hash,
 *  so a stored copy never needs a check. */
const UI_ASSET_PATH = /^\/apps\/(?:@[^/]+\/)?[^/]+\/ui\/assets\/[A-Za-z0-9_-][A-Za-z0-9._-]*$/

export function isUiAssetRequest(method: string, daemonPath: string): boolean {
  return method === "GET" && UI_ASSET_PATH.test(daemonPath.split("?")[0] ?? "")
}

/** The request the daemon should see for a static asset: a bare GET with no
 *  browser-set headers. A browser sends `Origin` on a module script (it is a
 *  CORS-mode fetch), and the daemon's browser drive-by guard refuses an Origin
 *  that is not on its allowlist: the pair page's own origin is not, so every
 *  chunk of a split UI came back 403 while the stylesheet (no Origin) loaded.
 *  Built in script, the new Request carries none of them; the tunnel is already
 *  authenticated, and a hashed build file holds no session state. */
export function bareAssetRequest(request: Request): Request {
  return new Request(request.url, {
    method: "GET",
    headers: { accept: request.headers.get("accept") ?? "*/*" },
    signal: request.signal,
  })
}

/** Cache-first, no revalidation. A body cut by a dropped channel rejects `put`
 *  and stores nothing, so the next try starts that one file again, not the page. */
export async function fetchUiAsset(opts: {
  cache: UiCache
  request: Request
  fetcher: (request: Request) => Promise<Response>
  waitUntil: (work: Promise<unknown>) => void
}): Promise<Response> {
  const { cache, request, fetcher, waitUntil } = opts
  const key = new Request(request.url)
  const hit = await cache.match(key).catch(() => undefined)
  if (hit) return hit
  const res = await fetcher(request)
  // `sw.js` and manifests are served `no-cache` (not hashed): only a response
  // the daemon marks immutable is kept without a check.
  if (res.status === 200 && /\bimmutable\b/i.test(res.headers.get("cache-control") ?? "")) waitUntil(cache.put(key, res.clone()).catch(() => {}))
  return res
}

/** Drop every stored UI document/asset except the bucket of `keepId`. */
export async function pruneUiCaches(store: { keys(): Promise<string[]>; delete(name: string): Promise<boolean> }, keepId: string | null): Promise<void> {
  const keep = keepId === null ? null : `${UI_CACHE_NAME}:${keepId}`
  for (const name of await store.keys()) {
    if (name.startsWith("agentproto-ui-document:") && name !== keep) await store.delete(name)
  }
}
