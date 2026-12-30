import { randomBytes } from "node:crypto"
import { type IncomingMessage, type ServerResponse } from "node:http"
import { join } from "node:path"
import { type MessageUrgency } from "../../messaging/session-message.js"
import { mintSentinelId } from "@agentproto/sentinel"
import { deliveryPreferenceFor, singleMatch, type SentinelHandle, type SentinelSpec, type SentinelTarget, type SentinelUntil } from "@agentproto/sentinel"
import { GITHUB_DEFAULT_PR_TYPES } from "@agentproto/sentinel"
import { autoSelectProviderSlug } from "@agentproto/sentinel"
import { explainSentinelRoute, listSentinelRoutes, SENTINEL_ROUTE_SITES, shadowSentinelRoute, type SentinelRouteSite } from "@agentproto/sentinel"
import { parsePrUrl } from "../../review/pr.js"
import { decodeWhsecSecret, encodeWhsecSecret } from "../../webhook-egress/signing.js"
import { cleanTypes, checkWatchTypes, parseListQuery, sentinelListBody, verdictFields, createSentinelWatch, providerRefusal, cancelSentinelWatch, sentinelView, sentinelViewWithDelivery, type SentinelWatchInput } from "@agentproto/sentinel"
import { readJsonBody } from "../http-request-body.js"
import type { SentinelHttpDeps } from "./shared.js"

/**
 * /sentinels routes — create, list, get, and stop sentinels. The daemon-HTTP
 * twin of `sentinel_watch`/`sentinel_list`/`sentinel_unwatch` (a separate CLI
 * invocation has no in-process `SentinelStore` to call directly), sharing the
 * exact same `createSentinelWatch`/`cancelSentinelWatch` logic those MCP
 * tools use. Returns `true` when it handled the request.
 *
 *   GET    /sentinels        → { sentinels, total, endedOmitted, truncated? }
 *                              (?sessionId=&status=&subject=&includeEnded=&limit=)
 *   POST   /sentinels        → SentinelView (creates a new sentinel)
 *   GET    /sentinels/routes → SentinelRoutesListing (read-only, shadow)
 *   GET    /sentinels/routes/explain?subject=&types=&site=&provider=
 *                            → SentinelRouteExplanation
 *   GET    /sentinels/:id    → SentinelView
 *   DELETE /sentinels/:id    → { ok, id }
 */
export async function handleSentinels(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  deps: SentinelHttpDeps,
): Promise<boolean> {
  const json = (status: number, body: unknown): void => {
    res.writeHead(status, { "content-type": "application/json" })
    res.end(JSON.stringify(body))
  }

  if (path === "/sentinels" && req.method === "GET") {
    // Filters (`sessionId`, `status`, `subject`, `includeEnded`, `limit`): the same
    // selection as `sentinel_list`. Without any, ended records are left out and
    // the list is cut at 50, newest first; `total`, `endedOmitted` and
    // `truncated` say what was left out.
    const parsed = parseListQuery(new URL(req.url ?? "/", "http://localhost").searchParams)
    if ("error" in parsed) {
      json(400, { error: "invalid_query", message: parsed.error })
      return true
    }
    json(200, sentinelListBody(deps.store.list(), parsed.query, deps.deliveryStatus))
    return true
  }

  if (path === "/sentinels" && req.method === "POST") {
    const body = await readJsonBody(req)
    if (!body || typeof body !== "object") {
      json(400, { error: "invalid_body" })
      return true
    }
    const b = body as Record<string, unknown>
    const until = b.until === "subject_terminal" || b.until === "never" ? b.until : undefined

    // Webhook-target branch (W-B): `target:{kind:"webhook", url, secret?}`
    // rides directly alongside the subject/prUrl sugar. The raw secret
    // never lands in the persisted spec — the store denatures it into its
    // secret sidecar (secretRef) and the response is always a REDACTED
    // sentinelView ({url, hasSecret:true, secretRedacted:true}).
    const target = b.target as { kind?: string; url?: string; secret?: string } | undefined
    if (target?.kind === "webhook") {
      await handleWebhookTargetSentinel(json, until, target, b, deps)
      return true
    }
    const input: SentinelWatchInput = {
      ...(typeof b.subject === "string" ? { subject: b.subject } : {}),
      ...(typeof b.prUrl === "string" ? { prUrl: b.prUrl } : {}),
      ...(typeof b.sessionId === "string" ? { sessionId: b.sessionId } : {}),
      ...(Array.isArray(b.types) ? { types: b.types.filter((t): t is string => typeof t === "string") } : {}),
      ...(typeof b.urgency === "string" ? { urgency: b.urgency as MessageUrgency } : {}),
      ...(until ? { until } : {}),
      ...(typeof b.batchMs === "number" ? { batchMs: b.batchMs } : {}),
      ...(typeof b.provider === "string" ? { provider: b.provider } : {}),
      ...(typeof b.expiresAt === "string" ? { expiresAt: b.expiresAt } : {}),
    }
    const result = await createSentinelWatch(
      {
        store: deps.store,
        resolveProvider: deps.resolveProvider,
        isSessionAlive: deps.isSessionAlive,
        ...(deps.activeIntervalMs !== undefined ? { activeIntervalMs: deps.activeIntervalMs } : {}),
        ...(deps.routing ? { routing: deps.routing, site: "http" as const } : {}),
      },
      input,
    )
    if (!result.ok) {
      json(400, { error: result.error, message: result.message })
      return true
    }
    json(201, {
      ...sentinelView(result.sentinel),
      ...(result.emits ? { emits: result.emits } : {}),
      ...(result.neverSent && result.neverSent.length > 0 ? { neverSent: result.neverSent } : {}),
    })
    return true
  }

  // Read-only routing surfaces (`agentproto sentinel routes`). Matched before
  // `/sentinels/:id` so "routes" is never read as a sentinel id.
  if ((path === "/sentinels/routes" || path === "/sentinels/routes/explain") && req.method === "GET") {
    const config = deps.routing ? await deps.routing.config() : { routes: [] }
    if (path === "/sentinels/routes") {
      json(
        200,
        await listSentinelRoutes({
          resolveProvider: deps.resolveProvider,
          routes: config.routes,
          ...(config.warnings ? { parseWarnings: config.warnings } : {}),
          ...(config.mode ? { configuredMode: config.mode } : {}),
        }),
      )
      return true
    }
    const q = new URL(req.url ?? "/", "http://localhost").searchParams
    const subject = q.get("subject")
    if (!subject) {
      json(400, { error: "missing_subject", message: "provide ?subject=" })
      return true
    }
    const site = q.get("site") ?? "watch"
    if (!(SENTINEL_ROUTE_SITES as readonly string[]).includes(site)) {
      json(400, { error: "invalid_site", message: `site must be one of ${SENTINEL_ROUTE_SITES.join(", ")}` })
      return true
    }
    const types = q.get("types")?.split(",").map(t => t.trim()).filter(Boolean)
    const provider = q.get("provider")
    json(
      200,
      await explainSentinelRoute(
        {
          subject,
          site: site as SentinelRouteSite,
          ...(types && types.length > 0 ? { types } : {}),
          ...(provider ? { provider } : {}),
        },
        { resolveProvider: deps.resolveProvider, routes: config.routes, ...(deps.publicUrl ? { publicUrl: deps.publicUrl } : {}) },
      ),
    )
    return true
  }

  const sentinelMatch = path.match(/^\/sentinels\/([^/]+)$/)
  if (!sentinelMatch) return false
  const id = decodeURIComponent(sentinelMatch[1] ?? "")

  if (req.method === "GET") {
    const sentinel = deps.store.get(id)
    if (!sentinel) {
      json(404, { error: "sentinel_not_found", id })
      return true
    }
    json(200, sentinelView(sentinel))
    return true
  }

  if (req.method === "DELETE") {
    const removed = await cancelSentinelWatch(
      { store: deps.store, resolveProvider: deps.resolveProvider, ...(deps.tombstones ? { tombstones: deps.tombstones } : {}) },
      id,
    )
    if (!removed) {
      json(404, { error: "sentinel_not_found", id })
      return true
    }
    json(200, { ok: true, id })
    return true
  }

  return false
}

/**
 * POST /sentinels `target:{kind:"webhook"}` branch (W-B). Same validation
 * style as `createSentinelWatch`: subject (or prUrl sugar), types, until
 * (`subject_terminal` | `never` | an `untilMs` epoch-ms → `until:{kind:"at"}`),
 * optional explicit `provider` (else auto-select), the callback `url` and an
 * optional `secret` (`whsec_…`; a fresh one is minted when omitted). The
 * store denatures the secret into its sidecar at create — the response is
 * always a REDACTED sentinelView; the raw secret is never echoed.
 */
async function handleWebhookTargetSentinel(
  json: (status: number, body: unknown) => void,
  untilWire: string | undefined,
  target: { url?: string; secret?: string },
  b: Record<string, unknown>,
  deps: SentinelHttpDeps,
): Promise<void> {
  let subject: string
  let types = Array.isArray(b.types) ? cleanTypes(b.types.filter((f): f is string => typeof f === "string")) : undefined
  // Only what the caller wrote can be refused; the `prUrl` default set is only reported.
  const explicitTypes = types
  if (typeof b.subject === "string" && b.subject.length > 0) {
    subject = b.subject
  } else if (typeof b.prUrl === "string") {
    const parsed = parsePrUrl(b.prUrl)
    if (!parsed) {
      json(400, { error: "invalid_pr_url", message: `could not parse a github.com PR URL from "${b.prUrl}"` })
      return
    }
    subject = `github:${parsed.repo}#${parsed.number}`
    if (!types) types = [...GITHUB_DEFAULT_PR_TYPES]
  } else {
    json(400, { error: "missing_subject", message: "provide either `subject` or `prUrl`" })
    return
  }

  let until: SentinelUntil
  {
    const untilMs = typeof b.untilMs === "number" && Number.isFinite(b.untilMs) ? b.untilMs : undefined
    if (untilWire === "subject_terminal") until = { kind: "subject_terminal" }
    else if (untilMs !== undefined && untilMs > 0) until = { kind: "at", ms: untilMs }
    else until = { kind: "never" }
  }

  const url = target.url
  if (typeof url !== "string" || !/^https:\/\//.test(url)) {
    json(400, { error: "invalid_webhook_url", message: "target.url must be an https:// callback URL" })
    return
  }
  let secret: string
  if (typeof target.secret === "string" && decodeWhsecSecret(target.secret)) {
    secret = target.secret
  } else if (target.secret !== undefined) {
    json(400, {
      error: "invalid_webhook_secret",
      message: "target.secret must be whsec_... whose base64 decodes to 24..64 bytes",
    })
    return
  } else {
    secret = encodeWhsecSecret(randomBytes(32))
  }

  const providerSlug =
    typeof b.provider === "string" && b.provider.length > 0
      ? b.provider
      : await autoSelectProviderSlug({ resolveProvider: deps.resolveProvider })
  const provider = await deps.resolveProvider(providerSlug)
  if (!provider) {
    json(400, { error: "unknown_provider", message: `provider "${providerSlug}" is not available` })
    return
  }

  // Same type check as `createSentinelWatch`: refuse a name nothing sends.
  const verdict = await checkWatchTypes(deps.resolveProvider, provider, providerSlug, subject, explicitTypes, types)
  if (verdict.refusal) {
    json(400, { error: verdict.refusal.error, message: verdict.refusal.message })
    return
  }

  const notReady = await providerRefusal(provider, providerSlug)
  if (notReady) {
    json(400, notReady)
    return
  }

  // Shadow only: decide, log, stamp. `providerSlug` above stays the one used.
  const route = deps.routing
    ? await shadowSentinelRoute(
        deps.routing,
        deps.resolveProvider,
        {
          subject,
          site: "http",
          targetKind: "webhook",
          ...(types ? { types } : {}),
          ...(typeof b.provider === "string" && b.provider.length > 0 ? { provider: b.provider } : {}),
        },
        providerSlug,
      )
    : undefined

  const spec: SentinelSpec = {
    match: singleMatch(subject, types),
    until,
    // Raw secret material never lands in the persisted spec — the store's
    // create path denatures it into the sidecar row under a `secretRef`.
    target: { kind: "webhook", url, secret } as SentinelTarget,
    provider: providerSlug,
  }

  // Minted before `create` so a provider that stamps the id remotely
  // (agentpush's consumerRef) names the same sentinel the store records —
  // same discipline as `createSentinelWatch`.
  const id = mintSentinelId()
  let handle: SentinelHandle
  try {
    handle = await provider.create(spec, deliveryPreferenceFor(provider, deps.activeIntervalMs ?? 15_000), { sentinelId: id })
  } catch (err) {
    json(400, {
      error: "provider_create_failed",
      message: err instanceof Error ? err.message : String(err),
    })
    return
  }

  try {
    const sentinel = deps.store.create({
      id,
      spec,
      provider: providerSlug,
      handle,
      ...(typeof b.expiresAt === "string" ? { expiresAt: b.expiresAt } : {}),
      ...(route ? { route } : {}),
    })
    json(201, { ...sentinelView(sentinel), ...verdictFields(verdict) })
  } catch (err) {
    // The provider-side watch exists but the record was refused — cancel to
    // avoid an orphaned remote monitor.
    try {
      await provider.cancel(handle)
    } catch {
      // best-effort — same tradeoff as `cancelSentinelWatch`
    }
    json(400, { error: "create_failed", message: err instanceof Error ? err.message : String(err) })
  }
}
