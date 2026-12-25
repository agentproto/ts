/**
 * `POST /apps/call-proof`: an app tool the daemon launched asks, with its call
 * token, whether a written `allow` rule lets this very call through, and gets
 * the answer once.
 *
 * What it proves: the rules, read now, name this agent calling this tool with
 * these arguments and say `allow`. What it does not prove: that a human decided
 * anything (the answer says `decidedBy: "rule"`), that the content the app is
 * about to act on is good (the app judges that), or anything about a tool whose
 * default is `auto` and that no rule names: that gets no proof at all.
 */

import type { IncomingMessage, ServerResponse } from "node:http"

import { isLoopbackDirect } from "../../operator-proof/loopback.js"
import { readJsonBody } from "../../http/http-request-body.js"
import type { CallGate } from "../call-gate/gate.js"
import { installedCallGate } from "../call-gate/installed.js"
import { APP_CALL_TOKEN_HEADER, reserveCallProof, settleCallProof, verifyCallToken } from "./tokens.js"

export const APP_CALL_PROOF_PATH = "/apps/call-proof"

export interface CallProofAnswer {
  status: number
  body: Record<string, unknown>
}

const refuse = (error: string, message: string, status = 403): CallProofAnswer => ({ status, body: { error, message } })

/** The answer for a token and the app/tool the caller says it is. Pure over the token table and the gate. */
export async function answerCallProof(raw: string | undefined, claim: { appId?: unknown; tool?: unknown }, gate: CallGate | undefined = installedCallGate()): Promise<CallProofAnswer> {
  if (raw === undefined) return refuse("app_call_token_required", `send the call token in the ${APP_CALL_TOKEN_HEADER} header`)
  const checked = verifyCallToken(raw)
  if (!checked.ok) return refuse(checked.code, checked.message)
  const { grant } = checked
  // The app and the tool come from the token. A body that names another is a mistake or an attempt: refused, not corrected.
  if ((claim.appId !== undefined && claim.appId !== grant.appId) || (claim.tool !== undefined && claim.tool !== grant.toolId)) {
    return refuse("app_call_mismatch", "the call token belongs to another app or tool")
  }
  if (grant.gateCall === undefined || gate === undefined) {
    return refuse("no_rule_proof", "no written rule is in force for this call, so there is nothing to prove")
  }
  if (!reserveCallProof(raw)) return refuse("app_call_proof_used", "the proof of this call was already given")
  let served = false
  try {
    // Read the rules now: a rule removed or changed since the tool was launched answers differently.
    const looked = await gate.check({ ...grant.gateCall, peek: true })
    // A `notify` lets the call run but is never proof: only a written `allow` is.
    if (looked.kind !== "would-pass" || looked.verdict !== "allow" || looked.ruleIds.length === 0) {
      return refuse("no_rule_proof", `no written allow rule covers this call (${looked.kind !== "would-pass" ? looked.kind : looked.verdict === "notify" ? "the rules let it run with a notice, which is not an approval" : "only the tool's own default allows it"}); the app must not treat it as authorised`)
    }
    // A no a human already gave to this content still binds a call a rule lets through; `peek` does not look for it.
    const final = await gate.check({ ...grant.gateCall, look: true })
    if (final.kind !== "would-pass" || final.verdict !== "allow" || final.ruleIds.length === 0) {
      return refuse("no_rule_proof", `this call is not allowed any more (${final.kind === "refuse" ? final.refusal.code : final.kind})`)
    }
    served = true
    return {
      status: 200,
      body: {
        proof: "rule",
        decidedBy: "rule",
        rules: final.ruleIds,
        appId: grant.appId,
        tool: grant.toolId,
        // A session that was only declared is not echoed: the daemon proved nothing about it.
        session: grant.sessionProved && grant.sessionId !== undefined
          ? { proved: true, id: grant.sessionId }
          : { proved: false, note: "the calling session was declared, not proved, so this answer says nothing about which session called" },
        once: true,
      },
    }
  } catch (err) {
    return refuse("no_rule_proof", `the rules could not be read (${err instanceof Error ? err.message : "error"}); nothing is proved`)
  } finally {
    settleCallProof(raw, served)
  }
}

/** The HTTP face of {@link answerCallProof}. Always answers; never throws. */
export async function handleAppCallProof(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const send = (a: CallProofAnswer): void => {
    res.writeHead(a.status, { "content-type": "application/json", "cache-control": "no-store" })
    res.end(JSON.stringify(a.body))
  }
  try {
    if (req.method !== "POST") return send(refuse("method_not_allowed", "use POST", 405))
    // The token was handed to a process this machine started: a request that did not start here cannot hold it.
    if (!isLoopbackDirect(req)) return send(refuse("app_call_not_local", "the call proof is served to local requests only"))
    const header = req.headers[APP_CALL_TOKEN_HEADER]
    const body = await readJsonBody(req)
    const claim = typeof body === "object" && body !== null && !Array.isArray(body) ? (body as { appId?: unknown; tool?: unknown }) : {}
    send(await answerCallProof(typeof header === "string" ? header : undefined, claim))
  } catch {
    send(refuse("no_rule_proof", "the call proof could not be read; nothing is proved", 500))
  }
}
