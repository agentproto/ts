/**
 * The phone address of the approval page, found by ROLE.
 *
 * A card that offers to open one request must name the page that can show it. Today that address comes from
 * `approvals.uiBaseUrl`, a value written by hand: it can name an app that a phone cannot reach at all (the approvals panel
 * is served on its own origin, from this machine only) and nothing notices. This module answers the question the other way
 * round: which app plays the approval-page ROLE, and where does a phone reach THAT app's page — or, when there is no such
 * place, why there is none, so the card can carry no button instead of a dead one.
 *
 * It deliberately knows nothing about one request: it returns the page's address, and the caller adds `?approval=<id>`
 * with the URL check it already uses. It also never falls back to the setting: an address it cannot derive by role is a
 * refusal, not a guess.
 */

import { publicHttpsUrl } from "../links/rule.js"
import { assertAppId, resolveAppShareLink } from "../tunnels/app-links.js"

/** Why a phone address could not be named. Each one is a case the caller can act on, so none is a bare string. */
export type ApprovalPageRefusal =
  /** Nothing plays the approval-page role (no app id, or a blank one). */
  | "no_app"
  /** The app plays the role but is served on its own origin: reachable from this machine only, never from a phone. */
  | "own_origin_only"
  /** The app could be the page, but no paired device and no tunnel link points at it. */
  | "no_phone_address"
  /** An address was found and cannot be used as one (not https, a local host, credentials, an id that is not a URL segment). */
  | "unusable_address"

export type ApprovalPageAddress =
  | { ok: true; appId: string; url: string; via: "device" | "tunnel" }
  | { ok: false; appId?: string; reason: ApprovalPageRefusal; detail: string }

export interface ApprovalPageAddressInput {
  /** The app that plays the approval-page role. Read from the role, never from `approvals.uiBaseUrl`. */
  appId: string | undefined
  /**
   * EVERY app served on its own origin: `isolatedIdsOf(input)` of `http/edge.ts`, which adds the apps the operator lists in
   * `apps.isolated` to `OWN_ORIGIN_PANEL_APPS`. The panels alone are not enough. REQUIRED, never defaulted: the edge refuses those apps
   * off the machine whatever the setting says, so an address built for one of them is a link to nothing. A caller that
   * forgot the list would silently widen this rule; a caller that must pass it cannot.
   */
  ownOriginApps: readonly string[]
  /** The permanent route a paired device knows this daemon by (`/d/<routeId>/…`). */
  routeId?: string | undefined
  /** The daemon's public origin (`https://<fqdn>`), no path. */
  publicBase?: string | undefined
  /** The fallback link when no device is paired: a tunnel URL that already points at the app UI. */
  tunnelUrl?: string | undefined
}

/** App ids compare case- and space-insensitively, the way the isolation table compares them. Renamed-app aliases are the
 *  caller's business: it resolves both sides to installed ids before asking. */
const sameApp = (a: string, b: string): boolean => a.trim().toLowerCase() === b.trim().toLowerCase()

/**
 * Where a phone opens the approval page, or why it cannot. The winning link is the product's own rule
 * ({@link resolveAppShareLink}): the permanent device route when a device is paired and the daemon's public base is known,
 * else the tunnel fallback, else a named refusal.
 */
export function approvalPageAddress(input: ApprovalPageAddressInput): ApprovalPageAddress {
  const appId = input.appId?.trim()
  if (!appId) return { ok: false, reason: "no_app", detail: "no app plays the approval-page role" }
  if (input.ownOriginApps.some(id => sameApp(id, appId))) {
    return {
      ok: false,
      appId,
      reason: "own_origin_only",
      detail: `${appId} is served on its own origin, which a phone cannot reach`,
    }
  }
  try {
    assertAppId(appId)
  } catch {
    return { ok: false, appId, reason: "unusable_address", detail: "the app id cannot be a segment of the page route" }
  }

  const link = resolveAppShareLink({
    appId,
    routeId: input.routeId,
    publicBase: input.publicBase,
    tunnelUrl: input.tunnelUrl,
  })
  if (link.kind === "none") return { ok: false, appId, reason: "no_phone_address", detail: link.reason }

  let parsed: URL
  try {
    parsed = new URL(link.url)
  } catch {
    return { ok: false, appId, reason: "unusable_address", detail: "the phone address is not a URL" }
  }
  // The HOST is what a phone has to reach, and the product already has one rule for that: `publicHttpsUrl` (https, a public
  // name, no port). A local name, an IP literal, a quick tunnel (`*.trycloudflare.com`) or a sandbox's raw port address is
  // not a phone address, so it is a refusal here too — a second list of names would drift from that one. The rule is asked
  // about the origin alone: an app's page path carries `@`, which the rule reads as userinfo.
  if (publicHttpsUrl(`${parsed.protocol}//${parsed.host}`) === undefined) {
    return {
      ok: false,
      appId,
      reason: "unusable_address",
      detail: "the phone address is not one the product's link rule accepts (https, a public name, no port)",
    }
  }
  if (parsed.username || parsed.password) {
    return { ok: false, appId, reason: "unusable_address", detail: "the phone address carries credentials" }
  }
  // A query or a fragment cannot survive the page path (the device route appends `/d/…` to this base), and the request is
  // named by the caller, through its own URL check: nothing here appends `?approval=` to an address that already has one.
  if (parsed.search || parsed.hash) {
    return { ok: false, appId, reason: "unusable_address", detail: "the phone address carries a query or a fragment" }
  }
  return { ok: true, appId, url: link.url, via: link.kind }
}
