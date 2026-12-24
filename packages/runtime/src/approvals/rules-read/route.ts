import type { IncomingMessage, ServerResponse } from "node:http"

import { sendJsonWithEtag } from "../../http/json-etag.js"
import { CONFIG_FILE_PATH } from "../../config/config.js"
import { currentCallerProof } from "../../operator-proof/context.js"
import { targetNotes } from "../../permissions/permissions-tools.js"
import { APP_CALL_TOKEN_HEADER } from "../app-calls/tokens.js"
import { readRulesSnapshot, type RulesSnapshot } from "../call-gate/rules-read.js"
import { operatorOfAgentName, previewForAgent, rulesView } from "../rules/view.js"

export const RULES_PATH = "/approvals/rules"
export const RULES_PREVIEW_PATH = "/approvals/rules/preview"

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

/**
 * GET /approvals/rules and GET /approvals/rules/preview: the read-only views `permissions_explain` gives the operator
 * (every agent's sealed rules, and what the gate would say for an agent and a target). They are the operator's, as the
 * tool says: the caller must PROVE it. A session, an app call token, a paired device, a claimed or anonymous call is
 * refused, and so is a link (upstream, in link mode). Nothing here writes.
 */
export async function handleRulesRead(req: IncomingMessage, res: ServerResponse, path: string, stateDir: string, override?: RulesReadSources): Promise<true> {
  const sources = override ?? sourcesOf(stateDir)
  if (req.method !== "GET") return refuse(res, 405, "method_not_allowed", "the rules are read with GET")
  if (req.headers[APP_CALL_TOKEN_HEADER] !== undefined) return refuse(res, 403, "forbidden_app_caller", "an app call is not the operator: the rules are not served to it")
  if (currentCallerProof()?.kind !== "operator") return refuse(res, 403, "operator_proof_required", "the rules are read with the operator's proof")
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
