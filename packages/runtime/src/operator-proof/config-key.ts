/** The config key of the anonymous-operator setting, and who may touch it. */

import { z } from "zod"

import type { ConfigKeyEntry } from "../config/config-schema.js"
import { REFUSABLE_ACT_IDS } from "./acts.js"

export const ANONYMOUS_OPERATOR_KEY = "defaults.identity.anonymousOperator"

/** Does a write to `key` change the setting? The key itself, or an ancestor whose write would rewrite it. */
export function touchesAnonymousOperator(key: string): boolean {
  return key === ANONYMOUS_OPERATOR_KEY || ANONYMOUS_OPERATOR_KEY.startsWith(`${key}.`) || key.startsWith(`${ANONYMOUS_OPERATOR_KEY}.`)
}

/** The shape of the value, shared by the whole-config schema and the registry entry. */
export const ANONYMOUS_OPERATOR_SCHEMA = z.union([z.literal("allow"), z.object({ refuse: z.array(z.enum(REFUSABLE_ACT_IDS as [string, ...string[]])) }).strict()])

export const ANONYMOUS_OPERATOR_CONFIG_KEYS: readonly ConfigKeyEntry[] = [
  {
    path: ANONYMOUS_OPERATOR_KEY,
    schema: ANONYMOUS_OPERATOR_SCHEMA,
    apply: "hot",
    writable: true,
    section: "defaults",
    label: "Acts refused to a caller without operator proof",
    help: "\"allow\" (default): a local call without proof is served as the operator, as before. { \"refuse\": [<acts>] } refuses those acts (approval_card_decision, permission_answer, operator_launch, config_write, session_drive, host_exec_and_auth) to a call that is not a proven operator, a proven session or a verified scope, with 403 operator_proof_required. Two more acts can be listed: `unclassified` (a tool or route that is neither a reserved act nor a known read) and `local_read` (a read-only tool, a GET/HEAD route that returns state, an MCP resource read); the health probe, the static page files and the routes that carry their own proof stay open. A claim from a session whose token was never deliverable is never refused. The web click of an approval (POST /approvals/:id/decision) is refused too, with no exception: the daemon token is not a proof of a human; the adapter channel routes (/approvals/:id/decision/:channel, Telegram and signed links) carry their own proof and keep working. A value or a file the daemon cannot fully read never opens an act already closed (GET /identity says so in anonymousOperatorProblem). Only a call carrying the operator proof may change this key; a session, an anonymous call or a paired device's call cannot. A call that reaches the daemon through a paired device's channel is `paired`: it still passes the closed acts so the phone keeps working. Limit: until app pages on the phone are isolated from that channel, any script served on the pair page origin counts as `paired`. Read GET /identity (reservedActs, anonymousOperator) before closing an act.",
    default: "allow",
  },
]
