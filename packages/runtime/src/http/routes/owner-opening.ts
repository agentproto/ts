/**
 * The HTTP side of the AIP-53 owner opening (`apps/owner-opening/service.ts`): the host's entry page and the POSTs behind it (exchange, key, session link), plus the
 * one place a session key is read, `POST /apps/:appId/tool-call`.
 *
 *   GET  /apps/<appId>/open/telegram[/<page>]   the entry page. Public: it carries no secret and does not expire.
 *   GET  /apps/<appId>/open/telegram/window.js  the shared chat-window brick (fullscreen, safe areas, back button). Public, the same bytes for
 *                                               every app, and no credential is read for it.
 *   POST /apps/<appId>/open/telegram/exchange   { initData, button? } -> { code }
 *   POST /apps/<appId>/open/telegram/key        { code }     -> { key }
 *   POST /apps/<appId>/open/telegram/handover   {}           -> { code }   (header: the session key; same app, never past its end)
 *   POST /apps/@agentproto/session-chat/open/telegram/session-link   { sessionId } -> { token, exp }   (header: the session key; see `sessionLinkRoute`)
 *   POST /apps/<appId>/open/telegram/capabilities   {}   -> { capabilities }   (header: the session key; what it may do, for display)
 *   POST /owner-opening/button-value   { appId, accountId, botId, ttlSeconds } -> { value }   (operator proof only; see `mintRoute`)
 *
 * These are the only routes this feature adds to the tunnel gate's public exemptions (`ownerOpeningTunnelAllowed`). A request that
 * carries a session key never takes any other way in: the key lives in its own header and the daemon reads it nowhere else.
 */

import { randomBytes } from "node:crypto"
import type { IncomingMessage, ServerResponse } from "node:http"

import { matchOwnerOpenRoute, OWNER_TOOL_CALL_RE as TOOL_CALL_RE } from "../owner-open-paths.js"
import { OWNER_KEY_HEADER } from "../../apps/owner-opening/header.js"
import { BUTTON_PARAM } from "../../apps/owner-opening/button-value.js"
import { currentCallerProof } from "../../operator-proof/context.js"
import { parseOpenSubpath } from "../../apps/ui-page-path.js"
import {
  createOwnerOpening,
  type OwnerOpening,
  type OwnerAuditEntry,
  type OwnerOpeningDeps,
} from "../../apps/owner-opening/service.js"
import { resolveInstalledAppId } from "@agentproto/apps"
import { resolvePublicBase } from "../../public-origins.js"
import type { IsolationInput } from "../edge.js"
import { readBoundedJson } from "../http-request-body.js"
import { isSameOriginRequest, registerOwnerKeyRefCheck } from "../../apps/link-gate.js"
import type { AppRegistry } from "../../apps/registry.js"
import type { AppToolCallDeps } from "../../apps/tools.js"
import { ownerKeyCapabilities, ownerRefusalFields, runOwnerCall } from "./owner-call.js"
import { linkCapabilities, type CapabilityList } from "../../apps/owner-opening/capabilities.js"
import { verifyAppLinkSessionToken } from "../../apps/link-token.js"
import { namesNoSession } from "../../apps/page-only/index.js"
import { ownerCallMessage } from "../../apps/owner-opening/bridge-script.js"
import { WINDOW_SCRIPT_ANSWER } from "./owner-window-script.js"
import type { OwnerRefusalWhere } from "../../apps/owner-opening/closed-set.js"
import { ownerInnerName } from "../../apps/owner-opening/page-decision.js"

/** Largest body read on the two POSTs, and on a call made with a key. */
export const MAX_OPEN_BODY_BYTES = 16 * 1024
const MAX_CALL_BODY_BYTES = 256 * 1024
/** Where the operator asks for a button value. Not under `/apps` and not in the list of public routes: the tunnel gate never lets it through. */
export const BUTTON_VALUE_PATH = "/owner-opening/button-value"
/** The web clients of Telegram: the only pages that may frame the entry page. Never the daemon's own origin. */
const TELEGRAM_FRAME_ANCESTORS = "https://web.telegram.org https://webk.telegram.org https://webz.telegram.org"

/** What the server hands over: the registry and the isolation it already holds, and, for a test, how the service is built. */
export interface OwnerOpeningHost {
  appRegistry?: AppRegistry
  appIsolation?: IsolationInput
  /** What a page call runs with: the call a key opens goes through the same dispatch, with every way of naming a caller removed. */
  appToolCallDeps?: AppToolCallDeps
  ownerOpening?: Omit<OwnerOpeningDeps, "registry" | "isolation">
  /** The session records: only used to tell an agent session from the other kinds when a session link is asked for. */
  sessions?: { get(id: string): { kind?: string } | undefined }
  appLinkKeyPath?: string
}

const services = new WeakMap<object, OwnerOpening>()
const disposers = new WeakMap<object, () => void>()
/** Stop: the server's key-ref check leaves the link gate with it (its keys die with it). */
export function disposeOwnerOpening(host: OwnerOpeningHost): void {
  disposers.get(host)?.()
  disposers.delete(host)
  services.delete(host)
}
/** The service of this server (built once, on first use). None without an app registry. */
export function ownerOpeningFor(host: OwnerOpeningHost): OwnerOpening | undefined {
  if (!host.appRegistry) return undefined
  let svc = services.get(host)
  if (!svc) {
    const created = createOwnerOpening({
      ...(host.sessions ? { sessions: host.sessions } : {}),
      ...(host.appLinkKeyPath ? { linkKeyPath: host.appLinkKeyPath } : {}),
      ...host.ownerOpening,
      registry: host.appRegistry,
      isolation: () => host.appIsolation,
    })
    svc = created
    services.set(host, svc)
    // The link gate asks this service, on every use, whether the key a session link is bound to still lives.
    disposers.set(host, registerOwnerKeyRefCheck(host.appLinkKeyPath, { live: ref => created.linkRefLive(ref), settle: ref => created.linkRefSettle(ref), serves: (tokenAppId, appId) => created.linkRefServes(tokenAppId, appId) }))
  }
  return svc
}

const ADDRESS_RE = /^[0-9a-fA-F:.]{1,45}$/
const isLoopbackPeer = (addr: string | undefined): boolean => addr === "127.0.0.1" || addr === "::1" || addr === "::ffff:127.0.0.1"
/**
 * The address of the client, for the limiter and the audit. Behind a tunnel the peer is loopback and the tunnel writes the headers: the
 * connecting address it names, else the LAST value of `x-forwarded-for` (the one the tunnel appended; the first is the caller's own words).
 * A peer that is not loopback is taken as it is, whatever it sends. Always plain address characters.
 */
const clientOf = (req: IncomingMessage): string => {
  const peer = req.socket.remoteAddress
  if (isLoopbackPeer(peer)) {
    const cf = req.headers["cf-connecting-ip"]
    const one = (Array.isArray(cf) ? cf[0] : cf)?.trim()
    if (one && ADDRESS_RE.test(one)) return one
    const fwd = req.headers["x-forwarded-for"]
    const last = (Array.isArray(fwd) ? fwd[fwd.length - 1] : fwd)?.split(",").pop()?.trim()
    if (last && ADDRESS_RE.test(last)) return last
  }
  return peer && ADDRESS_RE.test(peer) ? peer : "(unknown)"
}
const ipOf = clientOf

const decode = (raw: string): string | undefined => {
  try {
    return decodeURIComponent(raw)
  } catch {
    return undefined
  }
}

function json(res: ServerResponse, status: number, body: unknown, extra: Record<string, string> = {}): true {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", "referrer-policy": "no-referrer", ...extra })
  res.end(JSON.stringify(body))
  return true
}

/** `link-auth`'s side of "one proof, one use", on the same record as the door. Nothing without an app registry: there is no door. */
export function linkProofUseFor(host: OwnerOpeningHost): OwnerOpening["useLinkProof"] | undefined {
  const svc = ownerOpeningFor(host)
  return svc && ((initData, botId, signedPayload) => svc.useLinkProof(initData, botId, signedPayload))
}

/** A tool call carrying a session key that is live for the app the path names. Synchronous. */
export function ownerKeyLiveFor(host: OwnerOpeningHost, req: IncomingMessage, path: string): boolean {
  const key = req.headers[OWNER_KEY_HEADER]
  const m = typeof key === "string" ? TOOL_CALL_RE.exec(path) : null
  const appId = m?.[1] === undefined ? undefined : decode(m[1])
  return typeof key === "string" && appId !== undefined && ownerOpeningFor(host)?.keyLive(key, appId) === true
}

/** Whether the request is one of the routes of the owner opening (page, exchange, key, session link), or a tool call made with a live key for its own app. Synchronous: the tunnel gate cannot wait. */
export function ownerOpeningTunnelAllowed(host: OwnerOpeningHost, req: IncomingMessage, path: string, method: string): boolean {
  if (matchOwnerOpenRoute(method, path) !== undefined) return true
  // The gate only lets a live key for THIS app reach the route; the route then re-checks everything and answers with its own codes.
  return method === "POST" && ownerKeyLiveFor(host, req, path)
}

/** Serves the routes of the owner opening. True when the request was answered here. */
export async function handleOwnerOpening(host: OwnerOpeningHost, req: IncomingMessage, res: ServerResponse, path: string): Promise<boolean> {
  const svc = ownerOpeningFor(host)
  if (svc && path === BUTTON_VALUE_PATH) return mintRoute(svc, req, res)
  const route = svc ? matchOwnerOpenRoute(req.method ?? "GET", path) : undefined
  if (!svc || !route) return false
  if (route.kind === "page") return pageRoute(svc, req, res, route.appId, route.rest, req.method === "HEAD", host.appRegistry)
  if (route.kind === "window") return windowScriptRoute(svc, req, res, route.appId, req.method === "HEAD")
  if (route.kind === "session-link") return sessionLinkRoute(host, svc, req, res, route.appId)
  if (route.kind === "capabilities") return capabilitiesRoute(host, svc, req, res, route.appId)
  if (route.kind === "handover") return handoverRoute(svc, req, res, route.appId)
  return route.kind === "exchange" ? exchangeRoute(svc, req, res, route.appId) : keyRoute(host, svc, req, res, route.appId)
}

/**
 * The landing sub-path when the address names none: `ui.remote.page` of the installed app, read with the same strict parser as the address
 * (a value that does not parse, or an app that is not installed, lands on `/ui`; the page never says whether the app exists).
 */
export function landingSegments(registry: AppRegistry | undefined, appId: string): readonly string[] {
  const decoded = decode(appId)
  const id = decoded === undefined || registry === undefined ? undefined : resolveInstalledAppId(registry, decoded)
  const page = id === undefined ? undefined : registry?.getApp(id)?.ui?.remote?.page
  return typeof page === "string" ? (parseOpenSubpath(page) ?? []) : []
}

function pageRoute(svc: OwnerOpening, req: IncomingMessage, res: ServerResponse, appId: string, rest: string | undefined, head: boolean, registry?: AppRegistry): true {
  if (!svc.pageLimiter.take(clientOf(req), svc.now())) {
    svc.audit({ ok: false, route: "page", appId, reason: "rate_limited", ip: ipOf(req) })
    return json(res, 429, { ok: false, error: "rate_limited" }, { "retry-after": "60" })
  }
  // The sub-path follows the segment rules of `ui.remote.page` (a percent-escape is never decoded, so it fails them); the page does not say whether the app exists.
  const segments = parseOpenSubpath(rest)
  if (segments === undefined) {
    svc.audit({ ok: false, route: "page", appId, reason: "bad_page_path", ip: ipOf(req) })
    return json(res, 400, { ok: false, error: "bad_page_path" })
  }
  const named = rest !== undefined && rest !== ""
  const landing = named ? segments : landingSegments(registry, appId)
  const prefix = resolvePublicBase(req.headers).pathPrefix
  const root = `${prefix}/apps/${appId}`
  const config = {
    exchange: `${root}/open/telegram/exchange`,
    key: `${root}/open/telegram/key`,
    app: `${root}/ui${landing.length > 0 ? `/${landing.join("/")}` : ""}`,
  }
  const nonce = randomBytes(16).toString("base64")
  res.writeHead(200, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
    "content-security-policy":
      `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; base-uri 'none'; form-action 'none'; ` +
      `frame-ancestors ${TELEGRAM_FRAME_ANCESTORS}`,
  })
  res.end(head ? undefined : entryPage(nonce, config))
  return true
}

/**
 * `GET /apps/<appId>/open/telegram/window.js`: the shared chat-window brick (`apps/owner-opening/window-brick.ts`) as one file. Public, like
 * the entry page: it reads no credential of any kind (a request that carries one is answered the same), it names no app, account, key, token
 * or address of the host, and including it grants nothing — it asks the client for fullscreen and the safe areas, which the page could ask
 * for itself, and holds a back button whose presses the page's own handler only receives when there is no step back left.
 */
function windowScriptRoute(svc: OwnerOpening, req: IncomingMessage, res: ServerResponse, appId: string, head: boolean): true {
  if (!svc.pageLimiter.take(clientOf(req), svc.now())) {
    svc.audit({ ok: false, route: "window", appId, reason: "rate_limited", ip: ipOf(req) })
    return json(res, 429, { ok: false, error: "rate_limited" }, { "retry-after": "60" })
  }
  res.writeHead(WINDOW_SCRIPT_ANSWER.status, WINDOW_SCRIPT_ANSWER.headers)
  res.end(head ? undefined : WINDOW_SCRIPT_ANSWER.body)
  return true
}

/** JSON inside a script element: nothing in it can close the element or start a comment. */
const safeJson = (value: unknown): string => JSON.stringify(value).replace(/</g, "\\u003c").replace(/>/g, "\\u003e").replace(/&/g, "\\u0026").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029")

/**
 * The entry page. It reads the proof from the address fragment and erases it at once, keeps it nowhere (no storage, no cookie), does not load
 * Telegram's script, and hands the app page a single-use code in the fragment. Plain words for each way it can end.
 * The button value of the query goes to the exchange and nowhere else: it leaves the address with the fragment, before any request.
 */
function entryPage(nonce: string, config: { exchange: string; key: string; app: string }): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><meta name="referrer" content="no-referrer"><title>Opening</title>
<style nonce="${nonce}">body{font:16px/1.5 system-ui,sans-serif;max-width:32rem;margin:15vh auto;padding:0 1.5rem;color:#222}@media(prefers-color-scheme:dark){body{background:#111;color:#ddd}}</style></head>
<body><p id="msg">Opening…</p><noscript><p>This page needs JavaScript.</p></noscript>
<script type="application/json" id="cfg">${safeJson(config)}</script>
<script nonce="${nonce}">
(function () {
  var cfg = JSON.parse(document.getElementById("cfg").textContent);
  var msg = document.getElementById("msg");
  var say = function (t) { msg.textContent = t; };
  var fr = /^fr/i.test(navigator.language || "");
  document.documentElement.lang = fr ? "fr" : "en";
  var TEXT = fr ? {
    opening: "Ouverture…",
    no_proof: "Ouvrez cette page depuis la discussion dans Telegram.",
    proof_invalid: "Cette ouverture n'a pas pu être vérifiée. Rouvrez l'app depuis la discussion.",
    proof_bound: "Cette ouverture a déjà servi. Rouvrez depuis la discussion.",
    no_access: "Ce compte Telegram n'a pas accès à cette app.",
    app_unknown: "Cette app n'est pas installée sur l'hôte.",
    app_refused: "Cette app ne peut pas être ouverte depuis une discussion.",
    button_invalid: "Rouvrez ceci depuis la discussion.",
    rate_limited: "Trop de tentatives. Attendez une minute, puis rouvrez l'app depuis la discussion.",
    down: "L'hôte ne répond pas. Réessayez dans un instant."
  } : {
    opening: "Opening…",
    no_proof: "Open this page from the chat in Telegram.",
    proof_invalid: "This opening could not be verified. Open the app again from the chat.",
    proof_bound: "This opening was already used. Open this again from the chat.",
    no_access: "This Telegram account has no access to this app.",
    app_unknown: "This app is not installed on the host.",
    app_refused: "This app cannot be opened from a chat.",
    button_invalid: "Open this again from the chat.",
    rate_limited: "Too many attempts. Wait a minute, then open the app again from the chat.",
    down: "The host did not answer. Try again in a moment."
  };
  say(TEXT.opening);
  var raw = location.hash.charAt(0) === "#" ? location.hash.slice(1) : location.hash;
  var query = new URLSearchParams(location.search), marks = query.getAll("${BUTTON_PARAM}");
  query.delete("${BUTTON_PARAM}");
  var kept = query.toString();
  try { history.replaceState(null, "", location.pathname + (kept ? "?" + kept : "")); } catch (e) {}
  var data = null, launch = "";
  try {
    var q = new URLSearchParams(raw);
    data = q.get("tgWebAppData");
    // Only the non-secret launch parameters travel on, each checked: the proof, the user and the hash never do.
    var plat = q.get("tgWebAppPlatform"), ver = q.get("tgWebAppVersion"), th = {};
    try { th = JSON.parse(q.get("tgWebAppThemeParams") || "{}") || {}; } catch (e) {}
    var col = function (c) { return typeof c === "string" && /^#[0-9a-fA-F]{6}$/.test(c) ? c.toLowerCase() : ""; };
    var put = function (k, v) { if (v) launch += "&" + k + "=" + encodeURIComponent(v); };
    put("tgPlatform", /^[a-z][a-z0-9_]{1,15}$/.test(plat || "") ? plat : "");
    put("tgVersion", /^\\d{1,3}(\\.\\d{1,3}){0,2}$/.test(ver || "") ? ver : "");
    put("tgBg", col(th.bg_color));
    put("tgHeader", col(th.header_bg_color));
  } catch (e) {}
  raw = "";
  if (!data) { say(TEXT.no_proof); return; }
  var sent = { initData: data };
  // A value given twice is no value: it is sent blank, which the host refuses.
  if (marks.length) sent.${BUTTON_PARAM} = marks.length === 1 ? marks[0] : "";
  var body = JSON.stringify(sent);
  data = null;
  fetch(cfg.exchange, { method: "POST", headers: { "content-type": "application/json" }, body: body, cache: "no-store", credentials: "same-origin", referrerPolicy: "no-referrer" })
    .then(function (r) { return r.json().then(function (j) { return { s: r.status, j: j || {} }; }, function () { return { s: r.status, j: {} }; }); })
    .then(function (o) {
      if (o.s === 200 && typeof o.j.code === "string") { location.replace(cfg.app + "#ownerCode=" + encodeURIComponent(o.j.code) + launch); return; }
      say(o.s === 429 ? TEXT.rate_limited : (typeof o.j.message === "string" && o.j.message) || (typeof o.j.error === "string" && TEXT[o.j.error]) || TEXT.down);
    }, function () { say(TEXT.down); });
})();
</script></body></html>
`
}

type PostGate = { ok: true; body: Record<string, unknown> } | { ok: false }

/** What both POSTs check first: same origin, JSON, the rate limit, a body of at most 16 KB. Answers the refusal itself. */
async function postGate(svc: OwnerOpening, req: IncomingMessage, res: ServerResponse, route: string, appId: string, limiter = svc.postLimiter): Promise<PostGate> {
  const refuse = (status: number, error: string, extra: Record<string, string> = {}): PostGate => {
    svc.audit({ ok: false, route, appId, reason: error, ip: ipOf(req) })
    json(res, status, { ok: false, error }, extra)
    return { ok: false }
  }
  if (!isSameOriginRequest(req)) return refuse(403, "forbidden_origin")
  if (!/^application\/json\b/i.test(String(req.headers["content-type"] ?? ""))) return refuse(415, "unsupported_media_type")
  if (!limiter.take(clientOf(req), svc.now())) return refuse(429, "rate_limited", { "retry-after": "60" })
  let body: unknown
  try {
    body = await readBoundedJson(req, MAX_OPEN_BODY_BYTES)
  } catch {
    return refuse(413, "payload_too_large")
  }
  if (body === null || typeof body !== "object" || Array.isArray(body)) return refuse(400, "bad_request")
  return { ok: true, body: body as Record<string, unknown> }
}

/** A refusal is charged to the overall budget; once it is spent the answer is a plain 429. A request that succeeded is never charged and never turned away. */
function refused(svc: OwnerOpening, req: IncomingMessage, res: ServerResponse, status: number, body: unknown, appId: string): true {
  if (svc.chargeRefusal()) return json(res, status, body)
  svc.audit({ ok: false, route: "post", appId, reason: "rate_limited", ip: ipOf(req) })
  return json(res, 429, { ok: false, error: "rate_limited" }, { "retry-after": "60" })
}

const EXCHANGE_STATUS = { proof_invalid: 401, no_access: 403, app_unknown: 404, app_refused: 403, button_invalid: 403, proof_bound: 403, busy: 503, access_unavailable: 503 } as const

/** The host's fixed sentence for a proved owner, when a refusal carries one (`access.doors.telegram`: records or switch unusable). */
const sentence = (out: { message?: string }): { message?: string } => (out.message ? { message: out.message } : {})

async function exchangeRoute(svc: OwnerOpening, req: IncomingMessage, res: ServerResponse, appId: string): Promise<true> {
  const gate = await postGate(svc, req, res, "exchange", appId)
  if (!gate.ok) return true
  if (typeof gate.body.initData !== "string") {
    svc.audit({ ok: false, route: "exchange", appId, reason: "bad_request", ip: ipOf(req) })
    return json(res, 400, { ok: false, error: "bad_request" })
  }
  const out = await svc.exchange(gate.body.initData, appId, ipOf(req), gate.body[BUTTON_PARAM])
  if (!out.ok) return refused(svc, req, res, EXCHANGE_STATUS[out.error], { ok: false, error: out.error, ...sentence(out) }, appId)
  return json(res, 200, { ok: true, code: out.code, exp: Math.floor(out.expiresAtMs / 1000), appId: out.appId })
}

/**
 * `POST /apps/<appId>/open/telegram/handover`: a live key of THIS app, in its own header, traded for a single-use 30 s code for another
 * page of the same app (redeemed by `/key`). Same origin, JSON and rate limit as the other POSTs; the body carries nothing. A link token,
 * a device token or an agent session claim is never read here: only the owner key header, and only for the app of the path.
 */
async function handoverRoute(svc: OwnerOpening, req: IncomingMessage, res: ServerResponse, appId: string): Promise<true> {
  const gate = await postGate(svc, req, res, "handover", appId)
  if (!gate.ok) return true
  const key = req.headers[OWNER_KEY_HEADER]
  if (typeof key !== "string") {
    svc.audit({ ok: false, route: "handover", appId, reason: "owner_key_expired", ip: ipOf(req) })
    return refused(svc, req, res, 401, { ok: false, error: "owner_key_expired" }, appId)
  }
  const out = await svc.handover(key, appId, ipOf(req))
  if (!out.ok) return refused(svc, req, res, out.status, { ok: false, error: out.error, ...sentence(out) }, appId)
  return json(res, 200, { ok: true, code: out.code, exp: Math.floor(out.expiresAtMs / 1000), appId: out.appId })
}

/** The list of what a key may do, or undefined when it cannot be built: an answer that carries a credential never fails for it. */
async function keyCapabilities(host: OwnerOpeningHost, svc: OwnerOpening, key: string, appId: string): Promise<CapabilityList | undefined> {
  if (!host.appRegistry) return undefined
  try {
    const out = await ownerKeyCapabilities({ appRegistry: host.appRegistry, deps: host.appToolCallDeps, svc, appId, key, channel: svc.channel })
    return out.ok ? out.capabilities : undefined
  } catch {
    return undefined
  }
}

/**
 * `POST /apps/<appId>/open/telegram/capabilities`: a live key of this app, in its own header, for the list of what it may do now. Same origin, JSON
 * and rate limit as the other POSTs; nothing of the body is read. A key that a call would be refused with gets the same refusal, never a list.
 */
async function capabilitiesRoute(host: OwnerOpeningHost, svc: OwnerOpening, req: IncomingMessage, res: ServerResponse, appId: string): Promise<true> {
  const gate = await postGate(svc, req, res, "capabilities", appId, svc.capabilitiesClientLimiter)
  if (!gate.ok) return true
  const key = req.headers[OWNER_KEY_HEADER]
  if (typeof key !== "string" || !host.appRegistry) {
    svc.audit({ ok: false, route: "capabilities", appId, reason: "owner_key_expired", ip: ipOf(req) })
    return refused(svc, req, res, 401, { ok: false, error: "owner_key_expired" }, appId)
  }
  const out = await ownerKeyCapabilities({ appRegistry: host.appRegistry, deps: host.appToolCallDeps, svc, appId, key, channel: svc.channel }).catch(() => undefined)
  if (out === undefined) return json(res, 503, { ok: false, error: "capabilities_unavailable" })
  if (!out.ok) {
    svc.audit({ ok: false, route: "capabilities", appId, reason: out.error, ip: ipOf(req), ...out.access })
    return refused(svc, req, res, out.status, { ok: false, error: out.error, ...sentence(out) }, appId)
  }
  return json(res, 200, { ok: true, capabilities: out.capabilities })
}

/** What the session-link answer says of its two credentials: the key's list, and the list of the token just made. */
async function sessionLinkCapabilities(host: OwnerOpeningHost, svc: OwnerOpening, key: string, appId: string, token: string): Promise<{ capabilities?: CapabilityList; tokenCapabilities?: CapabilityList }> {
  const capabilities = await keyCapabilities(host, svc, key, appId)
  const verified = verifyAppLinkSessionToken(token, host.appLinkKeyPath)
  if (capabilities === undefined || !verified.ok) return {}
  const tokenCapabilities = await linkCapabilities({ app: host.appRegistry?.getApp(capabilities.appId), appId: capabilities.appId, tokenAppId: verified.payload.appId, channel: svc.channel, claims: verified.payload.claims })
  return { capabilities, tokenCapabilities }
}

async function keyRoute(host: OwnerOpeningHost, svc: OwnerOpening, req: IncomingMessage, res: ServerResponse, appId: string): Promise<true> {
  const gate = await postGate(svc, req, res, "key", appId)
  if (!gate.ok) return true
  if (typeof gate.body.code !== "string") {
    svc.audit({ ok: false, route: "key", appId, reason: "bad_request", ip: ipOf(req) })
    return json(res, 400, { ok: false, error: "bad_request" })
  }
  const out = await svc.redeem(gate.body.code, appId, ipOf(req))
  if (!out.ok) return refused(svc, req, res, out.error === "code_invalid" ? 401 : 403, { ok: false, error: out.error, ...sentence(out) }, appId)
  const capabilities = await keyCapabilities(host, svc, out.key, out.appId)
  return json(res, 200, { ok: true, key: out.key, exp: Math.floor(out.expiresAtMs / 1000), appId: out.appId, ...(capabilities ? { capabilities } : {}) })
}

/**
 * `POST /owner-opening/button-value`: the operator's own proof and nothing else (not a session, a paired device, an app, a link token or an
 * owner key, and no request that carries an `Origin`, which is a page's). The value is in the answer and nowhere else.
 */
async function mintRoute(svc: OwnerOpening, req: IncomingMessage, res: ServerResponse): Promise<true> {
  const refuse = (status: number, error: string): true => {
    svc.audit({ ok: false, route: "button_mint", reason: error, ip: ipOf(req) })
    return json(res, status, { ok: false, error })
  }
  if (req.method !== "POST") return refuse(405, "method_not_allowed")
  if (req.headers.origin !== undefined) return refuse(403, "forbidden_origin")
  // The proof is bound to the body, so it is judged once the body was read; until then a good one reads as `invalid`.
  const early = currentCallerProof()
  if (early?.kind !== "operator" && !(early?.kind === "invalid" && early.of === "operator-proof")) return refuse(403, "operator_proof_required")
  const body: unknown = await readBoundedJson(req, MAX_OPEN_BODY_BYTES).catch(() => undefined)
  if (currentCallerProof()?.kind !== "operator") return refuse(403, "operator_proof_required")
  if (body === null || typeof body !== "object" || Array.isArray(body)) return refuse(400, "bad_request")
  const out = await svc.mintButton(body as Record<string, unknown>, ipOf(req))
  if (!out.ok) return json(res, out.status, { ok: false, error: out.error, ...(out.message ? { message: out.message } : {}) })
  return json(res, 200, { ok: true, value: out.value, param: BUTTON_PARAM, exp: out.exp, appId: out.appId })
}

const SESSION_LINK_STATUS = new Set([401, 403, 404, 429, 503])

/**
 * `POST /apps/@agentproto/session-chat/open/telegram/session-link`: a live key of the session app, in its own header, for the link-session
 * token of one agent session (`issueSessionLink`). Same origin, JSON and rate limit as the other POSTs; the body carries `sessionId` and nothing
 * else is read from it (app, account and duration come from the host). Never the key of another app. The answer carries the token and its
 * expiry; the key is never echoed. A refusal, the 429 included, is charged to the same budget as the other refusals. Its per-client count is its own (not the exchange and key budget), and so is the per-account limit.
 */
async function sessionLinkRoute(host: OwnerOpeningHost, svc: OwnerOpening, req: IncomingMessage, res: ServerResponse, appId: string): Promise<true> {
  const gate = await postGate(svc, req, res, "session_link", appId, svc.sessionLinkClientLimiter)
  if (!gate.ok) return true
  const key = req.headers[OWNER_KEY_HEADER]
  if (typeof key !== "string") {
    svc.audit({ ok: false, route: "session_link", appId, reason: "owner_key_expired", ip: ipOf(req) })
    return refused(svc, req, res, 401, { ok: false, error: "owner_key_expired" }, appId)
  }
  const out = await svc.issueSessionLink(key, appId, gate.body.sessionId, ipOf(req))
  if (!out.ok) {
    const status = SESSION_LINK_STATUS.has(out.status) ? out.status : 403
    if (status === 429) {
      svc.chargeRefusal()
      return json(res, 429, { ok: false, error: out.error }, { "retry-after": "60" })
    }
    return refused(svc, req, res, status, { ok: false, error: out.error, ...sentence(out) }, appId)
  }
  const lists = await sessionLinkCapabilities(host, svc, key, appId, out.token)
  return json(res, 200, { ok: true, token: out.token, exp: out.exp, sessionId: out.sessionId, ...lists })
}

/**
 * `POST /apps/:appId/tool-call` when the request carries a session key. True when it was answered here: a request with a key never goes on
 * to the other credentials of that route. The key is checked again in full (switch, listed id, app installed and not closed, `access.remote`,
 * not isolated); then `runOwnerCall` decides (`apps/owner-opening/decide.ts`) and, for a tool that is open, runs it through the same path as a
 * page call. The registry owner's tool refusals also carry guidance for the page.
 */
export async function handleOwnerKeyToolCall(host: OwnerOpeningHost, req: IncomingMessage, res: ServerResponse, path: string): Promise<boolean> {
  const raw = req.headers[OWNER_KEY_HEADER]
  const match = req.method === "POST" && raw !== undefined ? TOOL_CALL_RE.exec(path) : null
  if (!match) return false
  const appId = decode(match[1]!)
  if (appId === undefined) return json(res, 400, { ok: false, error: "bad_request" })
  const svc = ownerOpeningFor(host)
  // A refusal is charged to the same budget as the refusals of the two POSTs: once it is spent the answer is a plain 429. A call that ran is never charged.
  const refuse = (status: number, error: string, appIdForLog: string, extra: Partial<OwnerAuditEntry> = {}, message?: string, where?: OwnerRefusalWhere): true => {
    svc?.audit({ ok: false, route: "call", appId: appIdForLog, reason: error, ip: ipOf(req), ...extra })
    if (svc !== undefined && !svc.chargeRefusal()) return json(res, 429, { ok: false, error: "rate_limited" }, { "retry-after": "60" })
    return json(res, status, { ok: false, error, ...(message ? { message } : {}), ...(where ? { where } : {}) })
  }
  if (!svc || typeof raw !== "string" || !host.appRegistry) return refuse(401, "owner_key_expired", appId)
  // The cheap form of the key check comes first: a request with no live key for this app never has its body read.
  const shape = svc.keyShape(raw, appId)
  if (shape === "expired") return refuse(401, "owner_key_expired", appId)
  if (shape === "wrong_app") return refuse(403, "owner_key_wrong_app", appId)
  let body: unknown
  try {
    body = await readBoundedJson(req, MAX_CALL_BODY_BYTES)
  } catch {
    return refuse(413, "payload_too_large", appId)
  }
  const call = body !== null && typeof body === "object" ? (body as { tool?: unknown; args?: unknown }) : {}
  const tool = typeof call.tool === "string" ? call.tool : ""
  const args = call.args !== null && typeof call.args === "object" && !Array.isArray(call.args) ? (call.args as Record<string, unknown>) : {}
  const checked = await svc.checkKey(raw, appId, true)
  if (!checked.ok) return refuse(checked.status, checked.error, appId, checked.access ? { ...checked.access, tool: ownerInnerName(tool, args) } : {}, checked.message)
  const french = /^fr\b/i.test(req.headers["accept-language"] ?? "")
  let crossApp: string | null = null
  try {
    crossApp = new URL(req.url ?? "", "http://daemon.invalid").searchParams.get("crossApp")
  } catch {
    crossApp = null
  }
  const outcome = await runOwnerCall({ appRegistry: host.appRegistry, deps: host.appToolCallDeps, svc, appId: checked.appId, telegramUserId: checked.telegramUserId, fromButton: checked.fromButton === true, toolAccess: checked.toolAccess, namesSession: !namesNoSession(req) || (checked.toolAccess === "owner" && /[?&]asSessionId=/i.test(req.url ?? "")), french, tool, args, crossApp, key: raw })
  if (outcome.kind === "busy") return json(res, 429, { ok: false, error: "too_many_calls", ...(checked.toolAccess === "owner" ? { message: ownerCallMessage("too_many_calls", undefined, french) } : {}) }, { "retry-after": "1" })
  if (outcome.kind === "closed") {
    const { error, where } = ownerRefusalFields(outcome, checked.toolAccess)
    return refuse(403, error, checked.appId, { telegramUserId: checked.telegramUserId, reason: `${error}:${outcome.reason}`, tool: outcome.tool, ...outcome.access }, where ? ownerCallMessage(error, where, french) : undefined, where)
  }
  return json(res, outcome.status, outcome.body)
}
