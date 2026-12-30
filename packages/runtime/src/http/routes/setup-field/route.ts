/**
 * `GET|POST /apps/:appId/setup/steps/:stepId`: the page the daemon serves for
 * a secret setup step (AIP-53 `prompt`, `type: secret`), and the one request
 * that carries the value.
 *
 * - GET shows the form. It writes nothing; it only mints a single-use,
 *   expiring submit token that sits in the page.
 * - POST is the only write: a bounded `application/x-www-form-urlencoded`
 *   body `{ token, value }`. The value is never in a URL.
 *
 * The page is isolated from whatever frames it: a CSP `sandbox` without
 * `allow-same-origin` gives it an opaque origin, so no script of the framing
 * page can read its content or its token, even a page of the daemon's own
 * origin; `frame-ancestors` is limited to the daemon itself, the known
 * embedders (the same list as the app UI page) and the embedders the app
 * declares in `ui.csp.frameDomains` (the ones its `/ui?embed=1` page may be
 * framed by: CSP checks every ancestor, so the page must accept them too);
 * `Cross-Origin-Opener-Policy`
 * and `Cross-Origin-Resource-Policy` are `same-origin`; nothing is cached; no
 * referrer is sent.
 *
 * Because the frame has an opaque origin, its form POST carries
 * `Origin: null`. That origin is accepted here and only here, and only
 * together with a valid token: the token is unguessable, spent on first use,
 * bound to this app and step, and exists only in a page a foreign origin
 * cannot read. Any other `Origin` goes through the daemon's browser-origin
 * guard, like every other browser-reachable route.
 *
 * The form posts to a path without a query string. Under bearer auth on a
 * non-loopback request the global gate wants the bearer on every request, so
 * the submit is refused there: the page is meant for the daemon's own origin
 * (loopback, or a front door that authenticates on its own).
 */

import { randomBytes } from "node:crypto"
import type { IncomingMessage, ServerResponse } from "node:http"
import type { AppSetupPromptStep } from "@agentproto/app"
import { makeTelegramBotCredsStore, type TelegramBotCredsStore } from "../../../messaging/telegram-bot-creds.js"
import { OwnerProofRequiredError } from "../../../operator-proof/owner-keys.js"
import type { AppRegistry } from "../../../apps/registry.js"
import { renderProtectedFieldPage, renderProtectedFieldResult } from "../../../apps/setup/protected-field-page.js"
import {
  MAX_SUBMIT_BYTES,
  fieldTokens,
  makeSecretSlotStore,
  protectedFieldDeps,
  protectedFieldPath,
  submitProtectedField,
  type FieldTokens,
} from "../../../apps/setup/protected-field.js"
import { readSetupSteps, runFor, type RegisterAppSetupToolsOptions } from "../../../apps/setup/tools.js"

const ROUTE_RE = /^\/apps\/(.+)\/setup\/steps\/([^/]+)$/
/** A CSP host source an app may declare: a scheme, or a scheme and a host, nothing that could end the directive. */
const SOURCE_RE = /^[A-Za-z][A-Za-z0-9+.-]*:(?:\/\/[^\s;,'"]+)?$/

/** `frame-ancestors` sources of the page: the daemon's list, plus the embedders the app itself declares. */
export function fieldFrameAncestors(base: readonly string[], app: { ui?: { csp?: { frameDomains?: readonly string[] } } }): string[] {
  const declared = (app.ui?.csp?.frameDomains ?? []).filter(d => SOURCE_RE.test(d))
  return [...new Set([...base, ...declared])]
}

export interface SetupFieldRouteCtx {
  appRegistry: AppRegistry
  /** `frame-ancestors` sources beyond `'self'` (the app UI page's list). */
  frameAncestors: readonly string[]
  /** The daemon's browser-origin guard: true when it has refused the request. */
  guardBrowserOrigin(req: IncomingMessage, res: ServerResponse): boolean
  /** Resolves a renamed app id to the installed one. */
  servedAppId?: (appId: string) => string
  telegramCreds?: TelegramBotCredsStore
  tokens?: FieldTokens
  setup?: Pick<RegisterAppSetupToolsOptions, "ledger" | "workspaceId" | "userId">
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" })
  res.end(JSON.stringify(body))
}

/** Headers of both pages. `allowScripts`: only the result page runs a script (its nonce-bound `postMessage`). */
function sendHtml(res: ServerResponse, status: number, html: string, nonce: string, frameAncestors: readonly string[], allowScripts: boolean): void {
  res.writeHead(status, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
    "cross-origin-opener-policy": "same-origin",
    "cross-origin-resource-policy": "same-origin",
    "content-security-policy": [
      "default-src 'none'",
      `style-src 'nonce-${nonce}'`,
      allowScripts ? `script-src 'nonce-${nonce}'` : "script-src 'none'",
      "form-action 'self'",
      "base-uri 'none'",
      `frame-ancestors ${["'self'", ...frameAncestors].join(" ")}`,
      allowScripts ? "sandbox allow-scripts" : "sandbox allow-forms",
    ].join("; "),
  })
  res.end(html)
}

class BodyTooLarge extends Error {}

async function readBounded(req: IncomingMessage, limit: number): Promise<string> {
  const declared = Number(req.headers["content-length"])
  if (Number.isFinite(declared) && declared > limit) throw new BodyTooLarge()
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string)
    size += buf.length
    if (size > limit) throw new BodyTooLarge()
    chunks.push(buf)
  }
  return Buffer.concat(chunks).toString("utf8")
}

/** Returns true when the path is this route's (the response is then written). */
export async function handleSetupFieldRoute(req: IncomingMessage, res: ServerResponse, path: string, ctx: SetupFieldRouteCtx): Promise<boolean> {
  const match = path.match(ROUTE_RE)
  if (!match) return false
  if (req.method !== "GET" && req.method !== "POST") {
    res.writeHead(405, { allow: "GET, POST", "content-type": "application/json", "cache-control": "no-store" })
    res.end(JSON.stringify({ error: "method_not_allowed" }))
    return true
  }
  let rawApp: string
  let stepId: string
  try {
    rawApp = decodeURIComponent(match[1]!)
    stepId = decodeURIComponent(match[2]!)
  } catch {
    json(res, 400, { error: "bad_request" })
    return true
  }
  // Same browser-origin rule as the app UI routes; a frame of opaque origin
  // (`Origin: null`) may only submit, and the token is then its credential.
  const origin = req.headers.origin
  const opaque = req.method === "POST" && origin === "null"
  if (!opaque && ctx.guardBrowserOrigin(req, res)) return true

  const appId = ctx.servedAppId?.(rawApp) ?? rawApp
  const app = ctx.appRegistry.getApp(appId)
  const steps = app ? await readSetupSteps(app).catch(() => undefined) : undefined
  const step = steps?.find(s => s.id === stepId)
  const field = step && step.kind === "prompt" && (step as AppSetupPromptStep).type === "secret" ? (step as AppSetupPromptStep) : undefined
  const slots = makeSecretSlotStore(ctx.telegramCreds ?? makeTelegramBotCredsStore())
  const slug = field?.persist?.secret_slug
  if (!app || !steps || !field || slug === undefined || !slots.supports(slug)) {
    json(res, 404, { error: "not_found", message: "no such secret field." })
    return true
  }
  const tokens = ctx.tokens ?? fieldTokens
  const scope = { appId: app.appId, stepId }
  const action = protectedFieldPath(app.appId, stepId)
  const nonce = randomBytes(16).toString("base64url")
  const ancestors = fieldFrameAncestors(ctx.frameAncestors, app)
  const view = (error?: string): string =>
    renderProtectedFieldPage({
      title: field.title ?? field.prompt,
      ...(field.description ? { description: field.description } : {}),
      ...(field.guide ? { guide: field.guide } : {}),
      prompt: field.prompt,
      action,
      token: tokens.mint(scope),
      nonce,
      ...(error ? { error } : {}),
    })

  if (req.method === "GET") {
    sendHtml(res, 200, view(), nonce, ancestors, false)
    return true
  }

  // POST: the one write.
  if (!/^application\/x-www-form-urlencoded\b/i.test(req.headers["content-type"] ?? "")) {
    json(res, 415, { error: "unsupported_media_type", message: "expected application/x-www-form-urlencoded." })
    return true
  }
  let form: URLSearchParams
  try {
    form = new URLSearchParams(await readBounded(req, MAX_SUBMIT_BYTES))
  } catch (err) {
    if (err instanceof BodyTooLarge) json(res, 413, { error: "payload_too_large" })
    else json(res, 400, { error: "bad_request" })
    return true
  }
  const token = form.get("token")
  const value = form.get("value")
  if (!token || value === null) {
    json(res, 400, { error: "bad_request", message: "token and value are required." })
    return true
  }
  const result = (done: boolean, message: string, status: number): void =>
    sendHtml(res, status, renderProtectedFieldResult({ title: field.title ?? field.prompt, stepId, done, message, nonce }), nonce, ancestors, true)

  let outcome: Awaited<ReturnType<typeof submitProtectedField>>
  try {
    outcome = await submitProtectedField({ tokens, slots, scope, slug, token, value })
  } catch (err) {
    // A browser page cannot carry the operator proof: say what to run instead.
    if (!(err instanceof OwnerProofRequiredError)) throw err
    result(false, `${err.message} Then run the setup again.`, 403)
    return true
  }
  if (!outcome.ok) {
    if (outcome.reason === "bad_token") result(false, "This page has expired or was already used. Reload it and try again.", 410)
    else if (outcome.reason === "invalid_value") sendHtml(res, 422, view("That value is not accepted. Check it and try again."), nonce, ancestors, false)
    else json(res, 404, { error: "not_found", message: "no such secret field." })
    return true
  }
  // The value is stored. Let the engine see the slot filled and record the step as done: no value passes through it.
  // Only what the engine recorded makes the page say "done".
  try {
    const run = await runFor(app, steps, { only: [stepId] }, { ...ctx.setup, deps: { protectedField: protectedFieldDeps(slots) } })
    const report = run.steps.find(s => s.id === stepId)
    if (report?.status === "done") result(true, "Saved. You can close this page.", 200)
    else result(false, "The value was saved, but this setup step is not done yet. Run setup again to finish it.", 200)
  } catch {
    result(false, "The value was saved, but the setup record could not be updated. Run setup again.", 500)
  }
  return true
}
