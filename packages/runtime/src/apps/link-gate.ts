/**
 * HTTP-level predicates over an AIP-53 link-SESSION token (app-link-token.ts),
 * used by http-server.ts to narrowly widen two gates for a Telegram-
 * authorized link WITHOUT touching their general-purpose logic:
 *
 *   - `tunnelBearerAllowed`'s top-level tunnel-auth gate, for exactly
 *     `POST /apps/:appId/tool-call` (that one appId) and the read routes of
 *     the token's own session (`GET /sessions/:id`, `/events`,
 *     `/events/stream`, `/capabilities`, `/screencast`, `/screencast.jpg`,
 *     `/screencast.mjpg`, `/live.mjpeg`, `/live/:streamId/replay.mp4`,
 *     `/browsers`, `/browsers/:browserId/thumbnail.jpg` and
 *     `/browsers/:browserId/recording.mp4`, `/prs`,
 *     that one sessionId, only when the token carries
 *     a `sessionId` claim; `/screencast.jpg` of that id is a Bureau screenshot
 *     of the session's own newest open tab, fetched as that session, no
 *     recording),
 *     plus the three screencast spellings, the two live relay routes and
 *     the browser list + its recorded pixels
 *     (and only those) of the browser
 *     session named by a `browserSessionId` claim (kept for chrome-live ids,
 *     a retired path), plus the approval routes (`GET /approvals/:id`,
 *     `POST /approvals/:id/decision/telegram`, and the files pair
 *     `GET /approvals/:id/attachments[/:name]`, `appLinkApprovalRequest`),
 *     whose handler (`approvals/http.ts`) then enforces the `approvalId`
 *     claim and the owner-only `approvals.humanTelegramIds` list;
 *   - the same tool-call route's `guardBrowserOrigin`/`authorize` pair,
 *     which run AFTER `tunnelBearerAllowed` on that one route.
 *
 * Deliberately narrow: a link-session token is single-app by construction and
 * single-session when it carries a `sessionId` claim (a link about an
 * approval or a dossier carries none and reads no session over HTTP). Over plain HTTP it only reads, with one
 * exception: a token whose `approvalId` claim names an approval may decide
 * that one approval (`approvals/http.ts` checks the claim and the owner-only
 * `approvals.humanTelegramIds` list). Anything else it can
 * change goes through the app's tool-call route, limited to the app's own
 * `ui.toolScope` (claim-pinned arguments, plus the daemon's per-tool
 * ownership checks, e.g. `permissions_respond`). So these predicates don't
 * need their own allowlist beyond "does this token's own claim match what
 * the URL names" — `dispatchAllowlistedAppTool`'s scoped mode is the
 * actual tool-level enforcement; this file only decides whether a given
 * HTTP request gets as far as calling it.
 *
 * `keyPath` is a test seam only (default `undefined` → the real daemon's
 * persisted signing key, `app-link-token.ts`'s `defaultAppLinkKeyPath()`) —
 * a production caller never passes one.
 */

import type { IncomingMessage, ServerResponse } from "node:http"
import { verifyAppLinkSessionToken, extractAppLinkBearer, isPageOnlyClaim, type VerifiedAppLinkToken } from "./link-token.js"
import { APPROVAL_PAGE_APP_ID, isSameApp, resolveInstalledAppId } from "@agentproto/apps"
import { readLinkPolicySync } from "../links/read-settings.js"
import { telegramPolicyRefusal } from "../links/settings.js"
import { resolvePublicBase } from "../public-origins.js"
import { verifiedByOwnerBot } from "./link-owner-answer.js"

export interface AppLinkSessionAuth {
  appId: string
  /** Absent for a link that is not about a session. */
  sessionId?: string
  telegramUserId?: string
  /** The token's claims minus the daemon's audit stamps: what a scoped
   *  tool call may pin as `$link.<name>`. */
  claims: Record<string, string>
}

/**
 * A session token issued through the owner opening carries `ownerKeyRef` (the sha256 of the owner key that issued it). It is honoured only
 * while a host that registered a check says that key still lives and its access is still allowed; with no host that knows the reference
 * (for instance after a restart, which forgets every key) it is refused. Synchronous: the gates cannot wait.
 */
export interface OwnerKeyRefCheck {
  /** Synchronous: the key still lives (its access re-read in the background at most every 5 s). */
  live(ref: string): boolean
  /** Re-reads the access now and waits for the answer; `live` then reflects it. */
  settle(ref: string): Promise<void>
  /** Does the route of `appId` serve exactly the installed app a bound token was minted for? */
  serves(tokenAppId: string, appId: string): boolean
}
/** One check per signing-key path (a server): a new server on the same path replaces the old one, and a token is only ever judged by the server whose key signed it. */
const ownerKeyRefChecks = new Map<string, OwnerKeyRefCheck>()
const checkKeyOf = (keyPath: string | undefined): string => keyPath ?? ""
type LinkRegistry = { getApp(id: string): { ui?: { linkRoute?: unknown } } | undefined }
// Servers sharing a key path in one process use the latest registration.
// An in-progress download of a recorded video finishes after a policy change.
const linkRegistries = new Map<string, { registry: LinkRegistry }[]>()
/** A valid policy refusal retires the token for the rest of its lifetime in this daemon process. */
const revokedLegacyTokens = new Set<string>()
const legacyRefusals = new WeakMap<IncomingMessage, boolean>()

export function registerLinkPolicyRegistry(keyPath: string | undefined, registry: LinkRegistry): () => void {
  const key = checkKeyOf(keyPath)
  const registrations = linkRegistries.get(key) ?? []
  const entry = { registry }
  registrations.push(entry)
  linkRegistries.set(key, registrations)
  return () => {
    const index = registrations.indexOf(entry)
    if (index === -1) return
    registrations.splice(index, 1)
    if (registrations.length === 0) linkRegistries.delete(key)
  }
}

function legacyTokenRouteApp(req: IncomingMessage, appId: string): string {
  const rawId = /^\/apps\/(.+)\/tool-call$/.exec(req.url?.split("?")[0] ?? "")?.[1]
  if (rawId === undefined) return appId
  try {
    const routeId = decodeURIComponent(rawId)
    if (isSameApp(routeId, appId)) return routeId
  } catch { /* The route handler will reject the malformed path. */ }
  return appId
}

function legacyLinkPolicyRefuses(req: IncomingMessage, keyPath: string | undefined, token: string, payload: VerifiedAppLinkToken, fresh = false): boolean {
  if (payload.claims.ownerKeyRef !== undefined) return false
  const signature = Buffer.from(token.slice(token.indexOf(".") + 1), "hex").toString("hex")
  if (revokedLegacyTokens.has(signature)) return true
  const memo = legacyRefusals.get(req)
  if (!fresh && memo !== undefined) return memo
  const policy = readLinkPolicySync()
  const registry = linkRegistries.get(checkKeyOf(keyPath))?.at(-1)?.registry
  const id = policy.state === "on" && registry ? resolveInstalledAppId(registry, legacyTokenRouteApp(req, payload.appId)) : undefined
  const app = id === undefined ? undefined : registry?.getApp(id)
  const refused = telegramPolicyRefusal(policy, id ?? payload.appId, app?.ui?.linkRoute, isSameApp) !== undefined
  if (refused && policy.state === "on" && app !== undefined) {
    revokedLegacyTokens.add(signature)
    setTimeout(() => revokedLegacyTokens.delete(signature), Math.max(0, payload.exp * 1000 - Date.now())).unref()
  }
  legacyRefusals.set(req, refused)
  return refused
}

/** Refuse an unusable link bearer before local or tunnel routing can classify it as another kind of caller. */
export function refusesLegacyLinkSession(req: IncomingMessage, keyPath?: string): boolean {
  const token = extractAppLinkBearer(req)
  if (!token?.includes(".")) return false
  let verified: ReturnType<typeof verifyAppLinkSessionToken>
  try {
    verified = verifyAppLinkSessionToken(token, keyPath)
  } catch {
    return false
  }
  return verified.ok && legacyLinkPolicyRefuses(req, keyPath, token, verified.payload)
}

export function guardLegacyLinkSession(req: IncomingMessage, res: ServerResponse, keyPath?: string): boolean {
  if (!refusesLegacyLinkSession(req, keyPath)) return false
  res.writeHead(403, { "content-type": "application/json", "cache-control": "no-store" })
  res.end(JSON.stringify({ ok: false, error: "app_link_policy_refused" }))
  return true
}

export function registerOwnerKeyRefCheck(keyPath: string | undefined, check: OwnerKeyRefCheck): () => void {
  const k = checkKeyOf(keyPath)
  ownerKeyRefChecks.set(k, check)
  return () => {
    if (ownerKeyRefChecks.get(k) === check) ownerKeyRefChecks.delete(k)
  }
}
const ownerKeyRefLive = (ref: string, keyPath: string | undefined): boolean => ownerKeyRefChecks.get(checkKeyOf(keyPath))?.live(ref) === true

/** Before a call is judged: a token bound to an owner key has that key's access re-read now, so a withdrawal refuses the very next call. A token with no binding costs nothing. */
export async function settleOwnerBoundToken(req: IncomingMessage, keyPath?: string): Promise<void> {
  const token = extractAppLinkBearer(req)
  if (!token) return
  const verified = verifyAppLinkSessionToken(token, keyPath)
  const ref = verified.ok ? verified.payload.claims.ownerKeyRef : undefined
  if (ref === undefined) return
  await ownerKeyRefChecks.get(checkKeyOf(keyPath))?.settle(ref)
}

/**
 * A read of one session made with a token bound to an owner key (`ownerKeyRef`): the key's access is re-read and awaited BEFORE the read is served,
 * so a withdrawal that happened while the connection was idle refuses this very read (401), whatever the age of the last check. A long read (the
 * event stream, the live view, the screencast) is then watched until it ends. Streams opened with a legacy token re-check only the link policy,
 * so a stream can keep running after the original token expires. True when the request was answered here.
 */
export async function guardBoundSessionRead(req: IncomingMessage, res: ServerResponse, path: string, keyPath?: string, intervalMs = 10_000): Promise<boolean> {
  const token = extractAppLinkBearer(req)
  if (!token) return false
  const verified = verifyAppLinkSessionToken(token, keyPath)
  if (!verified.ok) return false
  const stream = req.method === "GET" && /\/(events\/stream|live\.mjpeg|screencast\.mjpg)$/.test(path)
  if (verified.payload.claims.ownerKeyRef === undefined) {
    if (stream && appLinkSessionReadAuth(req, path, "GET", keyPath)) {
      const watch = setInterval(() => {
        if (!legacyLinkPolicyRefuses(req, keyPath, token, verified.payload, true)) return
        clearInterval(watch)
        if (!res.writableEnded && !res.destroyed) res.end()
      }, intervalMs)
      watch.unref()
      res.once("close", () => clearInterval(watch))
    }
    return false
  }
  await settleOwnerBoundToken(req, keyPath)
  if (!appLinkSessionStillValid(req, keyPath)) {
    res.writeHead(401, { "content-type": "application/json" })
    res.end(JSON.stringify({ ok: false, error: "owner_key_expired" }))
    return true
  }
  if (stream) watchBoundStream(req, res, keyPath, intervalMs)
  return false
}

/**
 * Ends a long-lived response (a stream) opened with a link-session token once the token is no longer good: expired, or its owner key withdrawn or
 * gone. Every `intervalMs` the key's access is re-read and awaited (`settleOwnerBoundToken`), then the token is judged, so a withdrawal ends the
 * stream within one interval. Stops with the response.
 */
export function watchBoundStream(req: IncomingMessage, res: ServerResponse, keyPath?: string, intervalMs = 10_000): void {
  let busy = false
  const watch = setInterval(() => {
    if (busy) return
    busy = true
    void settleOwnerBoundToken(req, keyPath)
      .catch(() => undefined)
      .then(() => {
        if (appLinkSessionStillValid(req, keyPath)) return
        clearInterval(watch)
        try {
          res.end()
        } catch {
          // already closed
        }
      })
      .finally(() => {
        busy = false
      })
  }, intervalMs)
  watch.unref?.()
  res.once("close", () => clearInterval(watch))
}

/** What a scoped call may see of a session token's claims: the audit stamps and the key reference removed. */
export function linkScopeClaims(claims: Readonly<Record<string, string>>): Record<string, string> {
  const { authIp: _authIp, authUaHash: _authUaHash, ownerKeyRef, ownerKeyBound: _forged, ...rest } = claims
  return ownerKeyRef === undefined ? rest : { ...rest, ownerKeyBound: "1" } // daemon-owned: this token was obtained with an owner key
}

function resolveSessionAuth(
  req: IncomingMessage,
  keyPath: string | undefined,
  policyCheck: "request" | "fresh" | "skip" = "request",
  /** A card's page session is one act's to read and decide: everywhere else it is not a link session at all. */
  allowPageOnly = false,
): AppLinkSessionAuth | undefined {
  const token = extractAppLinkBearer(req)
  if (!token) return undefined
  const verified = verifyAppLinkSessionToken(token, keyPath)
  if (!verified.ok) return undefined
  const { appId, claims } = verified.payload
  if (policyCheck !== "skip" && legacyLinkPolicyRefuses(req, keyPath, token, verified.payload, policyCheck === "fresh")) return undefined
  const sessionId = claims.sessionId
  if (claims.ownerKeyRef !== undefined && !ownerKeyRefLive(claims.ownerKeyRef, keyPath)) return undefined
  if (!allowPageOnly && isPageOnlyClaim(claims)) return undefined
  const scopeClaims = linkScopeClaims(claims)
  return {
    appId,
    ...(sessionId ? { sessionId } : {}),
    claims: scopeClaims,
    ...(claims.telegramUserId ? { telegramUserId: claims.telegramUserId } : {}),
  }
}

/** True when the request still presents a valid link-session token, read again now: for a stream that was admitted earlier and must end when the token expires or the key that issued it is withdrawn. */
export function appLinkSessionStillValid(req: IncomingMessage, keyPath?: string): boolean {
  return resolveSessionAuth(req, keyPath, "fresh") !== undefined
}

/** Whether the request presents a valid link-session token at all, on any
 *  route. An operator-only approvals route (`POST /approvals/:id/cancel`)
 *  refuses such a request outright: a link proves one human for one
 *  approval's read and decide, never the operator. */
export function presentsAppLinkSession(req: IncomingMessage, keyPath?: string): boolean {
  // A page's session counts here too: the answer is used to refuse a credential that is not the operator's, never to grant it.
  return resolveSessionAuth(req, keyPath, "skip", true) !== undefined
}

/** A valid link-session token scoped to exactly `appId`'s own tool-call
 *  route — used both by `tunnelBearerAllowed` and by the tool-call route's
 *  own browser/bearer gates. */
export function appLinkToolCallAuth(
  req: IncomingMessage,
  appId: string,
  keyPath?: string,
): AppLinkSessionAuth | undefined {
  const auth = resolveSessionAuth(req, keyPath)
  if (!auth) return undefined
  // A token bound to an owner key is for the one installed app that was judged: with both ids of a renamed app installed, the other is another app.
  if (auth.claims.ownerKeyBound !== undefined) return ownerKeyRefChecks.get(checkKeyOf(keyPath))?.serves(auth.appId, appId) === true ? auth : undefined
  // `isSameApp`: a token minted for a renamed app's old id opens the new id
  // and vice versa (RENAMED_APPS), nothing wider.
  return isSameApp(auth.appId, appId) ? auth : undefined
}

/** `/sessions/:id`, `/sessions/:id/events`, `/sessions/:id/events/stream`,
 *  `/sessions/:id/capabilities`: the four GET routes session-chat reads for
 *  one session, plus `/sessions/:id/screencast` and its `.jpg`/`.mjpg`
 *  spellings (the live frames of the session's own browser tab), the
 *  live relay pair `/live.mjpeg` + `/live/:streamId/replay.mp4` (GET, and
 *  HEAD for the replay) and the browser list `/browsers` with its
 *  `/browsers/:browserId/thumbnail.jpg` and
 *  `/browsers/:browserId/recording.mp4` (GET, and HEAD for the video), and
 *  the PR list `/prs` (GET only). Every other `/sessions/*` route (pty,
 *  kill, chat, prompt, the plain `/stream` line-tail, …) is deliberately
 *  excluded: the HTTP side of a link-session token reads one session,
 *  nothing else; its writes go only through the app's tool-call route and
 *  `ui.toolScope`. */
export const SESSION_READ_RE =
  /^\/sessions\/([^/]+)(?:\/events\/stream|\/events|\/capabilities|\/screencast(?:\.jpg|\.mjpg)?|\/live\.mjpeg|\/live\/[^/]+\/replay\.mp4|\/browsers(?:\/[^/]+\/(?:thumbnail\.jpg|recording\.mp4))?|\/prs)?$/

/** The three screencast spellings, the two live relay routes
 *  (`/live.mjpeg`, `/live/:streamId/replay.mp4`, session-live-relay.ts) and
 *  the browser list + its recorded pixels (session-browsers.ts), the only
 *  `/sessions/:id` reads a `browserSessionId` claim unlocks. */
const SCREENCAST_PATH_RE =
  /^\/sessions\/[^/]+\/(?:screencast(?:\.jpg|\.mjpg)?|live\.mjpeg|live\/[^/]+\/replay\.mp4|browsers(?:\/[^/]+\/(?:thumbnail\.jpg|recording\.mp4))?)$/

/** The kept video of a relayed live stream: one of the two session reads a
 *  link may also `HEAD` (a `<video>` probe). */
const LIVE_REPLAY_PATH_RE = /^\/sessions\/[^/]+\/live\/[^/]+\/replay\.mp4$/

/** A recorded browser tab's mp4: the other session read a link may `HEAD`. */
const BROWSER_RECORDING_PATH_RE = /^\/sessions\/[^/]+\/browsers\/[^/]+\/recording\.mp4$/

export function appLinkSessionReadAuth(
  req: IncomingMessage,
  path: string,
  method: string,
  keyPath?: string,
): AppLinkSessionAuth | undefined {
  if (
    method !== "GET" &&
    !(method === "HEAD" && (LIVE_REPLAY_PATH_RE.test(path) || BROWSER_RECORDING_PATH_RE.test(path)))
  ) {
    return undefined
  }
  const match = SESSION_READ_RE.exec(path)
  const rawSessionId = match?.[1]
  if (!rawSessionId) return undefined
  const auth = resolveSessionAuth(req, keyPath)
  if (!auth) return undefined
  if (auth.sessionId !== undefined && auth.sessionId === rawSessionId) return auth
  if (SCREENCAST_PATH_RE.test(path) && auth.claims.browserSessionId === rawSessionId) return auth
  return undefined
}

/** The approval routes a link can reach: read one approval, decide it
 *  through its link channel (any `POST /approvals/:id/decision/:channel`
 *  the handler then narrows to the wired link channel), read its files
 *  (the third constant below). Nothing else under `/approvals` (list,
 *  create, wait, consume, the `web_click` decide, another method). */
const APPROVAL_READ_RE = /^\/approvals\/([^/]+)$/
const APPROVAL_DECIDE_RE = /^\/approvals\/([^/]+)\/decision\/[^/]+$/
/** The approval's files: the list and one file (`approvals/http.ts`). `files`
 *  is a third link action, read only, same refusals as `read`. */
const APPROVAL_FILES_RE = /^\/approvals\/([^/]+)\/attachments(?:\/[^/]+)?$/

export interface AppLinkApprovalRequest {
  action: "read" | "decide" | "files"
  /** The decoded `:id` of the route, which is what the handler acts on. */
  approvalId: string
  auth: AppLinkSessionAuth
  /** The link's verified decider id — today the AIP-53-verified user the
   *  link-auth exchange proved. The approvals handler stores it on the
   *  decision as the actor, without knowing which transport verified it. */
  actorId?: string
}

/** Per-request memo: the tunnel gate and the approvals handler must see the
 *  SAME verdict. Re-verifying in the handler could flip a token that
 *  expired in between to "not a link", and the handler would then serve the
 *  request as the operator. */
const approvalRequestMemo = new WeakMap<IncomingMessage, AppLinkApprovalRequest | null>()

/**
 * A valid link-session token on one of the two approval routes, whatever
 * its claims: the tunnel gate admits it so the handler can refuse it with a
 * stable 403 and an audit line, and the handler serves the request in link
 * mode (never as the operator). Whether it may actually read or decide is
 * {@link appLinkApprovalRefusal}'s call. `undefined` for any other route or
 * method, or without a verifiable token.
 */
export function appLinkApprovalRequest(
  req: IncomingMessage,
  path: string,
  method: string,
  keyPath?: string,
): AppLinkApprovalRequest | undefined {
  const files = method === "GET" ? APPROVAL_FILES_RE.exec(path) : null
  const match =
    method === "GET"
      ? (APPROVAL_READ_RE.exec(path) ?? files)
      : method === "POST"
        ? APPROVAL_DECIDE_RE.exec(path)
        : null
  if (!match?.[1]) return undefined
  const memo = approvalRequestMemo.get(req)
  if (memo !== undefined) return memo ?? undefined
  let approvalId: string
  try {
    approvalId = decodeURIComponent(match[1])
  } catch {
    approvalRequestMemo.set(req, null)
    return undefined
  }
  const auth = resolveSessionAuth(req, keyPath, "request", true)
  const result: AppLinkApprovalRequest | null = auth
    ? {
        action: files ? "files" : method === "GET" ? "read" : "decide",
        approvalId,
        auth,
        ...(auth.telegramUserId ? { actorId: auth.telegramUserId } : {}),
      }
    : null
  approvalRequestMemo.set(req, result)
  return result ?? undefined
}

/** The app whose page asks for an approval answer when none is configured: the built-in conversation app. */
export const BUILTIN_APPROVAL_PAGE_APP = "@agentproto/session-chat"
const APP_PAGE_PATH_RE = /^(?:\/d\/[^/]+)?\/apps\/(@[^/]+\/[^/]+|[^/@][^/]*)\/ui(?:\/|$)/

/** The app that serves the approval page: the one `approvals.uiBaseUrl` names (`/apps/<id>/ui`, or `/d/<route>/apps/<id>/ui`), else the built-in one (also when the setting is absent or unreadable). */
/**
 * Why a card must not carry a `?approval=<id>` link: the address does not open the request in a way the person can act on,
 * so the button would be a button to nowhere while the request waits. Three cases, one rule: no dead link.
 *
 * - Any app's page: an app page is served on this machine only unless the app was made for a phone, none of them shows a
 *   request with its act today, and none decides — a card that sent someone there would leave the request unanswerable.
 *   The approvals panel reads one request, but it is served on this machine only and does not decide either.
 * - No app page at all (an external console the operator configured): left alone; that is the operator's own page, and
 *   nothing here can judge what it shows.
 *
 * An unreadable address is not judged here: the caller refuses it on its own terms.
 */
export function cardPageRefusal(uiBaseUrl: string | undefined): string | undefined {
  if (uiBaseUrl === undefined) return undefined
  try {
    const id = APP_PAGE_PATH_RE.exec(decodeURIComponent(new URL(uiBaseUrl).pathname))?.[1]
    if (id === undefined || id === "") return undefined
    return `approvals.uiBaseUrl names the page of ${id}, which cannot show this request: it is sent here in full, and is answered where it was opened`
  } catch {
    return undefined
  }
}

export function approvalPageAppOf(uiBaseUrl: string | undefined): string {
  try {
    const id = uiBaseUrl === undefined ? undefined : APP_PAGE_PATH_RE.exec(decodeURIComponent(new URL(uiBaseUrl).pathname))?.[1]
    if (id !== undefined && id !== "") return id
  } catch { /* unreadable: the built-in app */ }
  return BUILTIN_APPROVAL_PAGE_APP
}
/** The two settings the approval page depends on. They are read together, never apart: see `currentApprovalPageSettings`. */
export interface ApprovalPageSettings {
  uiBaseUrl?: string | undefined
  /** Whether the page decides — as the daemon can honour it, not only as the file reads: a page is promised only where the
   *  exchange that would answer it is actually served. The wiring of that route is fixed at boot, so the daemon's reader folds
   *  that constraint in here rather than leaving a card to promise a page nothing answers. */
  pageDecides?: boolean | undefined
}

let readApprovalPageSettings: (() => Promise<ApprovalPageSettings>) | undefined
/**
 * Both approval-page settings, read once, at this instant.
 *
 * One read, so the app a link must come from and the address a card's button carries cannot be judged on two different states of
 * the configuration: the operator can change either while the daemon runs, and a button built from one state then leads to a page
 * the door refuses. An unreadable read says so (`undefined`) instead of guessing — the caller then offers no page at all.
 */
export async function currentApprovalPageSettings(): Promise<ApprovalPageSettings | undefined> {
  if (readApprovalPageSettings === undefined) return { pageDecides: false }
  try {
    return await readApprovalPageSettings()
  } catch {
    return undefined
  }
}
/**
 * The app an approval link token must come from, and the app whose page a card's button opens, read at each use: both settings
 * can change while the daemon runs.
 *
 * While `approvals.pageDecides` is on, the page is the daemon's own approval page app — it is the page that holds the code the
 * card's button carries, and the only one that reads one act and answers it. Off, the role is the configured page
 * (`approvals.uiBaseUrl`), exactly as before. No reader, or a reader that fails: the built-in app alone.
 */
export async function currentApprovalPageApp(): Promise<string> {
  const settings = await currentApprovalPageSettings()
  if (settings === undefined) return BUILTIN_APPROVAL_PAGE_APP
  return settings.pageDecides === true ? APPROVAL_PAGE_APP_ID : approvalPageAppOf(settings.uiBaseUrl)
}
/** Sets how both settings are read. Returns a function that puts back what was there. */
export function installApprovalPageSettings(read: () => Promise<ApprovalPageSettings>): () => void {
  const before = readApprovalPageSettings
  readApprovalPageSettings = read
  return () => { if (readApprovalPageSettings === read) readApprovalPageSettings = before }
}

export type AppLinkApprovalRefusal = "wrong_app" | "claim_mismatch" | "no_telegram_identity" | "not_allowlisted" | "wrong_bot"

/** Why a link may not touch this approval, or `undefined` when it may: its token comes from the approval page app, its
 *  `approvalId` claim names exactly the route's id, it carries a verified
 *  `telegramUserId`, that id is in `approvals.humanTelegramIds` (an
 *  empty list refuses everyone), and one of the owner's bots (`botAliases`), or
 *  the owner opening, verified it. */
function linkOwnerIdentityRefusal(
  auth: AppLinkSessionAuth,
  humanTelegramIds: readonly string[],
  pageApp: string,
  botAliases: readonly string[],
): AppLinkApprovalRefusal | undefined {
  if (!isSameApp(auth.appId, pageApp)) return "wrong_app"
  const telegramUserId = auth.telegramUserId
  if (!telegramUserId) return "no_telegram_identity"
  if (!humanTelegramIds.includes(telegramUserId)) return "not_allowlisted"
  if (!verifiedByOwnerBot(auth.claims, botAliases)) return "wrong_bot"
  return undefined
}

export function appLinkApprovalRefusal(
  request: AppLinkApprovalRequest,
  humanTelegramIds: readonly string[],
  pageApp: string,
  botAliases: readonly string[],
): AppLinkApprovalRefusal | undefined {
  if (!isSameApp(request.auth.appId, pageApp)) return "wrong_app"
  if (request.auth.claims.approvalId === undefined || request.auth.claims.approvalId !== request.approvalId) {
    return "claim_mismatch"
  }
  return linkOwnerIdentityRefusal(request.auth, humanTelegramIds, pageApp, botAliases)
}

/** The same owner check as an approval card, for a chat link ("Voir la session"): its app, the verified Telegram account in the owner list, and an owner bot (or owner key). */
export function appLinkChatOwnerRefusal(
  auth: AppLinkSessionAuth,
  humanTelegramIds: readonly string[],
  pageApp: string,
  botAliases: readonly string[],
): AppLinkApprovalRefusal | undefined {
  return linkOwnerIdentityRefusal(auth, humanTelegramIds, pageApp, botAliases)
}

/** One audit line per approval-link request that reached the handler.
 *  Never the token, never the approval's preview or payload. The id is
 *  printed only when it is a plain token (it comes from the URL). */
export function logAppLinkApprovalAccess(entry: {
  request: AppLinkApprovalRequest
  allowed: boolean
  reason?: string
  ip?: string
}): void {
  const { request } = entry
  const approvalId = /^[A-Za-z0-9_.-]{1,128}$/.test(request.approvalId) ? request.approvalId : "(unprintable)"
  console.error(
    `approval-link: ${request.action} ${entry.allowed ? "allowed" : "denied"} approvalId=${approvalId} ` +
      `telegramUserId=${request.auth.telegramUserId ?? "(none)"} appId=${request.auth.appId} ` +
      `ip=${entry.ip ?? "(unknown)"}${entry.reason ? ` reason=${entry.reason}` : ""}`,
  )
}

/** One structured audit line per scoped request that actually reached a
 *  handler — distinct from `app-link-auth.ts`'s mint/authorize audit
 *  trail, which covers the link-auth exchange itself. */
export function logAppLinkAccess(entry: { route: string; auth: AppLinkSessionAuth; ip?: string }): void {
  console.error(
    `app-link-gate: access route=${entry.route} appId=${entry.auth.appId} sessionId=${entry.auth.sessionId ?? "(none)"} ` +
      `telegramUserId=${entry.auth.telegramUserId ?? "(none)"} ip=${entry.ip ?? "(unknown)"}`,
  )
}

/** True when any predicate above grants `req`: the single check
 *  `tunnelBearerAllowed` needs; it doesn't care which route matched, only
 *  whether this request is one of the shapes a link-session token can ever
 *  widen. Audits every tool-call and session-read grant (success only: a
 *  non-match is silent, same as every other `tunnelBearerAllowed` branch);
 *  the approvals handler audits the approval routes itself. */
export function appLinkTunnelBypass(req: IncomingMessage, path: string, method: string, keyPath?: string): boolean {
  const ip = req.socket.remoteAddress ?? undefined
  const toolCallMatch = /^\/apps\/(.+)\/tool-call$/.exec(path)
  if (toolCallMatch && method === "POST" && toolCallMatch[1]) {
    const auth = appLinkToolCallAuth(req, decodeURIComponent(toolCallMatch[1]), keyPath)
    if (auth) {
      logAppLinkAccess({ route: "tunnel:tool-call", auth, ...(ip ? { ip } : {}) })
      return true
    }
  }
  const readAuth = appLinkSessionReadAuth(req, path, method, keyPath)
  if (readAuth) {
    logAppLinkAccess({ route: `tunnel:${path}`, auth: readAuth, ...(ip ? { ip } : {}) })
    return true
  }
  // Audited by the approvals handler, allowed or denied (`approval-link:`).
  if (appLinkApprovalRequest(req, path, method, keyPath)) return true
  return false
}

/** True when the request carries an `Origin` that is the origin it was
 *  reached at (`resolvePublicBase`: scheme + host + port, host
 *  case-insensitive). `POST /apps/:appId/link-auth` uses it to skip the
 *  `daemon.allowedOrigins` refusal for the page the link opened: that route
 *  is gated by the link token plus Telegram `initData`, not by the origin,
 *  and a tunnel hostname is not known ahead of time. Absent or cross-origin
 *  returns false (the caller keeps the normal guard). */
export function isSameOriginRequest(req: IncomingMessage): boolean {
  const origin = req.headers.origin
  if (typeof origin !== "string" || origin.length === 0) return false
  let parsed: URL
  try {
    parsed = new URL(origin)
  } catch {
    return false
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false
  return parsed.origin === new URL(resolvePublicBase(req.headers).origin).origin
}
