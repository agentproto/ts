/**
 * The address of the approval page app for one request: the card's button has to lead to the page that holds the code.
 *
 * `approvals.uiBaseUrl` is the operator's own page base — it is what proves a phone can reach this daemon (a device route under
 * `/d/<route>/…`, or a tunnel), and it is not this module's business to second-guess it. What this module fixes is the other
 * half: which app's page the address names. A base that names another app's page (`/apps/@agentproto/session-chat/ui`) would
 * send the reader to a page with no code of its own, so the app segment is replaced by the page app's id and nothing else about
 * the base changes — same origin, same device route, same sub-path.
 *
 * Everything else is refused rather than guessed: a base that names no app page, a query or a fragment already on it, or any
 * base the product's own approval-link check refuses (scheme, credentials, a credential-looking query key, a missing base). The
 * `?approval=` parameter is added by that same check, so there is one place that writes it.
 */

import { APPROVAL_PAGE_APP_ID } from "@agentproto/apps"

import { buildApprovalUrl, checkApprovalUrl } from "../mcp-modern/human-gate.js"
import { cardPageRefusal, currentApprovalPageSettings } from "./link-gate.js"

/** `<device route>?/apps/<app id>/ui<sub-path>`, anchored: the whole path is the app's page, not a prefix of something else. */
const APP_PAGE_PATH = /^(?:(?<route>\/d\/[^/]+))?\/apps\/(?<app>@[^/]+\/[^/]+|[^/@][^/]*)\/ui(?<rest>(?:\/.*)?)$/

/**
 * The page app's address for `approvalId`, or undefined when the base cannot be turned into one. The app id in the result is
 * always `pageAppId`: the reader lands on the page whose code decides.
 */
export function pageAppUrl(base: string | undefined, pageAppId: string, approvalId: string): string | undefined {
  if (base === undefined || pageAppId.trim() === "") return undefined
  let parsed: URL
  try {
    parsed = new URL(base)
  } catch {
    return undefined
  }
  // The base names one app page and nothing beside it: a query or a fragment cannot survive the rewrite (the request is named
  // by the approval id, appended below by the check).
  if (parsed.search !== "" || parsed.hash !== "") return undefined
  // Credentials are the address's own business and never survive the rewrite below (only its origin and path are reused): refused,
  // not silently dropped.
  if (parsed.username !== "" || parsed.password !== "") return undefined
  let path: string
  try {
    path = decodeURIComponent(parsed.pathname)
  } catch {
    return undefined
  }
  const found = APP_PAGE_PATH.exec(path)
  if (found?.groups === undefined) return undefined
  const { route, rest } = found.groups
  // Rebuilt from the origin and the rewritten path: the query and the fragment were refused above, so nothing else is lost.
  const checked = checkApprovalUrl(`${parsed.origin}${route ?? ""}/apps/${pageAppId}/ui${rest ?? ""}`, approvalId)
  return checked.ok ? checked.url : undefined
}

/**
 * What a card says when the page's own address cannot be built: the request goes out in full, where it can be read and answered,
 * and it promises no page. Nothing internal in it — the cause belongs to the log, not to whoever reads the card.
 */
export const PAGE_ADDRESS_REFUSAL = "This request is sent here in full: answer it from this chat, or from the window that asked for it."

/** The two settings this address depends on: the operator's page base, and whether that page answers at all. */
export interface CardPageSettings {
  uiBaseUrl?: string | undefined
  pageDecides?: boolean | undefined
}

/**
 * What a card's button carries for `approvalId`, or the sentence the card says instead — one place, so the daemon's wiring stays
 * one call and every rule below is testable without it.
 *
 * Turned on, the button opens the daemon's page app on the operator's own base: same host and device route (the address a phone
 * already reaches), the app segment ours. Turned off, the configured page exactly as before, refusals included — nothing of this
 * page app reaches a card while the setting is off.
 */
export function cardPageUrl(settings: CardPageSettings | undefined, approvalId: string): string | { refusal: string } | undefined {
  if (settings?.pageDecides === true) {
    return pageAppUrl(settings.uiBaseUrl, APPROVAL_PAGE_APP_ID, approvalId) ?? { refusal: PAGE_ADDRESS_REFUSAL }
  }
  const refusal = cardPageRefusal(settings?.uiBaseUrl)
  return refusal !== undefined ? { refusal } : buildApprovalUrl(settings?.uiBaseUrl, approvalId)
}

/** What a card's button carries at this instant: an address and whether the page behind it decides, or the sentence instead. */
export type CardPage = { url: string; decides: boolean } | { refusal: string; decides: boolean }

/**
 * What a card's button carries now, from the settings as they stand now — or `undefined` when there is no page to name at all,
 * which leaves the card exactly the card it always was.
 *
 * The role and the address come from ONE read, the very read `currentApprovalPageApp` judges the exchange with: a card built from
 * the settings the daemon saw at boot would keep promising a page the operator has since turned off, or stop promising the one just
 * turned on, until the daemon restarts — and the button would lead to a page the door refuses. With the setting off there is nothing
 * to promise, and an unreadable read promises nothing either: both answer `undefined`, which leaves the card exactly the card it
 * always was. The sentence is for a page that was turned on and cannot be named — never for the ordinary card.
 */
export async function currentCardPage(approvalId: string): Promise<CardPage | undefined> {
  const settings = await currentApprovalPageSettings()
  // Unknown is not refused: a card that carried no page before this app existed must not start explaining one.
  if (settings === undefined) return undefined
  const decides = settings.pageDecides === true
  const page = cardPageUrl(settings, approvalId)
  if (page === undefined) return decides ? { refusal: PAGE_ADDRESS_REFUSAL, decides } : undefined
  return typeof page === "string" ? { url: page, decides } : { ...page, decides }
}

/**
 * A card's page value with the host's link-policy sentence in front of it: that door decides nothing about this page, so the
 * sentence replaces the address — and what the settings said about the page still travels with it, for the cards that only need to
 * know whether a page could answer. A card with no page keeps none: the sentence is about the door, not a page to open.
 */
export const withLegacyRefusal = (page: CardPage | undefined, legacy: string | undefined): CardPage | undefined =>
  legacy === undefined ? page : { refusal: legacy, decides: page?.decides === true }
