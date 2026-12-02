/**
 * Which same-origin requests the pairing service worker answers from the
 * daemon (AIP-59 §5), and which go to the network (the edge Worker's static
 * bundle). Kept free of Worker/DOM types so both sw.ts and vitest use it.
 *
 * Under the worker's scope (`/d/<id>/`), everything is proxied: the daemon
 * path is the scope prefix stripped (§5.1). On a daemon's OWN origin
 * (`<fingerprint>.<pair domain>`), requests OUTSIDE the scope are proxied to
 * the daemon verbatim too: the daemon's own routes live at the root
 * (`/inbound/:slug`, `/api/*`, `/mcp`), and a page the worker controls (the
 * Control Center and every daemon-served app it opens) addresses them the
 * same way it would on a direct origin — a root-absolute `fetch("/api/…")`
 * must not fall through to the edge Worker's static bundle, whose only answer
 * for non-GET traffic is 405. Origin isolation is not affected: the whole
 * origin already belongs to one daemon (§5.8), and the credential store is
 * locked to it (scopeCredentialStore), so these requests ride the same one
 * credential the scope's requests do.
 *
 * The edge Worker's own files stay network-served on both kinds of origin —
 * the worker must never fetch its own script or the pairing pages it is
 * supposed to be offline during.
 */

import type { PageMode } from "./host"
import { pairingScope } from "./pair"

export type ProxyRoute =
  /** Under the worker's scope: proxy, stripping the scope prefix. */
  | { kind: "scope"; daemonPath: string }
  /** On a daemon origin, outside the scope: proxy the path verbatim (the
   *  daemon's own routes live at the origin root). */
  | { kind: "root"; daemonPath: string }
  /** Serve from the network (the edge Worker's static bundle or the pairing
   *  status pages). */
  | { kind: "network" }

/** The `/d/<id>` prefix (no trailing slash) whose remainder maps to the
 *  daemon, as sw.ts has always sliced it. */
export function scopePrefix(id: string): string {
  return pairingScope(id).slice(0, -1)
}

/** Exact paths the edge Worker answers itself, never proxied. */
const NETWORK_EXACT = new Set([
  // The worker script: fetching it through itself would never terminate.
  "/pair-sw.js",
  // The pairing offer flow and the status-page launcher.
  "/pair",
  "/pair/",
  // Edge-served metadata and brand assets (the hashed /assets/* bundle too).
  "/manifest.webmanifest",
  "/.well-known/agentproto-pair-page.json",
])

function isNetworkRoute(pathname: string): boolean {
  if (NETWORK_EXACT.has(pathname)) return true
  if (pathname.startsWith("/assets/")) return true
  // Status pages, ours (`/d/<id>` exact and any deeper odd path outside the
  // scope) and every other pairing's — the scope branch already owns this
  // daemon's own `/d/<id>/…`.
  if (pathname === "/d" || pathname === "/d/" || pathname.startsWith("/d/")) return true
  return /^\/icon-[0-9]+\.(?:png|svg)$/.test(pathname) || pathname === "/icon.svg"
}

// `/` is deliberately NOT in the excluded set: on a daemon origin a
// root-absolute request to it maps to the daemon's own root (the daemon UI),
// exactly as the same request does on a direct origin — even though the edge
// Worker serves the pair-page document there. Top-level navigations to `/`
// are not controlled by this worker anyway (their navigation scope is the
// origin root); only a controlled page's fetch reaches this decision.

/** Decide how the pairing service worker answers one same-origin request.
 *  `id` is the pairing (daemon fingerprint) the worker is registered for;
 *  `mode` the origin's page mode (§5.8). */
export function proxyRoute(pathname: string, id: string, mode: PageMode): ProxyRoute {
  const prefix = scopePrefix(id)
  if (pathname.startsWith(`${prefix}/`)) {
    return { kind: "scope", daemonPath: pathname.slice(prefix.length) }
  }
  if (mode.kind !== "daemon") return { kind: "network" }
  if (isNetworkRoute(pathname)) return { kind: "network" }
  return { kind: "root", daemonPath: pathname }
}
