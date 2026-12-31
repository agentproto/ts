/**
 * The pairing service worker (AIP-59 §5): registered once per paired daemon
 * with scope `/d/<id>/`, it answers fetches from the daemon, through the E2E
 * rendezvous tunnel (`@agentproto/pairing`). Under the scope the request is
 * forwarded with its prefix stripped; on the daemon's own origin, requests
 * outside the scope (the daemon's own root routes: `/inbound/:slug`,
 * `/api/*`, `/mcp`, …) are forwarded verbatim, so a controlled page's
 * root-absolute `fetch` — any method, body included — reaches the daemon the
 * same way it does on a direct origin instead of falling through to the edge
 * Worker's static bundle. The edge-served bundle (the pair and status pages,
 * the worker script, hashed assets) is excluded; see src/lib/route.ts.
 *
 * ONE `TunnelClient` per registration, at module scope, shared by every fetch
 * event (§5.3): the daemon parks a bounded number of channels per pairing, so
 * the pages never connect themselves; they ask this worker for its state
 * instead (`agentproto-pair:*` messages, see src/lib/pair.ts). When the
 * browser stops an idle worker the client goes with it, and the next event
 * builds a new one (§5.7).
 *
 * Responses synthesized here from the daemon (the Control Center document
 * included) never pass through the edge Worker, so they don't carry its
 * headers: the daemon UI's CSP is the daemon's own responsibility.
 *
 * Bundled by scripts/build.mjs to dist/pair-sw.js.
 */

import {
  connect,
  createIndexedDbCloseJournal,
  createIndexedDbCredentialStore,
  recoverPairing,
  TunnelClientError,
  type PairCredential,
  type StateChange,
  type TunnelClient,
} from "@agentproto/pairing"
import { pageMode, scopeCredentialStore } from "./lib/host"
import { pageRecoveryStore } from "./lib/recovery"
import {
  CONTROL_CENTER_PATH,
  isOutdatedPairingError,
  isPairingId,
  nextHandshakeTimeoutStreak,
  statusPath,
  type PairState,
  type PairWorkerRequest,
  type PairWorkerStatus,
} from "./lib/pair"
import { proxyRoute, scopePrefix } from "./lib/route"
import { fetchThroughTunnel } from "./lib/proxy-fetch"
import {
  bareAssetRequest,
  fetchUiAsset,
  fetchUiDocument,
  isUiAssetRequest,
  isUiDocumentRequest,
  pruneUiCaches,
  UI_CACHE_NAME,
} from "./lib/ui-cache"

declare const self: ServiceWorkerGlobalScope

/** Offline this long with a Control Center open → send it to the status page
 *  (which shows "daemon offline, retrying" and comes back once connected). A
 *  short blip stays invisible: the Control Center retries on its own. */
const OFFLINE_GRACE_MS = 8_000

const scope = new URL(self.registration.scope).pathname // "/d/<id>/"
const id = scope.split("/")[2] ?? ""
// One source for the prefix rule (src/lib/route.ts): the registration scope
// is `pairingScope(id)` by construction, so this is the same "/d/<id>".
const prefix = scopePrefix(id)
const mode = pageMode(self.location.hostname)

// On a daemon origin this only ever yields that daemon's credential (§5.8).
const store = scopeCredentialStore(createIndexedDbCredentialStore(), pageMode(self.location.hostname))
// The redundant recovery copies (cookie read through `cookieStore` where the
// worker has it, plus IndexedDB). See lib/recovery.ts.
const recoveries = pageRecoveryStore({ document: null, scopeUrl: self.registration.scope })
/** After a failed recovery attempt, wait before dialing again (every fetch and
 *  every status poll would otherwise retry it): 1 min, doubling up to 15 min,
 *  reset by a success. Each attempt that reaches the broker spends one slot of
 *  the record's write-ahead list, so a daemon that stays unreachable for hours
 *  must not be retried every minute. */
const RECOVERY_RETRY_MIN_MS = 60_000
const RECOVERY_RETRY_MAX_MS = 15 * 60_000
let recoveryFailedAt = 0
let recoveryFailures = 0
const recoveryRetryMs = (): number =>
  Math.min(RECOVERY_RETRY_MIN_MS * 2 ** Math.max(0, recoveryFailures - 1), RECOVERY_RETRY_MAX_MS)
let client: TunnelClient | null = null
let building: Promise<TunnelClient> | null = null
let notPaired = false
let handshakeTimeouts = 0
let offlineTimer: ReturnType<typeof setTimeout> | null = null

class NotPairedError extends Error {
  readonly code = "not_paired"
}

function getClient(): Promise<TunnelClient> {
  // Kept even when closed as outdated: rebuilding would only be refused again.
  if (client && (client.state !== "closed" || isOutdatedPairingError(client.lastError))) {
    return Promise.resolve(client)
  }
  building ??= (async () => {
    let credential = isPairingId(id) ? await store.get(id) : undefined
    // The browser lost its key but may still hold the recovery secret: get the
    // pairing back through the daemon, with no QR (a fresh key, a renewed secret).
    if (!credential && isPairingId(id) && Date.now() - recoveryFailedAt > recoveryRetryMs()) {
      credential = await tryRecover()
    }
    notPaired = !credential
    if (!credential) throw new NotPairedError(`no pairing stored for ${id}`)
    const c = connect(credential, {
      store,
      // Why this worker's channels end, reported to the daemon on the next hello.
      closeJournal: createIndexedDbCloseJournal(`${id}:worker`),
      // In-scope requests (`/d/<id>/…`) drop the scope prefix; a daemon
      // origin's out-of-scope requests (see ./route) map to the daemon
      // verbatim. Nothing else reaches here.
      mapPath: url =>
        url.pathname.startsWith(`${prefix}/`)
          ? url.pathname.slice(prefix.length) + url.search
          : url.pathname + url.search,
    })
    c.onStateChange(change => onState(c, change))
    client = c
    return c
  })().finally(() => {
    building = null
  })
  return building
}

async function tryRecover(): Promise<PairCredential | undefined> {
  try {
    const record = await recoveries.get(id)
    if (!record) return undefined
    const credential = await recoverPairing(record, {
      recoveryStore: recoveries,
      store,
      dialTimeoutMs: 6_000,
      // A busy daemon can take a while to answer; giving up early only
      // spends a write-ahead slot for nothing.
      handshakeTimeoutMs: 20_000,
      greetingTimeoutMs: 10_000,
    })
    recoveryFailedAt = 0
    recoveryFailures = 0
    return credential
  } catch (err) {
    recoveryFailures += 1
    recoveryFailedAt = Date.now()
    // The daemon says this device is unpaired: nothing to recover, and the
    // record must not keep retrying.
    if (err instanceof TunnelClientError && err.code === "revoked") await recoveries.delete(id).catch(() => {})
    return undefined
  }
}

function dropClient(): void {
  client?.close()
  client = null
  notPaired = false
  handshakeTimeouts = 0
}

function currentStatus(): PairWorkerStatus {
  const err = client?.lastError
  // A credential from before the current pairing protocol is refused before
  // any dial; key on the error as well as the state.
  const state: PairState = notPaired
    ? "not_paired"
    : isOutdatedPairingError(err)
      ? "outdated"
      : (client?.state ?? "connecting")
  return {
    type: "agentproto-pair:state",
    id,
    state,
    ...(client ? { daemonName: client.credential.name } : {}),
    ...(err && state !== "open" ? { error: { code: err.code, message: err.message } } : {}),
    handshakeTimeouts,
  }
}

async function broadcast(): Promise<void> {
  const status = currentStatus()
  const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true })
  for (const w of windows) w.postMessage(status)
}

/** Send every Control Center this worker controls to the status page. */
async function leaveControlCenter(state: PairState): Promise<void> {
  const windows = await self.clients.matchAll({ type: "window" })
  for (const w of windows) {
    const here = new URL(w.url)
    const next = here.pathname + here.search + here.hash
    void w.navigate(`${statusPath(id)}?state=${state}&next=${encodeURIComponent(next)}`).catch(() => {})
  }
}

function onState(c: TunnelClient, change: StateChange): void {
  if (c !== client) return
  const state = isOutdatedPairingError(change.error ?? c.lastError) ? "outdated" : change.state
  const err = change.error ?? c.lastError
  handshakeTimeouts = nextHandshakeTimeoutStreak(handshakeTimeouts, {
    state,
    ...(err ? { error: { code: err.code } } : {}),
  })
  void broadcast()
  if (offlineTimer && state !== "offline") {
    clearTimeout(offlineTimer)
    offlineTimer = null
  }
  // Both terminal: the client stops retrying, and only a new pairing helps.
  if (state === "revoked") void recoveries.delete(id).catch(() => {})
  if (state === "revoked" || state === "outdated") void caches.delete(`${UI_CACHE_NAME}:${id}`).catch(() => {})
  if (state === "revoked" || state === "outdated") void leaveControlCenter(state)
  if (state === "offline" && !offlineTimer) {
    offlineTimer = setTimeout(() => {
      offlineTimer = null
      if (client === c && c.state !== "open") void leaveControlCenter("offline")
    }, OFFLINE_GRACE_MS)
  }
}

/** The `state=` hint for the status page. */
function errorCode(err: unknown): string {
  if (isOutdatedPairingError(err)) return "outdated"
  if (err instanceof TunnelClientError || err instanceof NotPairedError) return err.code
  return "error"
}

/** A pairing in a terminal state must not be answered from the cache. */
function cacheUsable(c: TunnelClient): boolean {
  return c.state !== "revoked" && c.state !== "outdated"
}

/** Cache Storage can be unavailable (private mode, quota): then go uncached. */
async function openUiCache(): Promise<Cache | null> {
  try {
    return await caches.open(`${UI_CACHE_NAME}:${id}`)
  } catch {
    return null
  }
}

async function proxy(request: Request, daemonPath: string, waitUntil: (work: Promise<unknown>) => void): Promise<Response> {
  try {
    const c = await getClient()
    // The client's mapPath maps the request to the daemon: in-scope paths
    // drop the scope prefix; a daemon origin's out-of-scope requests (the
    // daemon's own root routes, see ./route) map verbatim.
    if (isUiDocumentRequest(request.method, `${daemonPath}${new URL(request.url).search}`, request.destination) && cacheUsable(c) && typeof caches !== "undefined") {
      const cache = await openUiCache()
      if (!cache) return await fetchThroughTunnel(c, request)
      return await fetchUiDocument({
        cache,
        request,
        fetcher: r => fetchThroughTunnel(c, r),
        waitUntil,
      })
    }
    if (isUiAssetRequest(request.method, daemonPath)) {
      // No Origin on its way to the daemon (see bareAssetRequest).
      const bare = bareAssetRequest(request)
      if (cacheUsable(c) && typeof caches !== "undefined") {
        const cache = await openUiCache()
        if (cache) {
          return await fetchUiAsset({
            cache,
            request: bare,
            fetcher: r => fetchThroughTunnel(c, r),
            waitUntil,
          })
        }
      }
      return await fetchThroughTunnel(c, bare)
    }
    return await fetchThroughTunnel(c, request)
  } catch (err) {
    // The page went away (or cancelled the request): nobody reads this.
    if (request.signal.aborted) throw err
    const code = errorCode(err)
    if (request.mode === "navigate") {
      // A page load that can't reach the daemon lands on the status page,
      // which retries and comes back here once the tunnel is up.
      const url = new URL(request.url)
      const next = encodeURIComponent(url.pathname + url.search)
      return Response.redirect(`${statusPath(id)}?state=${code}&next=${next}`, 302)
    }
    const message = err instanceof Error ? err.message : String(err)
    return Response.json({ error: code, message }, { status: code === "revoked" ? 410 : 503 })
  }
}

self.addEventListener("install", () => {
  void self.skipWaiting()
})

self.addEventListener("activate", event => {
  event.waitUntil(
    Promise.all([
      self.clients.claim(),
      // Older cache versions and other pairings' buckets must not linger.
      pruneUiCaches(caches, id).catch(() => {}),
    ]),
  )
})

self.addEventListener("fetch", event => {
  const url = new URL(event.request.url)
  // A controlled page's requests elsewhere (other origins, this bundle's own
  // routes) go to the network as usual (§5.1: answer only what the daemon is
  // behind — see ./route for the exact set).
  if (url.origin !== self.location.origin) return
  // A WebSocket upgrade cannot be answered through the tunnel's HTTP fetch
  // (the client speaks http_request/response frames only): leave it to the
  // network, exactly as before. Today's engines don't even dispatch a fetch
  // event for a WS handshake — the guard is future-proofing in case one ever
  // starts surfacing them to a controlled page.
  if ((event.request.mode as string) === "websocket") return
  const route = proxyRoute(url.pathname, id, mode)
  if (url.pathname === scope && event.request.mode === "navigate") {
    // The scope root (home-screen launches, bare links) opens the Control Center.
    event.respondWith(Response.redirect(`${prefix}${CONTROL_CENTER_PATH}${url.search}`, 302))
    return
  }
  if (route.kind === "network") return
  event.respondWith(proxy(event.request, route.daemonPath, work => event.waitUntil(work)))
})

self.addEventListener("message", event => {
  const data = event.data as PairWorkerRequest | undefined
  const source = event.source
  const reply = (): void => {
    if (source && "postMessage" in source) source.postMessage(currentStatus())
  }
  switch (data?.type) {
    case "agentproto-pair:status":
      event.waitUntil(getClient().then(reply, reply))
      break
    case "agentproto-pair:reconnect":
      // An explicit retry (button, network back) may try recovery right away;
      // the backoff itself keeps growing until a success.
      recoveryFailedAt = 0
      client?.reconnect()
      event.waitUntil(getClient().then(reply, reply))
      break
    case "agentproto-pair:reset":
      dropClient()
      event.waitUntil(caches.delete(`${UI_CACHE_NAME}:${id}`).catch(() => false))
      event.waitUntil(getClient().then(reply, reply))
      break
  }
})
