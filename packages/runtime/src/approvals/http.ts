/**
 * HTTP twins over the approvals engine — for non-MCP clients (a product
 * like Orchestrator's core): `POST /approvals`, `GET /approvals?status=`, `GET /approvals/inbox`, `GET /approvals/rules`, `GET /approvals/rules/preview`, `POST /approvals/rules/grant`, `GET|POST /approvals/rules/draft{,/send,/cancel}` (the panel's own host), `POST /approvals/rules/request` and `GET|POST /approvals/rules/request/:id{,/decision}` (the operator's command),
 * `GET /approvals/:id`, `GET /approvals/:id/wait`,
 * `POST /approvals/:id/consume`, `POST /approvals/:id/cancel`, plus the decide routes reachable over
 * HTTP: `web_click` (`POST /approvals/:id/decision`) and every configured
 * adapter channel (`POST /approvals/:id/decision/:channel` — the registry
 * is `auth.adapterSurfaces`; a channel with no registered surface has no
 * route). The `approvals.routing` operator routes (the routing table's
 * reads and its one token-gated write, `routing-http.ts`) dispatch from
 * this handler too, before link mode. There is no HTTP
 * ticket-minting or `ui_card` decide route — those live only inside the
 * card's `ui://` resource (`card.ts`) and the app-only
 * `approval_card_decide` MCP tool (`card-tool.ts`).
 *
 * An adapter decide route trusts a shared bearer secret instead of
 * `web_click`'s Origin check — its request is a webhook callback with no
 * browser Origin to verify, so the bridge service holding the surface's
 * secret IS the credential, the same way `web_click`'s Origin+token pair
 * is.
 *
 * `GET /approvals/:id/attachments` lists the files `preview.attachments`
 * names and `GET /approvals/:id/attachments/:name` serves one (four content
 * types only, never HTML or SVG as such, 25 MB at most).
 *
 * An approval link (a link-session token whose `approvalId` claim names one
 * approval, `app-link-gate.ts`) reaches exactly these routes,
 * `GET /approvals/:id`, the two files routes (action `files`) and its
 * channel's decide route, for that
 * one id, and only for a verified user listed in the owner-only
 * allow-list. It replaces the shared secret on the decide
 * route for that request; the secret keeps working for the bridge.
 * Every refusal is the same 403 `approval_link_forbidden`, so a caller never
 * learns which condition failed (an allow-listed id included).
 *
 * Mirrors `handleTasks`/`handlePermissions`'s shape in `http-server.ts`.
 * An HTTP caller has no MCP session identity, so every request/consume
 * made through this surface is `{operator: true}` — same convention as
 * `/tasks`, `/policies`. A producer acting for a session (an app whose tool
 * that session called) names it in `POST /approvals`'s optional
 * `originSessionId`; it is recorded for the decision page only and never
 * changes `requestedBy`, so consume and cancel stay the operator's.
 */

import { isPageOnlyClaim } from "../apps/link-token.js"
import { appDoorRefusal, isolatedAppRefusal } from "../apps/isolated/reach.js"
import { listSeenBy, seenBy, isWithheldFor, type MayRead } from "./isolated-view.js"
import { handleRulesGrantMint, handleRulesRead, RULES_GRANT_PATH, RULES_PATH, RULES_PREVIEW_PATH, type RulesReadSources } from "./rules-read/route.js"
import { APP_CALL_PROOF_PATH, handleAppCallProof } from "./app-calls/proof.js"
import { APP_CALL_TOKEN_HEADER } from "./app-calls/tokens.js"
import { handleAttestedConsume, handleAttestedOpen } from "./app-calls/open.js"
import { parseReach } from "./reach-option.js"
import { errorStatus } from "./error-status.js"
export { errorStatus } from "./error-status.js"
export { APP_CALL_PROOF_PATH } from "./app-calls/proof.js"
import { createReadStream } from "node:fs"
import { realpath, stat } from "node:fs/promises"
import type { IncomingMessage, ServerResponse } from "node:http"
import { join } from "node:path"

import { isInside, readAttachmentNames, resolveAttachments } from "@agentproto/reach"

import { handleApprovalRouting } from "./routing-http.js"
import { sendJsonWithEtag } from "../http/json-etag.js"

import {
  appLinkApprovalRefusal,
  currentApprovalPageApp,
  logAppLinkApprovalAccess,
  type AppLinkApprovalRequest,
} from "../apps/link-gate.js"
import {
  APPROVAL_CANCEL_REASON_MAX,
  ApprovalError,
  ApprovalNotPendingError,
  type ApprovalChannel,
  type ApprovalRecord,
  type ApprovalRequester,
} from "./types.js"
import type { ApprovalsEngine } from "./engine.js"
import { approvalViewOf } from "./classification.js"
import { parseProducerTarget } from "./producer-target.js"
import { cappedExpiresAt } from "./requestable-targets.js"
import { answerBodyTooLarge, readApprovalBody } from "./bounded-body.js"
import { invalidApprovalFilter, parseApprovalFilter } from "./filter.js"
import { handleInbox, INBOX_PATH } from "./inbox/route.js"
import type { RulesGrants } from "./rules-read/grants.js"
import { handleRulesRequest } from "./rules-change/confirm-route.js"
import { handleRulesOpen } from "./rules-change/request-route.js"
import { OPERATOR_TERMINAL_CHANNEL } from "./rules-change/engine-glue.js"
import { handleRulesDraft, RULES_DRAFT_PATHS } from "./rules-draft/route.js"
import type { InboxSources } from "./inbox/inbox.js"
import { WEB_CLICK_CHANNEL } from "./registry.js"
import { daemonOnlyFieldSupplied } from "./request-intake/caller-fields.js"
import { newOperationId } from "./request-intake/operation-id.js"

/** One adapter decide surface: the channel id its route decides as, and
 *  the shared bearer secret gating that route. This list (wired from host
 *  configuration) plus the engine's enabled channels are the registry: a
 *  channel with no entry here has no HTTP decide route, and one whose
 *  secret is absent always 403s. */
export interface AdapterDecisionSurface {
  /** The AIP-7 channel id this surface decides as. */
  channel: string
  /** The shared secret a trusted bridge service presents in place of
   *  `web_click`'s Origin check. */
  secret?: string
  /** Verify the adapter's actor evidence for this exact decision. */
  verifyActor?: (body: unknown, context: { approvalId: string; decision: "approve" | "deny" }) =>
    string | undefined | Promise<string | undefined>
}

export interface ApprovalsHttpAuth {
  /** Where `GET /approvals/inbox` reads the held harness prompts and questions from. Absent ⇒ the list is not served. */
  inbox?: InboxSources
  /** The daemon's per-boot bearer token. Absent ⇒ the `web_click` decision
   *  route can never pass the token half of its gate. */
  token?: string
  /** `approvals.webOrigins` — exact-match allowlist for the `web_click`
   *  decision route. Empty ⇒ the channel is off; the route always 403s. */
  webOrigins: readonly string[]
  /** The adapter decide surfaces this daemon serves (one per configured
   *  adapter channel). Absent ⇒ no adapter decide route at all. */
  adapterSurfaces?: readonly AdapterDecisionSurface[]
  /** The approval link this request carries (`appLinkApprovalRequest`,
   *  resolved once per request by the caller). Present ⇒ the request is
   *  served in link mode and NEVER as the operator, whatever its claims. */
  link?: AppLinkApprovalRequest
  /** The verified actor ids allowed to use an approval link (the owner-only
   *  allow-list the host wires from its config). Empty/absent ⇒ every link is
   *  refused. */
  linkActorIds?: readonly string[]
  /** The bots whose verification of that account counts. Absent: the default bot alone. */
  linkBots?: readonly string[]
  /** The channel an approval link decides as. Absent ⇒ a link decide always
   *  refuses `channel_disabled`. */
  linkChannel?: ApprovalChannel
  /** The decision comes from the approval PAGE: the body must then carry the hash of the act the page displayed, equal to
   *  the request's own. Absent (every host today) ⇒ a link decide without that hash is judged as before. */
  requireActShown?: boolean
  /** Whether the setting says the approval page decides, read at the moment of the decision: a page session given while it was
   *  on stops deciding as soon as it is turned off, without waiting for a restart. Absent ⇒ judged as before. */
  pageDecidesNow?: () => Promise<boolean>
  /** The folder an approval's files are relative to (the one resolver every
   *  renderer uses too). Absent ⇒ every name is a `no-folder` problem. */
  attachmentDir?: (record: ApprovalRecord) => string | undefined | Promise<string | undefined>
  /** Whether the daemon's sessions registry holds this session id (a row
   *  ended but still in the registry counts; one the registry dropped, for
   *  example at boot, does not). Absent ⇒ `POST /approvals`'s
   *  `originSessionId` is checked for shape only. */
  sessionExists?: (id: string) => boolean
  /** The request presents a valid link-session token (`presentsAppLinkSession`,
   *  resolved by the caller). `POST /approvals/:id/cancel` then refuses: a
   *  link is never the operator, so it can never cancel. */
  presentsLinkSession?: boolean
  /** Where `GET /approvals/rules` and `/rules/preview` read the rules from. Absent ⇒ the configuration file and the engine's own folder. */
  rulesRead?: RulesReadSources
  /** The store of the rules panel's codes and tokens. Absent ⇒ the daemon's own (empty at every start). */
  rulesGrants?: RulesGrants
}

const MAX_FILE_BYTES = 25 * 1024 * 1024

type FileViewer = "pdf" | "image" | "markdown" | "text" | "html" | "file"

const IMAGE_TYPES: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
}
const TEXT_EXTENSIONS = new Set(["txt", "log", "csv", "tsv", "json", "jsonl", "yaml", "yml", "toml", "xml", "svg"])
const PLAIN = "text/plain; charset=utf-8"

/** The viewer and the one content type the daemon serves, from the extension only. */
function fileType(name: string): { viewer: FileViewer; mimeType: string } {
  const dot = name.lastIndexOf(".")
  const ext = dot < 0 ? "" : name.slice(dot + 1).toLowerCase()
  if (ext === "pdf") return { viewer: "pdf", mimeType: "application/pdf" }
  const image = IMAGE_TYPES[ext]
  if (image) return { viewer: "image", mimeType: image }
  if (ext === "md" || ext === "markdown") return { viewer: "markdown", mimeType: PLAIN }
  if (TEXT_EXTENSIONS.has(ext)) return { viewer: "text", mimeType: PLAIN }
  if (ext === "html" || ext === "htm") return { viewer: "html", mimeType: PLAIN }
  return { viewer: "file", mimeType: "application/octet-stream" }
}

interface ListedFile {
  name: string
  size: number
  path: string
}
interface FileProblem {
  name: string
  reason: string
  size?: number
}

/** The approval's files as the contract lists them: each name in exactly one
 *  of the two lists. Path checks are `resolveAttachments`'s. */
async function listApprovalFiles(
  record: ApprovalRecord,
  attachmentDir: ApprovalsHttpAuth["attachmentDir"],
): Promise<{ files: ListedFile[]; problems: FileProblem[] }> {
  const { names, problems: nameProblems } = readAttachmentNames(record.preview)
  const files: ListedFile[] = []
  // An entry that is not a file name stays `missing` on purpose: the contract's
  // six reason codes are frozen and the page already labels this one.
  const problems: FileProblem[] = nameProblems.map(p => ({
    name: p.name,
    reason: p.reason.startsWith("over the limit") ? "too-many" : "missing",
  }))
  const dir = record.appId && attachmentDir ? await attachmentDir(record) : undefined
  for (const name of names) {
    if (dir === undefined) {
      problems.push({ name, reason: "no-folder" })
      continue
    }
    const { files: ok, problems: bad } = await resolveAttachments([name], dir)
    const hit = ok[0]
    if (hit) {
      if (hit.size > MAX_FILE_BYTES) problems.push({ name, reason: "too-large", size: hit.size })
      else files.push({ name, size: hit.size, path: hit.path })
      continue
    }
    const why = bad[0]?.reason ?? ""
    if (why.startsWith("empty file") || why.startsWith("too large")) {
      // `resolveAttachments` already proved the real path is inside the folder.
      // Checked again here, against the real folder, before any stat or stream.
      const root = await realpath(dir).catch(() => undefined)
      const real = await realpath(join(dir, name)).catch(() => undefined)
      if (root && real && !isInside(root, real)) {
        problems.push({ name, reason: "outside-folder" })
        continue
      }
      const info = real ? await stat(real).catch(() => undefined) : undefined
      if (real && info) {
        if (info.size > MAX_FILE_BYTES) problems.push({ name, reason: "too-large", size: info.size })
        else files.push({ name, size: info.size, path: real })
        continue
      }
    }
    problems.push({
      name,
      reason: why.startsWith("refused")
        ? "outside-folder"
        : why.startsWith("no folder")
          ? "no-folder"
          : why === "not a file"
            ? "not-a-file"
            : "missing",
    })
  }
  return { files, problems }
}

function rfc5987(name: string): string {
  return encodeURIComponent(name).replace(/['()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
}

async function serveApprovalFiles(
  res: ServerResponse,
  record: ApprovalRecord,
  encodedName: string | undefined,
  attachmentDir: ApprovalsHttpAuth["attachmentDir"],
): Promise<void> {
  const { files, problems } = await listApprovalFiles(record, attachmentDir)
  if (encodedName === undefined) {
    json(res, 200, {
      attachments: files.map(f => ({
        name: f.name,
        size: f.size,
        ...fileType(f.name),
        url: `/approvals/${encodeURIComponent(record.id)}/attachments/${encodeURIComponent(f.name)}`,
      })),
      problems,
    })
    return
  }
  let name: string
  try {
    name = decodeURIComponent(encodedName)
  } catch {
    json(res, 404, { error: "attachment_not_found" })
    return
  }
  if (problems.some(p => p.name === name && p.reason === "too-large")) {
    json(res, 413, { error: "attachment_too_large" })
    return
  }
  const file = files.find(f => f.name === name)
  const info = file ? await stat(file.path).catch(() => undefined) : undefined
  if (!file || !info?.isFile()) {
    json(res, 404, { error: "attachment_not_found" })
    return
  }
  if (info.size > MAX_FILE_BYTES) {
    json(res, 413, { error: "attachment_too_large" })
    return
  }
  const { viewer, mimeType } = fileType(file.name)
  res.writeHead(200, {
    "content-type": mimeType,
    "content-length": info.size,
    "x-content-type-options": "nosniff",
    "cache-control": "private, no-store",
    "content-security-policy": "default-src 'none'; sandbox",
    "content-disposition": `${viewer === "file" ? "attachment" : "inline"}; filename*=UTF-8''${rfc5987(file.name)}`,
  })
  if (info.size === 0) {
    res.end()
    return
  }
  const stream = createReadStream(file.path, { end: info.size - 1 })
  stream.on("error", () => res.destroy())
  stream.pipe(res)
}

const FILES_PATH_RE = /^\/approvals\/([^/]+)\/attachments(?:\/([^/]+))?$/

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" })
  res.end(JSON.stringify(body))
}

const readJsonBody = readApprovalBody

/** The reason a person sent with a refusal; read only when the body is a refusal and the field is text (the engine masks and bounds it). */
function reasonEvidence(body: unknown, decision: "approve" | "deny"): { reason?: string } {
  return decision === "deny" && isJsonRecord(body) && typeof body.reason === "string" ? { reason: body.reason } : {}
}

function isJsonRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}


/** Link mode: read or decide exactly the claimed approval, nothing else.
 *  Authorization (claim, verified identity, allow-list) is checked before
 *  the body is read or the approval is looked up. */
async function handleApprovalLink(
  req: IncomingMessage,
  res: ServerResponse,
  engine: ApprovalsEngine,
  auth: ApprovalsHttpAuth,
): Promise<void> {
  const link = auth.link!
  const ip = req.socket.remoteAddress ?? undefined
  const deny = (reason: string): void => {
    logAppLinkApprovalAccess({ request: link, allowed: false, reason, ...(ip ? { ip } : {}) })
    json(res, 403, { error: "approval_link_forbidden" })
  }
  const refusal = appLinkApprovalRefusal(link, auth.linkActorIds ?? [], await currentApprovalPageApp(), auth.linkBots ?? ["default"])
  if (refusal) return deny(refusal)
  const actorId = link.actorId

  if (link.action === "read") {
    const record = engine.get(link.approvalId)
    if (!record) return deny("not_found")
    logAppLinkApprovalAccess({ request: link, allowed: true, ...(ip ? { ip } : {}) })
    json(res, 200, record)
    return
  }

  if (link.action === "files") {
    const record = engine.get(link.approvalId)
    if (!record) return deny("not_found")
    logAppLinkApprovalAccess({ request: link, allowed: true, ...(ip ? { ip } : {}) })
    await serveApprovalFiles(res, record, FILES_PATH_RE.exec(req.url?.split("?")[0] ?? "")?.[2], auth.attachmentDir)
    return
  }

  const body = await readJsonBody(req)
  const decision = isJsonRecord(body) ? body.decision : undefined
  // A card's page session answers the one act it was bound to: it changes no past answer, whatever the setting says now.
  const pageOnly = isPageOnlyClaim(link.auth.claims)
  if (pageOnly && decision === "reopen") return deny("page_only")
  // The setting is read now, not at boot: turned off, a page session already handed out answers nothing more.
  if (pageOnly && auth.pageDecidesNow !== undefined && (await auth.pageDecidesNow()) !== true) return deny("page_decides_off")
  if (decision === "reopen") {
    // The owner changes a refusal from the page: the link's verified actor is the only proof, and the engine checks it is the owner.
    if (!auth.linkChannel) return deny("channel_disabled")
    try {
      const record = await engine.reopen(link.approvalId, auth.linkChannel, { ipAddress: ip ?? "unknown", userAgent: String(req.headers["user-agent"] ?? "unknown"), ...(actorId ? { actorId } : {}) })
      logAppLinkApprovalAccess({ request: link, allowed: true, ...(ip ? { ip } : {}) })
      json(res, 200, record)
    } catch (err) {
      deny(err instanceof ApprovalError ? err.code : "reopen_failed")
    }
    return
  }
  if (decision !== "approve" && decision !== "deny") {
    logAppLinkApprovalAccess({ request: link, allowed: false, reason: "invalid_decision", ...(ip ? { ip } : {}) })
    json(res, 400, { error: "invalid_decision", message: 'body.decision must be "approve" or "deny"' })
    return
  }
  const current = engine.get(link.approvalId)
  if (!current) return deny("not_found")
  if (current.status !== "pending") return deny("not_pending")
  // A page decides what it showed. The request can move between the display and the answer (a retry, another argv, a
  // replaced request under the same id), so the page says which act it displayed and a decision for another act is refused
  // rather than applied to something its reader never saw.
  const actShown = isJsonRecord(body) && typeof body.viewedPayloadHash === "string" ? body.viewedPayloadHash : undefined
  if ((auth.requireActShown === true || pageOnly) && (actShown === undefined || actShown !== current.payloadHash || (pageOnly && actShown !== link.auth.claims.viewedPayloadHash))) {
    logAppLinkApprovalAccess({ request: link, allowed: false, reason: "act_not_shown", ...(ip ? { ip } : {}) })
    json(res, 403, { error: "act_not_shown", message: "this decision must name the act the page displayed (viewedPayloadHash)" })
    return
  }
  if (!auth.linkChannel || !current.channels.includes(auth.linkChannel)) return deny("channel_disabled")
  const userAgentHeader = req.headers["user-agent"]
  try {
    const record = await engine.decideByChannel(link.approvalId, decision, auth.linkChannel, {
      ipAddress: ip ?? "unknown",
      userAgent: typeof userAgentHeader === "string" ? userAgentHeader : "unknown",
      ...(actorId ? { actorId } : {}),
      ...reasonEvidence(body, decision),
      // The page says what it showed: the hash of the content it displayed, equal to the request's own. A page that sends none, or another, has not shown it all.
      ...(isJsonRecord(body) && typeof body.viewedPayloadHash === "string" && body.viewedPayloadHash === current.payloadHash ? { fullView: true as const } : {}),
    })
    logAppLinkApprovalAccess({ request: link, allowed: true, ...(ip ? { ip } : {}) })
    json(res, 200, record)
  } catch (err) {
    if (err instanceof ApprovalError && err.code === "full_view_required") {
      logAppLinkApprovalAccess({ request: link, allowed: false, reason: "full_view_required", ...(ip ? { ip } : {}) })
      json(res, 403, { error: "full_view_required", message: err.message })
      return
    }
    // A decide that lost a race with another channel, or any engine refusal.
    deny("decide_failed")
  }
}

/** What `POST /approvals` says about a `wake` in the body: it never chooses who is woken. This route
 *  has no proven session (the requester is the operator), so a target named here is a claim, not a
 *  proof. The caller is told, in the response, instead of having the field dropped in silence. */
const WAKE_IGNORED = {
  reason: "unproven_target",
  message:
    "wake was not applied: this route proves no conversation. A session opens its own waking request through the approval_request tool.",
} as const


/** A session id as the registry holds one: a daemon id (`sess_…`,
 *  `mintSessionId`) or an external caller's row (`cc:<id>`, a Codex thread
 *  id), which is what an app receives as its caller session. Bounded so a
 *  body can not store an arbitrary string; whether the id is real is the
 *  registry's answer (`sessionExists`). */
const ORIGIN_SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/

/** `originSessionId` on `POST /approvals`: absent, or a session id of the
 *  registry's shape that the daemon knows (when it can tell). */
function parseOriginSessionId(
  value: unknown,
  sessionExists: ApprovalsHttpAuth["sessionExists"],
): { ok: true; originSessionId?: string } | { ok: false; error: string; message: string } {
  if (value === undefined) return { ok: true }
  if (typeof value !== "string" || !ORIGIN_SESSION_ID_RE.test(value)) {
    return { ok: false, error: "invalid_origin_session", message: "originSessionId must be a session id" }
  }
  if (sessionExists && !sessionExists(value)) {
    return { ok: false, error: "unknown_origin_session", message: `no session ${value}` }
  }
  return { ok: true, originSessionId: value }
}

/**
 * The proof that lets a person decide through `web_click`: an `Origin` on `approvals.webOrigins` AND the daemon's bearer token.
 * `undefined` when both hold, else the refusal. A request that passes it also reads what it could approve.
 */
function webClickGate(req: IncomingMessage, auth: ApprovalsHttpAuth): { status: number; error: string; message: string } | undefined {
  const origin = req.headers.origin
  if (typeof origin !== "string" || origin.length === 0 || !auth.webOrigins.includes(origin)) {
    return { status: 403, error: "forbidden_origin", message: "web_click decisions require an Origin in the configured approvals.webOrigins allowlist." }
  }
  const header = req.headers.authorization
  if (!auth.token || header !== `Bearer ${auth.token}`) {
    return { status: 401, error: "unauthorized", message: "web_click decisions require the daemon's bearer token." }
  }
  return undefined
}

export async function handleApprovals(req: IncomingMessage, res: ServerResponse, path: string, engine: ApprovalsEngine, auth: ApprovalsHttpAuth): Promise<boolean> {
  try {
    return await handleApprovalsRoutes(req, res, path, engine, auth)
  } catch (error) {
    // A body past the limit decides nothing: the request stays as it was.
    if (answerBodyTooLarge(res, error)) return true
    throw error
  }
}

async function handleApprovalsRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  engine: ApprovalsEngine,
  auth: ApprovalsHttpAuth,
): Promise<boolean> {
  const requester: ApprovalRequester = { operator: true }

  // An app tool the daemon launched asks for the proof of a written allow rule, with its call token.
  if (path === APP_CALL_PROOF_PATH && !auth.link) {
    await handleAppCallProof(req, res)
    return true
  }

  // The `approvals.routing` operator routes come first, before link mode:
  // no approval link can ever read or write the routing table, and the
  // write route carries its own bearer-token gate (routing-http.ts).
  if (await handleApprovalRouting(req, res, path, engine, { ...(auth.token !== undefined ? { token: auth.token } : {}) })) {
    return true
  }

  if (auth.link) {
    await handleApprovalLink(req, res, engine, auth)
    return true
  }

  if (path === RULES_GRANT_PATH) return handleRulesGrantMint(req, res, auth.rulesGrants)
  if (await handleRulesOpen(req, res, path, engine)) return true
  if (await handleRulesRequest(req, res, path, engine)) return true
  if (RULES_DRAFT_PATHS.includes(path)) return handleRulesDraft(req, res, path, engine, auth.rulesGrants !== undefined ? { grants: auth.rulesGrants } : undefined)
  if (path === RULES_PATH || path === RULES_PREVIEW_PATH) return handleRulesRead(req, res, path, engine.homeDir, auth.rulesRead, auth.rulesGrants)
  // A request of an app served on its own origin leaves with its content withheld for a reader that may not reach the app (`isolated-view.ts`).
  const may: MayRead = appId => isolatedAppRefusal(appId) === undefined || webClickGate(req, auth) === undefined
  const shown = <R extends ApprovalRecord>(r: R) => seenBy(r, may)
  // A change to a request of an app this reader cannot reach is refused, whatever it would have answered.
  const refusedForApp = (id: string): boolean => {
    const record = engine.get(id)
    if (record === undefined || !isWithheldFor(record, may)) return false
    json(res, 403, { error: "app_isolated", message: "this app is served on its own address; open it there" })
    return true
  }
  const readable: ApprovalsEngine = { ...engine, list: f => listSeenBy(g => engine.list(g), f, may) as ApprovalRecord[] }
  if (path === INBOX_PATH && req.method === "GET") return handleInbox(req, res, readable, auth.inbox)

  if (path === "/approvals" && req.method === "GET") {
    const reqUrl = req.url ?? ""
    const qs = new URLSearchParams(reqUrl.includes("?") ? reqUrl.slice(reqUrl.indexOf("?") + 1) : "")
    const badFilter = invalidApprovalFilter(qs)
    if (badFilter) {
      json(res, 400, { error: "invalid_filter", message: badFilter })
      return true
    }
    const filter = parseApprovalFilter(qs)
    const records = listSeenBy(g => engine.list(g), Object.keys(filter).length > 0 ? filter : undefined, may)
    // Each record carries its derived view; a stored record is never rewritten.
    await sendJsonWithEtag(req, res, { approvals: records.map(r => ("withheld" in r ? r : { ...r, view: approvalViewOf(r) })) })
    return true
  }

  if (path === "/approvals" && req.method === "POST") {
    const body = await readJsonBody(req)
    // An app tool the daemon launched opens its request with its call token: the daemon speaks for what it proved.
    if (req.headers[APP_CALL_TOKEN_HEADER] !== undefined) return handleAttestedOpen(req, res, body, engine)
    if (!isJsonRecord(body) || !("payload" in body)) {
      json(res, 400, { error: "invalid_body", message: "body must include payload (and kind and title unless target names a requestable target)" })
      return true
    }
    const forbidden = daemonOnlyFieldSupplied(body)
    if (forbidden !== undefined) {
      json(res, 400, { error: "field_not_allowed", message: `${forbidden} is written by the daemon; remove it from the request` })
      return true
    }
    // A request that names an app is judged like `approval_request` (the body is read, so the caller's proof is bound to it).
    const doorRefused = appDoorRefusal("approval_request", { appId: body.appId })
    if (doorRefused) {
      json(res, 403, { error: doorRefused.code, message: doorRefused.message })
      return true
    }
    const wakeIgnored = body.wake !== undefined && body.wake !== false
    const reach = parseReach(body.reach)
    if (!reach.ok) {
      json(res, 400, {
        error: "invalid_reach",
        message: 'reach must be false or { urgency: "now" | "normal" | "digest" }',
      })
      return true
    }
    const checked = parseProducerTarget(body)
    if (!checked.ok) {
      json(res, 400, { error: checked.error, message: checked.message })
      return true
    }
    // A requestable target is written by the daemon (kind, title, preview): only a free request needs them.
    if (!checked.described && (typeof body.kind !== "string" || typeof body.title !== "string")) {
      json(res, 400, { error: "invalid_body", message: "a free request must include kind and title (only a requestable target needs neither)" })
      return true
    }
    const originSession = parseOriginSessionId(body.originSessionId, auth.sessionExists)
    if (!originSession.ok) {
      json(res, 400, { error: originSession.error, message: originSession.message })
      return true
    }
    try {
      const record = engine.request(
        {
          kind: checked.described?.kind ?? (body.kind as string),
          title: checked.described?.title ?? (body.title as string),
          preview: checked.described ? checked.described.preview : body.preview,
          payload: checked.described ? checked.described.payload : body.payload,
          ...(checked.target ? { target: checked.target } : {}),
          ...(checked.category ? { declaredCategory: checked.category } : {}),
          ...(typeof body.taskId === "string" ? { taskId: body.taskId } : {}),
          ...(typeof body.appId === "string" ? { appId: body.appId } : {}),
          ...(checked.described
            ? { expiresAt: cappedExpiresAt(typeof body.expiresAt === "string" ? body.expiresAt : undefined, checked.described.maxTtlMs) }
            : typeof body.expiresAt === "string" ? { expiresAt: body.expiresAt } : {}),
          // `reach: false` would keep a requestable target's request from ever being announced.
          ...(reach.reach !== undefined && !(checked.described && reach.reach === false) ? { reach: reach.reach } : {}),
          ...(originSession.originSessionId ? { originSessionId: originSession.originSessionId } : {}),
          // The call enters the daemon here: it gets its operation. A producer over HTTP cannot prove a requester, so nothing is reused.
          intake: { operationId: newOperationId() },
        },
        requester,
      )
      json(res, 201, wakeIgnored ? { ...shown(record), wakeIgnored: WAKE_IGNORED } : shown(record))
    } catch (err) {
      json(res, 400, { error: err instanceof Error ? err.message : String(err) })
    }
    return true
  }

  // POST /approvals/:id/decision — the ONE decide route reachable over
  // HTTP, `web_click` only. BOTH gates must pass: an Origin present in
  // `auth.webOrigins`, AND the daemon's bearer token. A null/missing
  // Origin (or one not on the list) always 403s, before the token is even
  // checked — the approval stays pending either way.
  const decisionMatch = path.match(/^\/approvals\/([^/]+)\/decision$/)
  if (decisionMatch && req.method === "POST") {
    const id = decodeURIComponent(decisionMatch[1] ?? "")
    const gate = webClickGate(req, auth)
    if (gate !== undefined) {
      json(res, gate.status, { error: gate.error, message: gate.message })
      return true
    }
    const body = await readJsonBody(req)
    const decision = isJsonRecord(body) ? body.decision : undefined
    if (decision !== "approve" && decision !== "deny") {
      json(res, 400, { error: "invalid_decision", message: 'body.decision must be "approve" or "deny"' })
      return true
    }
    const ipAddress = req.socket.remoteAddress ?? "unknown"
    const userAgentHeader = req.headers["user-agent"]
    const userAgent = typeof userAgentHeader === "string" ? userAgentHeader : "unknown"
    try {
      const record = await engine.decideByChannel(id, decision, WEB_CLICK_CHANNEL, { ipAddress, userAgent, ...reasonEvidence(body, decision) })
      json(res, 200, shown(record))
    } catch (err) {
      if (err instanceof ApprovalError) json(res, errorStatus(err.code), { error: err.code, message: err.message })
      else if (err instanceof ApprovalNotPendingError) json(res, 409, { error: "not_pending", message: err.message })
      else json(res, 400, { error: err instanceof Error ? err.message : String(err) })
    }
    return true
  }

  // POST /approvals/:id/decision/:channel — an adapter channel's decide
  // route. Gated by the registered surface's shared-secret bearer token
  // instead of `web_click`'s Origin+token pair: a webhook callback carries
  // no browser Origin, so the bridge service holding the secret IS the
  // credential. A channel with no registered surface, or one whose surface
  // has no secret, always 403s — same convention as an empty `webOrigins`.
  const adapterDecisionMatch = path.match(/^\/approvals\/([^/]+)\/decision\/([^/]+)$/)
  if (adapterDecisionMatch && req.method === "POST") {
    const id = decodeURIComponent(adapterDecisionMatch[1] ?? "")
    const channel = decodeURIComponent(adapterDecisionMatch[2] ?? "")
    // The terminal is answered by the operator's command only, with the mark that command alone builds: no shared secret opens it, whatever surface says it is that channel.
    if (channel === OPERATOR_TERMINAL_CHANNEL) {
      json(res, 403, { error: "forbidden_channel", message: "this channel is not an adapter's: it is answered by the operator's command" })
      return true
    }
    const surface = (auth.adapterSurfaces ?? []).find(s => s.channel === channel)
    const header = req.headers.authorization
    if (!surface?.secret || header !== `Bearer ${surface.secret}`) {
      json(res, 403, {
        error: "forbidden_channel",
        message: `"${channel}" decisions require that channel's configured shared-secret bearer token.`,
      })
      return true
    }
    const body = await readJsonBody(req)
    const decision = isJsonRecord(body) ? body.decision : undefined
    if (decision !== "approve" && decision !== "deny") {
      json(res, 400, { error: "invalid_decision", message: 'body.decision must be "approve" or "deny"' })
      return true
    }
    const ipAddress = req.socket.remoteAddress ?? "unknown"
    const userAgentHeader = req.headers["user-agent"]
    const userAgent = typeof userAgentHeader === "string" ? userAgentHeader : "unknown"
    try {
      const actorId = await surface.verifyActor?.(body, { approvalId: id, decision })
      if (surface.verifyActor && (typeof actorId !== "string" || !actorId.trim())) {
        json(res, 403, { error: "forbidden_actor" })
        return true
      }
      const record = await engine.decideByChannel(id, decision, channel, {
        ipAddress, userAgent, ...(actorId ? { actorId } : {}), ...reasonEvidence(body, decision),
      })
      json(res, 200, shown(record))
    } catch (err) {
      if (err instanceof ApprovalError) json(res, errorStatus(err.code), { error: err.code, message: err.message })
      else if (err instanceof ApprovalNotPendingError) json(res, 409, { error: "not_pending", message: err.message })
      else json(res, 400, { error: err instanceof Error ? err.message : String(err) })
    }
    return true
  }

  const waitMatch = path.match(/^\/approvals\/([^/]+)\/wait$/)
  if (waitMatch && req.method === "GET") {
    const id = decodeURIComponent(waitMatch[1] ?? "")
    const reqUrl = req.url ?? ""
    const qs = new URLSearchParams(reqUrl.includes("?") ? reqUrl.slice(reqUrl.indexOf("?") + 1) : "")
    const requestedMs = Number(qs.get("timeoutMs") ?? 45_000)
    const timeoutMs = Math.min(Number.isFinite(requestedMs) && requestedMs >= 0 ? requestedMs : 45_000, 45_000)
    const record = await engine.wait(id, timeoutMs)
    if (!record) {
      json(res, 404, { error: "approval_not_found", approvalId: id })
      return true
    }
    json(res, 200, shown(record))
    return true
  }

  const consumeMatch = path.match(/^\/approvals\/([^/]+)\/consume$/)
  if (consumeMatch && req.method === "POST") {
    const id = decodeURIComponent(consumeMatch[1] ?? "")
    const body = await readJsonBody(req)
    if (!isJsonRecord(body) || !("payload" in body)) {
      json(res, 400, { error: "invalid_body", message: "body must include payload" })
      return true
    }
    // The app that opened it with its call token consumes it with a call token: the same app, the same session.
    if (req.headers[APP_CALL_TOKEN_HEADER] !== undefined) return handleAttestedConsume(req, res, id, body.payload, engine)
    if (refusedForApp(id)) return true
    try {
      const record = engine.consume(id, requester, body.payload)
      json(res, 200, shown(record))
    } catch (err) {
      if (err instanceof ApprovalError) json(res, errorStatus(err.code), { error: err.code, message: err.message })
      else json(res, 400, { error: err instanceof Error ? err.message : String(err) })
    }
    return true
  }

  // POST /approvals/:id/cancel — the local operator principal withdraws a
  // pending request: its own, or one a session made (so a stale request can
  // always be cleared). `supersedeBy` and a short `reason` are optional. A
  // request carrying a link-session token is refused before anything else.
  const cancelMatch = path.match(/^\/approvals\/([^/]+)\/cancel$/)
  if (cancelMatch && req.method === "POST") {
    if (auth.presentsLinkSession) {
      json(res, 403, { error: "approval_link_forbidden" })
      return true
    }
    const id = decodeURIComponent(cancelMatch[1] ?? "")
    const body = await readJsonBody(req)
    if (refusedForApp(id)) return true
    const supersedeBy = isJsonRecord(body) && typeof body.supersedeBy === "string" ? body.supersedeBy : undefined
    const reason = isJsonRecord(body) ? body.reason : undefined
    // Measured trimmed, the way the engine stores it.
    if (reason !== undefined && (typeof reason !== "string" || reason.trim().length > APPROVAL_CANCEL_REASON_MAX)) {
      json(res, 400, {
        error: "invalid_reason",
        message: `reason must be a string of at most ${APPROVAL_CANCEL_REASON_MAX} characters`,
      })
      return true
    }
    try {
      const record = await engine.cancel(id, requester, {
        ...(supersedeBy ? { supersedeBy } : {}),
        ...(typeof reason === "string" ? { reason } : {}),
        operatorOverride: true,
      })
      json(res, 200, shown(record))
    } catch (err) {
      if (err instanceof ApprovalError) json(res, errorStatus(err.code), { error: err.code, message: err.message })
      else json(res, 400, { error: err instanceof Error ? err.message : String(err) })
    }
    return true
  }

  const filesMatch = FILES_PATH_RE.exec(path)
  if (filesMatch && req.method === "GET") {
    const id = decodeURIComponent(filesMatch[1] ?? "")
    const record = engine.get(id)
    if (!record) {
      json(res, 404, { error: "approval_not_found", approvalId: id })
      return true
    }
    if (isWithheldFor(record, may)) {
      json(res, 403, { error: "app_isolated", message: "this app is served on its own address; open it there" })
      return true
    }
    await serveApprovalFiles(res, record, filesMatch[2], auth.attachmentDir)
    return true
  }

  const idMatch = path.match(/^\/approvals\/([^/]+)$/)
  if (idMatch && req.method === "GET") {
    const id = decodeURIComponent(idMatch[1] ?? "")
    const record = engine.get(id)
    if (!record) {
      json(res, 404, { error: "approval_not_found", approvalId: id })
      return true
    }
    json(res, 200, shown(record))
    return true
  }

  if (path === "/approvals" || idMatch || decisionMatch || adapterDecisionMatch || waitMatch || consumeMatch || cancelMatch || filesMatch) {
    json(res, 405, { error: "method_not_allowed" })
    return true
  }
  return false
}
