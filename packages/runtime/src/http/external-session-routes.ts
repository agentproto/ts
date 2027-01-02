/**
 * External-session HTTP routes: `POST /sessions/:id/touch` and
 * `POST /sessions/:id/opened-prs`. Extracted verbatim out of `http-server.ts`
 * (frozen at its baseline line count) — the touch handler moved here
 * unchanged, the opened-prs handler is new.
 *
 * Both routes register or enrich a `kind: "external"` row — a session the
 * daemon did NOT spawn (a Claude Desktop chat, a plain `claude` CLI) — and
 * both honour the same claim-trust rule: the request must come from a true
 * loopback socket or carry the daemon bearer (`externalClaimTrustedFor`,
 * absent ⇒ every claim is refused).
 */
import type { IncomingMessage } from "node:http"
import type { SessionsRegistry } from "../sessions/registry-interface.js"
import { isReservedCallerName } from "./caller-claims.js"

const SESSION_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/
const HOST_RE = /^[A-Za-z0-9._-]{1,64}$/
const ENTRYPOINT_RE = /^[A-Za-z0-9._-]{1,64}$/
const PERMISSION_MODE_RE = /^[A-Za-z0-9_-]{1,32}$/
const GITHUB_PR_URL_RE = /^https:\/\/github\.com\/[^/\s]+\/[^/\s]+\/pull\/\d+$/

export interface ExternalSessionRouteDeps {
  req: IncomingMessage
  path: string
  registry: SessionsRegistry
  json: (status: number, body: unknown) => void
  readJsonBody: (req: IncomingMessage) => Promise<unknown>
  decodePathId: (rawId: string) => string | undefined
  externalClaimTrustedFor?: (req: IncomingMessage) => boolean
}

/** The two external-session POST routes. Returns false when the path/method
 *  is neither, so the caller falls through to the rest of the router. */
export async function handleExternalSessionRoutes(deps: ExternalSessionRouteDeps): Promise<boolean> {
  const { req, path, registry, json, readJsonBody, decodePathId, externalClaimTrustedFor } = deps

  const sessionMatch = path.match(/^\/sessions\/([^/]+)\/touch$/) ?? path.match(/^\/sessions\/([^/]+)\/opened-prs$/)
  if (!sessionMatch || req.method !== "POST") return false
  const openedPrs = path.endsWith("/opened-prs")
  const id = decodePathId(sessionMatch[1] ?? "")
  if (!id) return true
  if (!SESSION_ID_RE.test(id)) {
    json(400, { error: "invalid_session_id", id })
    return true
  }
  // `owner-opening:<account>` and `app-link:<account>` are the identities the
  // daemon derives for itself (`caller-claims.ts`), and the request prelude
  // already refuses them as a caller claim. A row registered under one of them
  // would dress a caller's own session in the owner's name, so the id is
  // refused here too, for both routes and before the claim-trust check: the
  // name is not a session to trust, it is one the daemon alone mints.
  if (isReservedCallerName(id)) {
    json(403, { error: "identity_reserved", message: "this caller name is reserved to the daemon" })
    return true
  }
  if (!externalClaimTrustedFor?.(req)) {
    json(403, { error: "forbidden_external_claim" })
    return true
  }
  const b = ((await readJsonBody(req)) ?? {}) as Record<string, unknown>

  if (!openedPrs) {
    // POST /sessions/:id/touch — register or refresh an `external` row
    // before it reads its inbox. Body
    // `{ host, name?, hostSessionId?, entrypoint?, cwd?, permissionMode? }`.
    const host = typeof b.host === "string" && HOST_RE.test(b.host) ? b.host : undefined
    if (!host) {
      json(400, { error: "host_required", message: "host must match [A-Za-z0-9._-]{1,64}" })
      return true
    }
    const desc = registry.touchExternal({
      id,
      host,
      ...(typeof b.name === "string" ? { name: b.name } : {}),
      ...(typeof b.cwd === "string" ? { cwd: b.cwd } : {}),
      ...(typeof b.hostSessionId === "string" ? { hostSessionId: b.hostSessionId } : {}),
      ...(typeof b.entrypoint === "string" && ENTRYPOINT_RE.test(b.entrypoint) ? { entrypoint: b.entrypoint } : {}),
      ...(typeof b.permissionMode === "string" && PERMISSION_MODE_RE.test(b.permissionMode)
        ? { permissionMode: b.permissionMode }
        : {}),
    })
    if (!desc) {
      json(409, { error: "not_external", id })
      return true
    }
    json(200, { ok: true, session: desc })
    return true
  }

  // POST /sessions/:id/opened-prs — record a PR an external session opened
  // (the `hook pr-stamp` lane), so the sentinel auto-link arms exactly as
  // for a daemon-spawned session. Body `{ url, number?, adapter? }`.
  // Idempotent: `recordOpenedPr` dedupes on the url alone.
  const url = typeof b.url === "string" ? b.url : ""
  if (!GITHUB_PR_URL_RE.test(url)) {
    json(400, { error: "invalid_pr_url", message: "url must be a github.com <owner>/<repo>/pull/<n> url" })
    return true
  }
  const numberFromBody = b.number
  const number =
    numberFromBody === undefined
      ? Number.parseInt(/\/pull\/(\d+)$/.exec(url)?.[1] ?? "", 10)
      : typeof numberFromBody === "number" && Number.isInteger(numberFromBody) && numberFromBody >= 0
        ? numberFromBody
        : NaN
  if (!Number.isInteger(number)) {
    json(400, { error: "invalid_pr_number", message: "number must be a non-negative integer" })
    return true
  }
  const adapter =
    b.adapter === undefined
      ? "claude-code"
      : typeof b.adapter === "string" && HOST_RE.test(b.adapter)
        ? b.adapter
        : undefined
  if (adapter === undefined) {
    json(400, { error: "invalid_adapter", message: "adapter must match [A-Za-z0-9._-]{1,64}" })
    return true
  }
  const row = registry.get(id)
  if (!row) {
    json(404, { error: "no_such_session", id })
    return true
  }
  if (row.kind !== "external") {
    json(409, { error: "not_external", id })
    return true
  }
  const desc = registry.recordOpenedPr(id, { adapter, number, url })
  if (!desc) {
    json(404, { error: "no_such_session", id })
    return true
  }
  json(200, { ok: true, session: desc })
  return true
}
