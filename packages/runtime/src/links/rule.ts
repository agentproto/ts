/**
 * The one rule for links: "this target, for this person" gives a link on one
 * route, or a refusal. Pure and synchronous: no I/O, no clock (`now` is passed).
 * Nothing calls it yet.
 *
 * Two inputs, kept apart. `LinkRequest` is what an agent or a button says: a
 * target and a person. `LinkFacts` is what the host established itself. No field
 * of the request can choose an origin, a device route, a privacy level or a
 * fallback, and only the fields read here reach the result.
 *
 * A link gives no right by itself and proves nothing later: each route checks
 * the recipient again when the link is opened. What is checked here is the
 * RECIPIENT's right: a decision minted by `decide()` for `app.screen.open` on
 * the app actually installed and served (or, on this machine only, the minted
 * operator proof). The requester must be the recipient: the person asking for
 * themself, or an agent asking for the person it is answering, as the server
 * says. Anyone else is refused on every row. `decide()` is not asked on behalf
 * of the agent (it denies every agent in this version).
 *
 * The host establishes the facts, calls `decide()` (with the installed app id,
 * never the requested one) and calls `resolveLink` in one synchronous step, and
 * caches none of it.
 *
 * Remote origins come from the configured pair page, tunnel provider or share;
 * the list of refused host names below is only a safety net.
 *
 * Once a route is selected it is never changed: a route that is missing, down or
 * in an unknown state is a refusal naming it. A missing fact closes.
 *
 * Texts belong to the channel that shows the result: only stable codes here.
 */

import { isSameApp } from "@agentproto/apps"
import { resolvePairPageUrl } from "@agentproto/secrets/pairing/browser"
import { isAllowedDecision, type AccessDecision } from "../access/decide.js"
import type { ProvedIdentity } from "../access/identity.js"
import { encodeResource } from "../access/resource-path.js"
import { parseOpenSubpath } from "../apps/ui-page-path.js"
import { isLocalOperatorProof, type LocalOperatorProof } from "../operator-proof/local-operator.js"
import { assertAppId, permanentDeviceAppUrl } from "../tunnels/app-links.js"

export type LinkTarget =
  | { kind: "app"; appId: string; page?: string }
  | { kind: "session"; sessionId: string }
  | { kind: "approval"; approvalId: string }

/** What an agent or a button provides. */
export interface LinkRequest {
  /** The host's own reference of the person who will open the link. */
  for: string
  target: LinkTarget
}

export type DetailKind = Exclude<LinkTarget["kind"], "app">
export type RouteState = "ready" | "not-set-up" | "unavailable"
export type LinkRoute = "local" | "paired" | "telegram-owner-door" | "existing-share"

/** The chat or screen where the link will be delivered, as the channel adapter established it. */
export type LinkChannel =
  | { kind: "local-console" }
  /** A paired browser or device. */
  | { kind: "paired"; authorized?: boolean }
  | {
      kind: "telegram"
      /** `open-in-browser`: the person pressed the separate end-to-end button. */
      action: "open" | "open-in-browser"
      privateChat?: boolean
      botListed?: boolean
      /** Derived from the recipient's identity, never from the chat or the requester. */
      owner?: boolean
    }
  /** A browser that is not paired. */
  | { kind: "web" }

/** A protected share that already exists. The rule creates none and mints no token. */
export interface ShareFact {
  /** The person it was granted to (same reference as `LinkRequest.for`). */
  for: string
  /** The installed id of the app it covers. */
  appId: string
  target: LinkTarget
  channel: LinkChannel["kind"]
  protection: "expiring-link" | "telegram-account" | "code" | "named-guest"
  expiresAt: string
  /** The installation that serves it. */
  installation: string
  state?: RouteState
  url: string
}

/** What the host establishes. Every part is optional because a missing one refuses. */
export interface LinkFacts {
  recipient?: { ref: string; identity: ProvedIdentity }
  /** An agent's `answering` is the author of the message being answered. */
  requester?: { kind: "person"; identity: ProvedIdentity } | { kind: "agent"; answering?: ProvedIdentity }
  channel?: LinkChannel
  /** From `decide()`, for the recipient. A hand-made object is refused. */
  decision?: AccessDecision
  /** The recipient proved they are the operator at the local console. */
  operatorProof?: LocalOperatorProof
  /** The installation that holds the target. */
  installation?: { fingerprint: string }
  app?: {
    /** The id actually installed and served (an app can also be known under an older one). */
    id: string
    remote?: "open" | "closed"
    /** Unknown counts as `true`. */
    requiresEncrypted?: boolean
    telegramDoor?: "allowed" | "denied"
  }
  /** The target as found: which app serves it, in which installation. */
  found?: { target: LinkTarget; appId: string; installation: string }
  local?: { state?: RouteState; port?: number; installation?: string }
  /** `pairPage` is the `pairing.pairPage` setting; the address also uses `installation`. */
  paired?: { state?: RouteState; pairPage?: string }
  /**
   * `ready` means the button value of the door is in effect on this host. The
   * sender adds that value after the rule: it is never part of `Link`, a tool
   * result, a log or a transcript.
   * `origin` comes from the authorized tunnel provider. `opensByPath`: the
   * details the served app can open by path through the door; none when absent.
   */
  door?: { state?: RouteState; origin?: string; installation?: string; opensByPath?: readonly DetailKind[] }
  share?: ShareFact
  shareProviderOrigin?: string
}

export type LinkReason =
  | "invalid_request"
  | "identity_unproved"
  | "channel_unknown"
  | "channel_not_authorized"
  | "chat_not_private"
  | "bot_not_listed"
  | "installation_unknown"
  | "target_unknown"
  | "target_mismatch"
  | "app_closed_remotely"
  | "requester_not_allowed"
  | "operator_not_proved"
  /** What an agent gets for an unknown target and for missing access alike. */
  | "not_available"
  | "access_denied"
  | "not_owner"
  | "app_not_allowed_on_telegram"
  | "app_requires_encrypted_route"
  | "no_share"
  | "share_not_matching"
  | "share_expired"
  | "paired_address_not_configured"
  | "route_not_set_up"
  | "route_unavailable"
  | "route_state_unknown"
  | "route_address_refused"
  | "target_not_carried_by_route"

export type LinkNextStep =
  | "none"
  | "retry"
  | "open_on_machine"
  | "open_from_paired_browser"
  | "open_from_authorized_chat"
  | "pair_browser"
  | "activate_machine_address"
  | "ask_owner_for_access"
  | "ask_owner_for_share"

export interface Link {
  ok: true
  route: LinkRoute
  url: string
  protection: "operator-proof" | "paired-device" | "owner-proof" | ShareFact["protection"]
  traffic: "on-this-machine" | "end-to-end" | "tunnel-operator"
  expiresAt?: string
}

export interface LinkRefusal {
  ok: false
  reason: LinkReason
  nextStep: LinkNextStep
  /** The selected route, when the refusal is about it. */
  route?: LinkRoute
}

export type LinkResult = (Link | LinkRefusal) & { browser?: Link | LinkRefusal }

const no = (reason: LinkReason, nextStep: LinkNextStep, route?: LinkRoute): LinkRefusal =>
  route === undefined ? { ok: false, reason, nextStep } : { ok: false, reason, nextStep, route }

const FINGERPRINT_RE = /^[0-9a-f]{32}$/
/** A session or approval id: nothing in it needs escaping in a query. */
const DETAIL_ID_RE = /^(?!\.+$)[A-Za-z0-9_.-]{1,128}$/
/** Names that are this machine or its local network, a quick tunnel, or a sandbox's raw port. */
const REFUSED_HOST_SUFFIXES = [".localhost", ".local", ".internal", ".home.arpa", ".trycloudflare.com", ".e2b.app", ".e2b.dev"]

/** `url` parsed, when it is https on a public host name, with no userinfo, query or fragment. Ports require explicit authorization. */
export function publicHttpsUrl(url: unknown, allowPort = false): URL | undefined {
  if (typeof url !== "string" || /[?#@\\\s]/.test(url)) return undefined
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return undefined
  }
  const host = parsed.hostname
  if (parsed.protocol !== "https:" || (parsed.port && !allowPort)) return undefined
  // Userinfo is refused above (`@`). An IPv4 literal, then a single label (`localhost`, any IPv6 literal), a trailing dot.
  if (/^[\d.]+$/.test(host) || !host.includes(".") || host.endsWith(".")) return undefined
  if (REFUSED_HOST_SUFFIXES.some(suffix => host.endsWith(suffix))) return undefined
  // `<port>-<sandbox id>.…` is how sandbox providers name a raw port.
  if (/^\d+-/.test(host)) return undefined
  return parsed
}

/** The target below an app's `/ui`: a page, or the query of a detail. `undefined` when not allowed. */
function targetSuffix(target: LinkTarget): { page: readonly string[]; query: string } | undefined {
  if (target.kind === "app") {
    if (target.page !== undefined && typeof target.page !== "string") return undefined
    const page = parseOpenSubpath(target.page)
    return page && { page, query: "" }
  }
  const [name, id] = target.kind === "session" ? ["session", target.sessionId] : ["approval", target.approvalId]
  if (target.kind !== "session" && target.kind !== "approval") return undefined
  return typeof id === "string" && DETAIL_ID_RE.test(id) ? { page: [], query: `?${name}=${id}` } : undefined
}

const targetKey = (target: LinkTarget): string | undefined => {
  const suffix = targetSuffix(target)
  return suffix && JSON.stringify([target.kind, suffix.page, suffix.query])
}

/** The target read once: what is checked is what is emitted. */
function copyTarget(target: LinkTarget): LinkTarget {
  const kind = target.kind
  if (kind === "app") {
    const { appId, page } = target as Extract<LinkTarget, { kind: "app" }>
    return { kind, appId, page }
  }
  if (kind === "session") return { kind, sessionId: (target as Extract<LinkTarget, { kind: "session" }>).sessionId }
  return { kind, approvalId: (target as Extract<LinkTarget, { kind: "approval" }>).approvalId }
}

function isFound(found: LinkFacts["found"], target: LinkTarget, appId: string, fingerprint: string): boolean {
  return (
    found !== undefined &&
    found.appId === appId &&
    found.installation === fingerprint &&
    targetKey(found.target) === targetKey(target) &&
    (target.kind !== "app" || (found.target.kind === "app" && isSameApp(found.target.appId, target.appId)))
  )
}

const sameIdentity = (a: ProvedIdentity, b: ProvedIdentity): boolean =>
  a.provider === b.provider && a.subject === b.subject

const CHANNEL_PROVIDERS: Record<LinkChannel["kind"], (provider: string) => boolean> = {
  "local-console": p => p === "machine",
  paired: p => p === "paired-browser" || p === "device",
  telegram: p => p === "telegram",
  web: p => p !== "machine",
}

function channelRefusal(channel: LinkChannel | undefined, provider: string): LinkRefusal | undefined {
  if (!channel || !Object.hasOwn(CHANNEL_PROVIDERS, channel.kind)) return no("channel_unknown", "open_from_paired_browser")
  if (!CHANNEL_PROVIDERS[channel.kind](provider)) return no("identity_unproved", "none")
  if (channel.kind === "paired" && channel.authorized !== true) return no("channel_not_authorized", "pair_browser")
  if (channel.kind === "telegram") {
    if (channel.action !== "open" && channel.action !== "open-in-browser") return no("invalid_request", "none")
    if (channel.privateChat !== true) return no("chat_not_private", "open_from_authorized_chat")
    if (channel.botListed !== true) return no("bot_not_listed", "open_from_authorized_chat")
  }
  return undefined
}

/** Why the selected route cannot be used now; it is never traded for another. */
function stateRefusal(route: LinkRoute, state: RouteState | undefined): LinkRefusal | undefined {
  if (state === "ready") return undefined
  if (state === "unavailable") return no("route_unavailable", "retry", route)
  if (state !== "not-set-up") return no("route_state_unknown", "retry", route)
  const nextStep: LinkNextStep =
    route === "paired" ? "pair_browser" : route === "telegram-owner-door" ? "activate_machine_address" : "none"
  return no("route_not_set_up", nextStep, route)
}

interface Resolved {
  appId: string
  fingerprint: string
  suffix: { page: readonly string[]; query: string }
}

const appUrl = (base: string, { appId, suffix }: Resolved): string =>
  `${base}/apps/${appId}/ui${suffix.page.map(s => `/${s}`).join("")}${suffix.query}`

function localLink(facts: LinkFacts, at: Resolved): LinkResult {
  const refusal = stateRefusal("local", facts.local?.state)
  if (refusal) return refusal
  const port = facts.local?.port
  if (port === undefined || !Number.isInteger(port) || port < 1 || port > 65_535) {
    return no("route_address_refused", "none", "local")
  }
  return {
    ok: true,
    route: "local",
    url: appUrl(`http://127.0.0.1:${port}`, at),
    protection: "operator-proof",
    traffic: "on-this-machine",
  }
}

/** The origin of the pair page for this installation, or `undefined`. */
function pairedOrigin(pairPage: string | undefined, fingerprint: string): string | undefined {
  if (typeof pairPage !== "string") return undefined
  try {
    const page = publicHttpsUrl(resolvePairPageUrl(pairPage, fingerprint), true)
    if (!page) return undefined
    // A page on another installation's own origin.
    const label = page.hostname.split(".")[0]!
    return FINGERPRINT_RE.test(label) && label !== fingerprint ? undefined : page.origin
  } catch {
    return undefined
  }
}

function pairedLink(facts: LinkFacts, at: Resolved): LinkResult {
  if (facts.paired?.state === "not-set-up" && facts.paired.pairPage === undefined) {
    return no("paired_address_not_configured", "activate_machine_address", "paired")
  }
  const refusal = stateRefusal("paired", facts.paired?.state)
  if (refusal) return refusal
  const origin = pairedOrigin(facts.paired?.pairPage, at.fingerprint)
  if (!origin) return no("route_address_refused", "none", "paired")
  const url = permanentDeviceAppUrl({
    publicBase: origin,
    routeId: at.fingerprint,
    appId: at.appId,
    path: at.suffix.page.join("/"),
  })
  return {
    ok: true,
    route: "paired",
    url: `${url}${at.suffix.query}`,
    protection: "paired-device",
    traffic: "end-to-end",
  }
}

/** Where an app serves a detail below `/ui`, one segment per id. */
const DETAIL_PAGES: Record<DetailKind, string> = { session: "s", approval: "approval" }

/**
 * The page of a target below the door, which takes path segments only and would
 * drop a query. `undefined`: the served app does not open this detail by path.
 */
function doorPage(target: LinkTarget, facts: LinkFacts, at: Resolved): readonly string[] | undefined {
  if (target.kind === "app") return at.suffix.page
  if (facts.door?.opensByPath?.includes(target.kind) !== true) return undefined
  // `targetSuffix` already refused an id holding a separator, a percent sign or only dots.
  const id = target.kind === "session" ? target.sessionId : target.approvalId
  return parseOpenSubpath(`${DETAIL_PAGES[target.kind]}/${id}`)
}

function doorLink(target: LinkTarget, facts: LinkFacts, at: Resolved): LinkResult {
  const page = doorPage(target, facts, at)
  if (!page) return no("target_not_carried_by_route", "open_from_paired_browser", "telegram-owner-door")
  const refusal = stateRefusal("telegram-owner-door", facts.door?.state)
  if (refusal) return refusal
  const origin = publicHttpsUrl(facts.door?.origin)
  if (!origin || origin.pathname !== "/" || facts.door?.installation !== at.fingerprint) {
    return no("route_address_refused", "activate_machine_address", "telegram-owner-door")
  }
  return {
    ok: true,
    route: "telegram-owner-door",
    url: `${origin.origin}/apps/${at.appId}/open/telegram${page.map(s => `/${s}`).join("")}`,
    protection: "owner-proof",
    traffic: "tunnel-operator",
  }
}

const SHARE_PROTECTIONS: readonly string[] = ["expiring-link", "telegram-account", "code", "named-guest"]

function shareLink(person: string, target: LinkTarget, facts: LinkFacts, share: ShareFact, at: Resolved, now: Date): LinkResult {
  if (
    share.for !== person ||
    share.appId !== at.appId ||
    targetKey(share.target) !== JSON.stringify([target.kind, at.suffix.page, at.suffix.query]) ||
    share.channel !== facts.channel?.kind ||
    !SHARE_PROTECTIONS.includes(share.protection)
  ) return no("share_not_matching", "ask_owner_for_share", "existing-share")
  // An unreadable date is not a date in the future.
  if (!(Date.parse(share.expiresAt) > now.getTime())) return no("share_expired", "ask_owner_for_share", "existing-share")
  const refusal = stateRefusal("existing-share", share.state)
  if (refusal) return refusal
  const url = publicHttpsUrl(share.url)
  // A share served under a paired daemon's path names that daemon: it must be this one.
  const daemon = url && /^\/d\/([^/]*)/.exec(url.pathname)?.[1]
  if (!url || url.origin !== facts.shareProviderOrigin || share.installation !== at.fingerprint || (daemon !== undefined && daemon !== at.fingerprint)) return no("route_address_refused", "none", "existing-share")
  return {
    ok: true,
    route: "existing-share",
    url: url.href,
    protection: share.protection,
    traffic: "tunnel-operator",
    expiresAt: share.expiresAt,
  }
}

function judge(request: LinkRequest, facts: LinkFacts, now: Date): LinkResult {
  const person = request.for
  const target = copyTarget(request.target)
  // Preconditions, in this order: identity, channel, installation, requester, authorization, target.
  if (Number.isNaN(now.getTime()) || typeof person !== "string" || person === "") return no("invalid_request", "none")
  const { recipient, channel, app, requester } = facts
  if (!recipient?.identity?.provider || !recipient.identity.subject || recipient.ref !== person) {
    return no("identity_unproved", "none")
  }
  const badChannel = channelRefusal(channel, recipient.identity.provider)
  if (badChannel || !channel) return badChannel ?? no("channel_unknown", "none")
  const fingerprint = facts.installation?.fingerprint
  if (typeof fingerprint !== "string" || !FINGERPRINT_RE.test(fingerprint)) return no("installation_unknown", "none")
  const asker =
    requester?.kind === "person" ? requester.identity : requester?.kind === "agent" ? requester.answering : undefined
  if (!asker?.provider || !asker.subject || !sameIdentity(asker, recipient.identity)) {
    return requester?.kind === "agent" ? no("not_available", "none") : no("requester_not_allowed", "none")
  }

  // Authorization comes before anything that depends on whether the target
  // exists, and an agent gets one answer for both.
  const hidden = (refusal: LinkRefusal): LinkRefusal =>
    requester?.kind === "agent" ? no("not_available", "none") : refusal
  const appId = typeof app?.id === "string" ? assertAppId(app.id) : undefined
  const local = channel.kind === "local-console"
  if (local) {
    if (requester?.kind === "agent") return hidden(no("operator_not_proved", "open_on_machine"))
    if (facts.local?.installation !== fingerprint) return no("installation_unknown", "open_on_machine", "local")
    if (!isLocalOperatorProof(facts.operatorProof, recipient.identity)) return hidden(no("operator_not_proved", "open_on_machine"))
  } else if (
    appId === undefined ||
    !isAllowedDecision(facts.decision, {
      identity: recipient.identity,
      now,
      permission: "app.screen.open",
      resource: encodeResource({ kind: "app", app: appId }),
    })
  ) {
    return hidden(no("access_denied", "ask_owner_for_access"))
  }
  const suffix = targetSuffix(target)
  if (!app || appId === undefined || !suffix || !isFound(facts.found, target, appId, fingerprint)) {
    return hidden(no("target_unknown", "none"))
  }
  if (target.kind === "app" && !isSameApp(target.appId, appId)) return no("target_mismatch", "none")
  if (!local && app.remote !== "open") return no("app_closed_remotely", "open_on_machine")

  const at: Resolved = { appId, fingerprint, suffix }
  // The table, in order. A selected row is final, whatever its route answers.
  if (local) return localLink(facts, at)
  const encrypted = app.requiresEncrypted !== false
  if (channel.kind === "paired") return pairedLink(facts, at)
  if (channel.kind === "telegram") {
    if (encrypted || channel.action === "open-in-browser") {
      return channel.owner === true ? pairedLink(facts, at) : hidden(no("not_owner", "open_from_paired_browser"))
    }
    // A fact that decides the row and is missing closes: it does not fall through to a share.
    if (channel.owner !== true && channel.owner !== false) return no("not_owner", "open_from_paired_browser")
    if (channel.owner) {
      const browser = pairedLink(facts, at)
      if (app.telegramDoor === "allowed") return { ...doorLink(target, facts, at), browser }
      return { ...no("app_not_allowed_on_telegram", "open_from_paired_browser"), browser }
    }
  }
  if (facts.share) {
    // A share goes through the tunnel.
    if (encrypted) return no("app_requires_encrypted_route", "open_from_paired_browser", "existing-share")
    return shareLink(person, target, facts, facts.share, at, now)
  }
  return no(channel.kind === "telegram" ? "not_owner" : "no_share", "ask_owner_for_share")
}

/** Never throws: anything unreadable is a refusal. */
export function resolveLink(request: LinkRequest, facts: LinkFacts, now: Date): LinkResult {
  try {
    return judge(request, facts, now)
  } catch {
    return no("invalid_request", "none")
  }
}
