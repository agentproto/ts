import { isSameApp } from "@agentproto/apps"
import type { LinkRouteNote } from "../../apps/install/owner-opens.js"
import { markRefusedByRule } from "../../apps/cross-app-count.js"
import { resolveExposedToolsMode } from "../../tools/exposed-tools-policy.js"
import { type IncomingMessage, type ServerResponse } from "node:http"
import { join } from "node:path"
import type { AppRegistry, InstalledApp } from "../../apps/registry.js"
import { appRunProblem, performAppToolCall, performBuiltinPanelToolCall, performExposedToolCall, type AppToolCallDeps } from "../../apps/tools.js"
import { asAppCall } from "../../operator-proof/app-call.js"
import { holdCrossAppApproval } from "../../apps/cross-app/approval.js"
import { handleModuleRoleCall } from "./module-role-call.js"
import type { WorkflowRunner } from "../../orchestration/workflow-runner.js"
import { errorResult } from "../../apps/install/tool-result.js"
import { authorizeAppLink, type AuthorizeAppLinkInput } from "../../apps/link-auth.js"
import { verifyAppLinkToken } from "../../apps/link-token.js"
import { pageSessionBinding } from "../../approvals/page-session-binding.js"
import { linkCapabilities, type LinkApprovalFacts } from "../../apps/owner-opening/capabilities.js"
import { currentApprovalPageApp } from "../../apps/link-gate.js"
import { verifyAppLinkSessionToken } from "../../apps/link-token.js"
import { TELEGRAM_PROVIDER } from "../../messaging/telegram-channel-adapter.js"
import type { TelegramBotCredsStore } from "../../messaging/telegram-bot-creds.js"
import { resolveBuiltinPanelUi } from "../../apps/builtin-apps.js"
import type { AgentAdapterResolver } from "../http-adapter-types.js"
import { requestHttpBaseUrl } from "../http-app-ui.js"
import { readJsonBody } from "../http-request-body.js"
import { handleAppPageAuth, type AppPageAuthDeps } from "./app-page-auth.js"
import { namesNoSession } from "../../apps/page-only/index.js"
import { operatorProofMissing } from "../edge.js"
import { journalCrossAppCall } from "../../apps/cross-app/journal.js"
import { APP_OPERATOR_HEADER } from "../../apps/app-operator.js"
import { fingerprintOf, MAX_REQUEST_ID_LENGTH, parseRequestId, toolCallDedupe } from "../tool-call-dedupe/store.js"
import { crossAppCallRefusal, type CrossAppCall } from "./cross-app-call.js"

export { crossAppCallRoute } from "./cross-app-call.js"
export { handleSetupFieldRoute } from "./setup-field/route.js"

/** An app served on its own origin, called with no `Origin`: only a proven operator may. */
function refuseNoProof(res: ServerResponse): void {
  res.writeHead(403, { "content-type": "application/json", "cache-control": "no-store" })
  res.end(JSON.stringify({ error: "operator_proof_required", message: "this call needs an operator's proof" }))
}

/** `POST /apps/:appId/tool-call` `{ tool, args? }` — the REST twin of the
 *  MCP `app_tool_call` gateway. When `appId` resolves to an installed app,
 *  shares its exact allowlist + dispatch via `performAppToolCall`; when it
 *  doesn't, falls back to `performBuiltinPanelToolCall` gated by that
 *  builtin panel's OWN declared `ui.tools` (`resolveBuiltinPanelUi`,
 *  builtin-apps.ts is the SERVER-side source of that allowlist — nothing
 *  the client sends is trusted for it). Replies 200 with the MCP result
 *  envelope (isError ones included — a postMessage host's `tools/call`
 *  reply RESOLVES with those, so the REST bridge must too); only a
 *  malformed body is a 400.
 *
 *  The bundled UIs address the daemon-level gateway through their bridge
 *  (`callTool("app_tool_call", { appId, tool, args })` — see media-viewer's
 *  `callApp`), so that meta-call is unwrapped here: the inner tool runs
 *  against THIS route's app, and an inner appId naming a different app is
 *  refused rather than silently re-scoped. A meta-call nested inside a
 *  meta-call is refused at this unwrap step, before any dispatch, so a
 *  request scoped to one app can never reach another app's tools. */
export async function handleAppUiToolCall(
  req: IncomingMessage,
  res: ServerResponse,
  appId: string,
  appRegistry: AppRegistry,
  deps: AppToolCallDeps,
  /** Claims from a verified AIP-53 link-SESSION token scoped to THIS
   *  appId (`appLinkToolCallAuth`), when the request carried one. See
   *  `performAppToolCall`'s same parameter. */
  linkClaims?: Readonly<Record<string, string>>,
  anonymousOperator?: "read" | "refuse",
  /** The caller is a paired device (a verified device token, `deviceToolCallAuth`). A device reaches the
   *  `ui.tools` of the apps of its access (plus the discovery listings) and nothing else: the `exposes.tools` branch, which serves tools to
   *  OTHER apps and agents, is not opened for it, whatever `defaults.apps.exposedTools` says. Traffic of a tunnel pairing reaches the daemon with the daemon token, not a
   *  device token, so it is not a device call and is not concerned. */
  deviceCall?: boolean,
  /** Set when the page named another app (`?crossApp=`): `appId` is then the
   *  TARGET, and every gate above was evaluated for it. */
  crossCall?: CrossAppCall,
  /** The daemon's workflow runner: a role call to a workflow role starts the module's workflow with it. */
  workflowRunner?: WorkflowRunner,
): Promise<void> {
  const body = (await readJsonBody(req)) as { tool?: unknown; args?: unknown; moduleRole?: unknown } | null
  if (operatorProofMissing(req)) return refuseNoProof(res)
  if (body !== null && body.moduleRole !== undefined) {
    return handleModuleRoleCall(req, res, { hostId: appId, body, appRegistry, deps, workflowRunner, linkClaims, anonymousOperator, deviceCall, crossCall })
  }
  const badRequest = (message: string): void => {
    res.writeHead(400, { "content-type": "application/json" })
    res.end(JSON.stringify({ error: "bad_request", message }))
  }
  if (!body || typeof body.tool !== "string") {
    badRequest('body must be `{ "tool": string, "args"?: object }`.')
    return
  }
  if (crossCall) {
    const refusal = crossAppCallRefusal(appRegistry, crossCall, body.tool, deps.approvals !== undefined)
    if (refusal) {
      markRefusedByRule(res)
      res.writeHead(403, { "content-type": "application/json", "cache-control": "no-store" })
      res.end(JSON.stringify({ error: "cross_app_refused", code: refusal.code, message: `cross-app call refused: ${refusal.message}` }))
      return
    }
  }
  let tool = body.tool
  let args =
    body.args && typeof body.args === "object" && !Array.isArray(body.args)
      ? (body.args as Record<string, unknown>)
      : {}
  if (tool === "app_tool_call") {
    const inner = args as { appId?: unknown; tool?: unknown; args?: unknown }
    if (typeof inner.tool !== "string") {
      badRequest('an "app_tool_call" meta-call needs `args.tool` (string).')
      return
    }
    if (typeof inner.appId === "string" && !isSameApp(inner.appId, appId)) {
      badRequest(
        `an "app_tool_call" meta-call must target this route's app ("${appId}"), got "${inner.appId}".`,
      )
      return
    }
    if (inner.tool === "app_tool_call") {
      badRequest('an "app_tool_call" meta-call cannot wrap another "app_tool_call".')
      return
    }
    tool = inner.tool
    args =
      inner.args && typeof inner.args === "object" && !Array.isArray(inner.args)
        ? (inner.args as Record<string, unknown>)
        : {}
  }
  const installed = appRegistry.getApp(appId)
  if (anonymousOperator === "refuse" ||
      (anonymousOperator === "read" && !installed?.exposes?.tools?.some(entry => entry.id === tool && entry.access === "read"))) {
    if (crossCall) journalCrossAppCall({ originRouteApp: crossCall.originAppId, targetApp: appId, tool, result: "refused:app_operator_required" })
    res.writeHead(403, { "content-type": "application/json", "cache-control": "no-store" })
    res.end(JSON.stringify({ error: "app_operator_required" }))
    return
  }
  // A page-minted id for this one call (not an argument of the tool). Absent: the call is not deduped.
  const requestId = parseRequestId((body as { requestId?: unknown }).requestId)
  if (requestId === null) {
    badRequest(`"requestId" must be a string of 1 to ${MAX_REQUEST_ID_LENGTH} characters from A-Z a-z 0-9 _ . : -.`)
    return
  }
  // A paired device never reaches `exposes.tools`: the mode is removed here, not only left unset, because a host can
  // supply one through `appToolCallDeps`.
  // Only the page's own route, with no session named or proved, may call a tool the app reserves to its page.
  const pageCall = deps.caller === undefined && !deviceCall && !crossCall && linkClaims === undefined && anonymousOperator === undefined && namesNoSession(req)
  const execute = async (signal: AbortSignal): Promise<{ status: number; body: unknown }> => {
    const callDeps = { ...deps, signal }
    // Set here or absent: a value a host supplied in `deps` never opens a page-only tool.
    if (pageCall) callDeps.pageCall = true
    else delete callDeps.pageCall
    if (deviceCall) delete callDeps.exposedToolsMode
    // A cross-app `approve` tool runs only after a person approved this call: the host keeps the request (cross-app/approval.ts).
    const approveEntry = crossCall && deps.approvals ? installed?.exposes?.tools?.find(t => t.id === tool && t.access === "approve") : undefined
    if (approveEntry && installed && deps.approvals) {
      const problem = await appRunProblem(appRegistry, installed)
      const refused = problem?.message ?? await holdCrossAppApproval(deps.approvals, { originApp: crossCall!.originAppId, targetApp: appId, entry: approveEntry, args, signal, ...(deps.approvalTimeoutMs !== undefined ? { timeoutMs: deps.approvalTimeoutMs } : {}) })
      if (crossCall) journalCrossAppCall({ originRouteApp: crossCall.originAppId, targetApp: appId, tool, result: refused === undefined ? "approved" : "refused:approval" })
      if (refused !== undefined) return { status: 200, body: errorResult(`app_tool_call: tool "${tool}" of app "${appId}": ${refused}`) }
    }
    const result = approveEntry && installed
      ? await asAppCall(() => performExposedToolCall(appRegistry, { appId, id: tool, args }, callDeps, { yesGiven: true }))
      : installed?.ui || (installed?.exposes?.tools?.length ?? 0) > 0
      ? await performAppToolCall(
          appRegistry,
          { appId, tool, args },
          { ...callDeps, ...(deviceCall ? {} : { exposedToolsMode: await resolveExposedToolsMode() }) },
          linkClaims,
        )
      : await performBuiltinPanelToolCall(
          resolveBuiltinPanelUi(appId, requestHttpBaseUrl(req))?.tools,
          { appId, tool, args },
          callDeps,
          linkClaims,
          appRegistry,
        )
    if (crossCall) {
      journalCrossAppCall({
        originRouteApp: crossCall.originAppId,
        targetApp: appId,
        tool,
        result: (result as { isError?: boolean }).isError === true ? "error" : "ok",
      })
    }
    return { status: 200, body: result }
  }
  const clientGone = new AbortController()
  const onClose = () => { if (!res.writableEnded) clientGone.abort() }
  res.once("close", onClose)
  if (res.destroyed) clientGone.abort()
  try {
    if (requestId !== undefined) {
      // Who is asking: everything that proves it, so one caller's id never answers another caller.
      const scope = JSON.stringify([
        appId, crossCall?.originAppId ?? null, deps.caller?.sessionId ?? null, linkClaims ?? null, deviceCall === true, anonymousOperator ?? null,
        req.headers.authorization ?? null, req.headers.cookie ?? null, req.headers[APP_OPERATOR_HEADER] ?? null, req.url ?? null,
      ])
      const outcome = await toolCallDedupe().run(
        scope, requestId, fingerprintOf(tool, args, crossCall?.originAppId ?? null), clientGone.signal,
        async signal => {
          const out = await execute(signal)
          return { status: out.status, body: JSON.stringify(out.body) }
        },
      )
      if (clientGone.signal.aborted) return
      if (outcome.kind === "conflict") {
        res.writeHead(409, { "content-type": "application/json", "cache-control": "no-store" })
        res.end(JSON.stringify({ error: "request_id_reused", message: "this requestId was already used for a different call; nothing was run." }))
        return
      }
      res.writeHead(outcome.reply.status, { "content-type": "application/json" })
      res.end(outcome.reply.body)
      return
    }
    const out = await execute(clientGone.signal)
    if (clientGone.signal.aborted) return
    res.writeHead(out.status, { "content-type": "application/json" })
    res.end(JSON.stringify(out.body))
  } finally {
    res.removeListener("close", onClose)
  }
}

/** `POST /apps/:appId/link-auth` `{ linkToken, initData }` — exchange an
 *  AIP-53 Telegram-gated link token for a short-lived link-SESSION token,
 *  via `app-link-auth.ts`'s `authorizeAppLink`. The opener has nothing but
 *  the link at this point (no bearer, no prior daemon credential): this
 *  route's own auth IS the link token + the Telegram Mini App `initData`
 *  it carries, verified inside `authorizeAppLink` against the daemon's
 *  stored bot token — never the daemon bearer. Replies 200 with
 *  `{ ok: true, token, exp, appId, sessionId?, claims }` on success (`claims`
 *  is the link's non-reserved claims; `sessionId` only when the link has
 *  one); 400/401/403
 *  with `{ ok: false, error }` otherwise. 501 when no `telegramCreds` store
 *  was wired (mirrors `appToolCallDeps`'s "not enabled" posture). */
export async function handleAppLinkAuth(
  req: IncomingMessage,
  res: ServerResponse,
  appId: string,
  telegramCreds: TelegramBotCredsStore | undefined,
  keyPath?: string,
  useProof?: AuthorizeAppLinkInput["useProof"],
  registry?: AppRegistry,
  approvals?: Omit<LinkApprovalFacts, "pageApp">,
  /** Set only when the host says the approval page decides: the exchange is then bound to the request and the act the
   *  page displayed, before a session token is minted. Absent: this exchange is exactly what it was. */
  pageDecides?: {
    /** The request as the daemon holds it, or undefined when it does not. */
    read: (approvalId: string) => { id: string; payloadHash?: string } | undefined
    /** The page's own door, when the host opens it: the body of a card's page, with no link token. */
    pageAuth?: AppPageAuthDeps
  },
): Promise<void> {
  const json = (status: number, body: unknown): void => {
    res.writeHead(status, { "content-type": "application/json" })
    res.end(JSON.stringify(body))
  }
  if (!telegramCreds) {
    json(501, { ok: false, error: "link-auth is not enabled on this daemon (no Telegram bot credential store wired)." })
    return
  }
  const body = (await readJsonBody(req)) as
    | { linkToken?: unknown; initData?: unknown; approvalId?: unknown; viewedPayloadHash?: unknown }
    | null
  if (operatorProofMissing(req)) return refuseNoProof(res)
  // Two forms, one door: a page opened from a card has no link token, only its own proof and the request it names. Which form a
  // body is, is all this route decides; what happens then lives in `app-page-auth.ts`.
  const pageShaped = body !== null && typeof body === "object" && ("approvalId" in body || "viewedPayloadHash" in body)
  if (pageDecides?.pageAuth !== undefined && pageShaped) return handleAppPageAuth(res, body, appId, pageDecides.pageAuth)
  if (!body || typeof body.linkToken !== "string" || typeof body.initData !== "string") {
    json(400, { ok: false, error: 'body must be `{ "linkToken": string, "initData": string }`.' })
    return
  }
  // A page decides what it displayed: the request its link names, and the act it showed. Asked before a token exists, so a
  // refusal leaves no session behind.
  let extraClaims: Record<string, string> | undefined
  if (pageDecides) {
    const verifiedLink = verifyAppLinkToken(body.linkToken, keyPath)
    if (!verifiedLink.ok) {
      json(401, { ok: false, error: `invalid link token: ${verifiedLink.error}` })
      return
    }
    const claimed = verifiedLink.payload.claims.approvalId
    // A link about something else than an approval is none of this page's business.
    const binding = claimed === undefined ? undefined : pageSessionBinding({
      claimedApprovalId: claimed,
      askedApprovalId: typeof body.approvalId === "string" ? body.approvalId : undefined,
      viewedPayloadHash: typeof body.viewedPayloadHash === "string" ? body.viewedPayloadHash : undefined,
      approval: claimed === undefined ? undefined : pageDecides.read(claimed),
    })
    if (binding && !binding.ok) {
      json(403, { ok: false, error: binding.reason })
      return
    }
    extraClaims = binding?.ok ? binding.claims : undefined
  }
  const result = await authorizeAppLink({
    linkToken: body.linkToken,
    initData: body.initData,
    telegramCreds,
    routeAppId: appId,
    ...(registry ? { registry } : {}),
    ...(keyPath ? { keyPath } : {}),
    ...(useProof ? { useProof } : {}),
    ...(extraClaims ? { extraClaims } : {}),
    ...(req.socket.remoteAddress ? { ip: req.socket.remoteAddress } : {}),
    ...(typeof req.headers["user-agent"] === "string" ? { userAgent: req.headers["user-agent"] } : {}),
  })
  if (!result.ok) {
    json(result.status, { ok: false, error: result.error })
    return
  }
  // Display information for the page: an answer that carries a token never fails for it.
  const verifiedSession = verifyAppLinkSessionToken(result.sessionToken, keyPath)
  const capabilities = verifiedSession.ok
    ? await (async () => linkCapabilities({
        app: registry?.getApp(appId), appId, tokenAppId: result.appId, channel: TELEGRAM_PROVIDER, claims: verifiedSession.payload.claims,
        ...(approvals ? { approvals: { ...approvals, pageApp: await currentApprovalPageApp() } } : {}),
      }))().catch(() => undefined)
    : undefined
  json(200, {
    ...(capabilities ? { capabilities } : {}),
    ok: true,
    token: result.sessionToken,
    exp: result.exp,
    appId: result.appId,
    ...(result.sessionId ? { sessionId: result.sessionId } : {}),
    claims: result.claims,
  })
}

export async function handleApps(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  appRegistry: AppRegistry,
  performInstall: (
    dir: string,
    appRegistry: AppRegistry,
    listRegisteredToolIds: () => Promise<string[]>,
    resolveAgentAdapter?: AgentAdapterResolver,
    opts?: { dataDir?: string },
  ) => Promise<({ ok: true; record: InstalledApp } & LinkRouteNote) | { ok: false; error: string }>,
  listRegisteredToolIds: () => Promise<string[]>,
  resolveAgentAdapter?: AgentAdapterResolver,
): Promise<boolean> {
  const method = req.method ?? "GET"

  const applyMatch = path.match(/^\/apps\/([^/]+)\/apply$/)
  if (applyMatch && method === "POST") {
    const appId = decodeURIComponent(applyMatch[1]!)
    const body = (await readJsonBody(req)) as { scopeId?: string; dir?: string; dataDir?: string } | null
    const scopeId = body?.scopeId ?? "root"

    let installed = appRegistry.getApp(appId)
    let linkRouteAdded: LinkRouteNote["linkRouteAdded"]
    if (!installed && body?.dir) {
      const installResult = await performInstall(body.dir, appRegistry, listRegisteredToolIds, resolveAgentAdapter, {
        ...(body.dataDir !== undefined ? { dataDir: body.dataDir } : {}),
      })
      if (!installResult.ok) {
        res.writeHead(400, { "content-type": "application/json" })
        res.end(JSON.stringify({ error: installResult.error }))
        return true
      }
      installed = installResult.record
      linkRouteAdded = installResult.linkRouteAdded
    }

    if (!installed) {
      res.writeHead(400, { "content-type": "application/json" })
      res.end(
        JSON.stringify({
          error: `app "${appId}" is not installed. Either call app_install first or provide a 'dir' parameter.`,
        }),
      )
      return true
    }

    if (installed.requires && installed.requires.length > 0) {
      const applied = appRegistry.listApplied(scopeId)
      const appliedIds = new Set(applied.map(m => m.appId))
      const missing = installed.requires.filter(reqId => !appliedIds.has(reqId))
      if (missing.length > 0) {
        res.writeHead(400, { "content-type": "application/json" })
        res.end(
          JSON.stringify({
            error: `app "${appId}" requires the following apps to be applied to scope "${scopeId}" first: ${missing.join(", ")}`,
          }),
        )
        return true
      }
    }

    const mount = appRegistry.applyApp({ scopeId, appId })
    res.writeHead(200, { "content-type": "application/json" })
    res.end(
      JSON.stringify({
        scopeId: mount.scopeId,
        appId: mount.appId,
        appliedAt: mount.appliedAt,
        ...(linkRouteAdded !== undefined ? { linkRouteAdded } : {}),
        agents: installed.agents,
        workflows: installed.workflows,
        unvalidatedAgentTools: installed.unvalidatedAgentTools,
      }),
    )
    return true
  }

  if (applyMatch && method === "DELETE") {
    const appId = decodeURIComponent(applyMatch[1]!)
    const body = (await readJsonBody(req)) as { scopeId?: string } | null
    const url = new URL(req.url ?? "", `http://${req.headers.host}`)
    const scopeId = body?.scopeId ?? url.searchParams.get("scopeId") ?? "root"

    const applied = appRegistry.listApplied(scopeId)
    const dependents: string[] = []
    for (const mount of applied) {
      if (mount.appId === appId) continue
      const app = appRegistry.getApp(mount.appId)
      if (app?.requires?.includes(appId)) {
        dependents.push(mount.appId)
      }
    }

    if (dependents.length > 0) {
      res.writeHead(400, { "content-type": "application/json" })
      res.end(
        JSON.stringify({
          error: `cannot unapply app "${appId}" from scope "${scopeId}" — the following apps in this scope require it: ${dependents.join(", ")}`,
        }),
      )
      return true
    }

    const removed = appRegistry.unapplyApp({ scopeId, appId })
    if (!removed) {
      res.writeHead(404, { "content-type": "application/json" })
      res.end(JSON.stringify({ error: `app "${appId}" is not applied to scope "${scopeId}".` }))
      return true
    }

    res.writeHead(200, { "content-type": "application/json" })
    res.end(JSON.stringify({ scopeId: removed.scopeId, appId: removed.appId, appliedAt: removed.appliedAt }))
    return true
  }

  const scopesMatch = path.match(/^\/scopes\/([^/]+)\/apps$/)
  if (scopesMatch && method === "GET") {
    const scopeId = decodeURIComponent(scopesMatch[1]!)
    const mounts = appRegistry.listApplied(scopeId)
    const result = mounts.map(mount => {
      const app = appRegistry.getApp(mount.appId)
      return {
        scopeId: mount.scopeId,
        appId: mount.appId,
        appliedAt: mount.appliedAt,
        ...(app
          ? {
              agents: app.agents,
              workflows: app.workflows,
              unvalidatedAgentTools: app.unvalidatedAgentTools,
            }
          : {}),
      }
    })
    res.writeHead(200, { "content-type": "application/json" })
    res.end(JSON.stringify(result))
    return true
  }

  return false
}
