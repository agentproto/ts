import type { IncomingMessage, ServerResponse } from "node:http"

import { sendJsonWithEtag } from "../../http/json-etag.js"
import { CONFIG_FILE_PATH } from "../../config/config.js"
import { edgeVettedRead } from "../../http/edge.js"
import { currentCallerProof } from "../../operator-proof/context.js"
import { targetNotes } from "../../permissions/permissions-tools.js"
import { APP_CALL_TOKEN_HEADER } from "../app-calls/tokens.js"
import { readRulesSnapshot, type RulesSnapshot } from "../call-gate/rules-read.js"
import { operatorOfAgentName, previewForAgent, rulesView } from "../rules/view.js"
import { rulesGrants, type RulesGrants } from "./grants.js"

export const RULES_PATH = "/approvals/rules"
export const RULES_PREVIEW_PATH = "/approvals/rules/preview"
/** Where the operator's proof is exchanged for a one-time code (POST, usual host only). */
export const RULES_GRANT_PATH = "/approvals/rules/grant"
/** The header the page presents its code in (first read of the rules only), and the one it presents the token in (every read after). The token comes back in the same header, on the answer to the code. */
export const RULES_GRANT_CODE_HEADER = "x-approvals-code"
export const RULES_GRANT_HEADER = "x-approvals-grant"
/** How long the token on an answer lives, in seconds. */
export const RULES_GRANT_TTL_HEADER = "x-approvals-grant-ttl"

/** Where the routes read the rules from, when a test gives its own. */
export interface RulesReadSources {
  snapshot(): Promise<RulesSnapshot>
}

/** The rules as the engine and `permissions_explain` read them: the configuration file, and the seal in the engine's own folder (a gateway that does not persist has a throwaway one, never the user's). */
const sourcesOf = (stateDir: string): RulesReadSources => ({ snapshot: () => readRulesSnapshot(CONFIG_FILE_PATH(), stateDir) })

/** The longest `toolInput` the preview takes, as JSON text. */
const TOOL_INPUT_MAX = 4_000

const refuse = (res: ServerResponse, status: number, error: string, message: string): true => {
  res.writeHead(status, { "content-type": "application/json" })
  res.end(JSON.stringify({ error, message }))
  return true
}

const headerText = (req: IncomingMessage, name: string): string | undefined => {
  const raw = req.headers[name]
  return Array.isArray(raw) ? raw.join(", ") : raw
}

/**
 * POST /approvals/rules/grant: the operator asks for a one-time code to open the rules panel with. Only the operator's own proof opens it:
 * not a session, an app call, a paired device, a link, a claimed call, and not an anonymous one even where anonymous callers are served as the
 * operator. A request that carries an `Origin` is a page's, never the operator's command. The code is in the answer and nowhere else.
 */
export async function handleRulesGrantMint(req: IncomingMessage, res: ServerResponse, grants: RulesGrants = rulesGrants()): Promise<true> {
  res.setHeader("cache-control", "no-store")
  if (req.method !== "POST") return refuse(res, 405, "method_not_allowed", "a code is asked for with POST")
  if (req.headers[APP_CALL_TOKEN_HEADER] !== undefined) return refuse(res, 403, "forbidden_app_caller", "an app call is not the operator: no code is given to it")
  if (req.headers.origin !== undefined) return refuse(res, 403, "forbidden_origin", "a code is asked for by the operator's command, not by a page")
  if (currentCallerProof()?.kind !== "operator") return refuse(res, 403, "operator_proof_required", "a code is given against the operator's proof")
  const minted = grants.mintCode()
  if (minted === undefined) return refuse(res, 429, "too_many_grants", "codes are still waiting to be used: wait a minute")
  res.writeHead(200, { "content-type": "application/json" })
  res.end(JSON.stringify({ ok: true, code: minted.code, expiresInSeconds: Math.round(minted.expiresInMs / 1000) }))
  return true
}

/**
 * The read of a request the edge passed as the rules panel's own read: it has no operator proof (none is valid on that host), only a grant.
 * Returns the refusal to give, or undefined when the grant holds (the token header is then already on the response when a code was spent).
 */
function grantRefusal(req: IncomingMessage, res: ServerResponse, path: string, grants: RulesGrants): { status: number; error: string; message: string } | undefined {
  const token = headerText(req, RULES_GRANT_HEADER)
  const code = headerText(req, RULES_GRANT_CODE_HEADER)
  if (token !== undefined && code !== undefined) return { status: 400, error: "invalid_input", message: "a read carries a code or a token, not both" }
  if (token !== undefined) {
    const verdict = grants.check(token)
    return verdict === "ok" ? undefined : { status: 403, error: verdict, message: "the grant is not valid any more: open the panel again with the command" }
  }
  // The code is taken for the rules themselves, once: the preview is read with the token the answer to the code brought.
  if (code !== undefined && path === RULES_PATH) {
    const exchanged = grants.exchange(code)
    if (!exchanged.ok) return { status: 403, error: exchanged.error, message: "this code cannot be used: open the panel again with the command" }
    res.setHeader(RULES_GRANT_HEADER, exchanged.token)
    res.setHeader(RULES_GRANT_TTL_HEADER, String(Math.round(exchanged.expiresInMs / 1000)))
    return undefined
  }
  return { status: 403, error: "grant_required", message: "the rules are read by the operator only: open the panel with the command" }
}

/**
 * GET /approvals/rules and GET /approvals/rules/preview: the read-only views `permissions_explain` gives the operator
 * (every agent's sealed rules, and what the gate would say for an agent and a target). They are the operator's, as the
 * tool says: the caller must PROVE it. A session, an app call token, a paired device, a claimed or anonymous call is
 * refused, and so is a link (upstream, in link mode). Nothing here writes.
 */
export async function handleRulesRead(req: IncomingMessage, res: ServerResponse, path: string, stateDir: string, override?: RulesReadSources, grants: RulesGrants = rulesGrants()): Promise<true> {
  const sources = override ?? sourcesOf(stateDir)
  if (req.method !== "GET") return refuse(res, 405, "method_not_allowed", "the rules are read with GET")
  if (req.headers[APP_CALL_TOKEN_HEADER] !== undefined) return refuse(res, 403, "forbidden_app_caller", "an app call is not the operator: the rules are not served to it")
  if (edgeVettedRead(req)) {
    // The panel's own host: a grant, and nothing else, whatever else the request carries. What it was given never leaves with a cache.
    res.setHeader("cache-control", "no-store")
    const refusal = grantRefusal(req, res, path, grants)
    if (refusal !== undefined) return refuse(res, refusal.status, refusal.error, refusal.message)
  } else if (currentCallerProof()?.kind !== "operator") {
    // A grant presented anywhere else changes nothing: this is the answer it would have had without one.
    return refuse(res, 403, "operator_proof_required", "the rules are read with the operator's proof")
  }
  const snapshot = await sources.snapshot()
  if (path === RULES_PATH) {
    await sendJsonWithEtag(req, res, { ok: true, ...rulesView(snapshot) })
    return true
  }
  const reqUrl = req.url ?? ""
  const qs = new URLSearchParams(reqUrl.includes("?") ? reqUrl.slice(reqUrl.indexOf("?") + 1) : "")
  const agent = qs.get("agent")
  const target = qs.get("target")
  if (!agent || !target) return refuse(res, 400, "invalid_input", "give `agent` and `target`")
  const operator = operatorOfAgentName(agent)
  if (operator === undefined) return refuse(res, 400, "invalid_agent", `"${agent}" does not name an agent (an agent key such as "drafter", or "operator:drafter")`)
  const rawInput = qs.get("toolInput")
  let toolInput: Record<string, unknown> | undefined
  if (rawInput !== null) {
    try {
      const parsed: unknown = rawInput.length <= TOOL_INPUT_MAX ? JSON.parse(rawInput) : undefined
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) toolInput = Object.fromEntries(Object.entries(parsed))
    } catch {
      // refused below
    }
    if (toolInput === undefined) return refuse(res, 400, "invalid_input", `\`toolInput\` is a JSON object of at most ${TOOL_INPUT_MAX} characters`)
  }
  const matchString = qs.get("matchString")
  const category = qs.get("category")
  const shell = qs.get("shell")
  if (shell !== null && shell !== "true" && shell !== "false") return refuse(res, 400, "invalid_input", "`shell` is `true` or `false`")
  if (category === "") return refuse(res, 400, "invalid_input", "`category` is not empty when given")
  const preview = await previewForAgent({
    operator,
    loaded: snapshot.loaded,
    call: {
      target,
      ...(matchString !== null ? { matchString } : {}),
      ...(shell !== null ? { shell: shell === "true" } : {}),
      ...(category ? { category, categoryVerified: false } : {}),
      ...(toolInput !== undefined ? { input: toolInput } : {}),
    },
  })
  await sendJsonWithEtag(req, res, { ok: true, target, preview, ...targetNotes(target, category ?? undefined) })
  return true
}
