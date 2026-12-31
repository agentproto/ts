/** The config key of the anonymous-operator setting, and who may touch it. */

import { z } from "zod"

import type { ConfigKeyEntry } from "../config/config-schema.js"
import { DEFAULT_REFUSED_ACTS, REFUSABLE_ACT_IDS } from "./acts.js"

export const ANONYMOUS_OPERATOR_KEY = "defaults.identity.anonymousOperator"
export const ORIGIN_AS_TOKEN_KEY = "defaults.identity.originAsToken"
export const ORIGIN_AS_TOKEN_SCHEMA = z.enum(["allow", "refuse"])

/** Does a write to `key` change one of the identity settings only the operator may change (`anonymousOperator`, `originAsToken`)? The key itself, or an ancestor whose write would rewrite it. */
export function touchesAnonymousOperator(key: string): boolean {
  return touches(key, ANONYMOUS_OPERATOR_KEY) || touches(key, ORIGIN_AS_TOKEN_KEY)
}

/** The daemon's public address: what `approvals secure-webhook` accepts a webhook on, so it takes the operator proof to change. */
export const touchesPublicAddress = (key: string): boolean => touches(key, "ingress.publicUrl")

export const DEVICE_SPAWN_ALLOW_KEY = "features.deviceSpawnAllow"

export function touchesDeviceSpawnAllow(key: string): boolean {
  if (touches(key, DEVICE_SPAWN_ALLOW_KEY) || key === "profiles") return true
  const profileField = /^profiles\.[^.]+(?:\.(.+))?$/.exec(key)
  return profileField !== null && (profileField[1] === undefined || touches(profileField[1], DEVICE_SPAWN_ALLOW_KEY))
}

const touches = (key: string, setting: string): boolean => key === setting || setting.startsWith(`${key}.`) || key.startsWith(`${setting}.`)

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
    help: "Absent (default): answering an approval or a permission request and confirming a daemon pairing (approval_card_decision, permission_answer, device_pairing) need operator proof. \"allow\": a local call without proof is served as the operator for every act. { \"refuse\": [<acts>] } replaces the default list and refuses those acts (approval_card_decision, permission_answer, device_pairing, operator_launch, config_write, session_drive, host_exec_and_auth) to a call that is not a proven operator, a proven session or a verified scope, with 403 operator_proof_required. While their act is refused, the HTTP routes that answer (POST /permissions/:id, POST /approvals/:id/decision, POST /workflows/:id/escalation/resolve) refuse a session as well: only the operator or a paired device answers there. The same owner-only check applies to pair_confirm and POST /pairings/confirm while device_pairing is refused. Include each default act you want to keep closed in an explicit refuse list; a list that names host_exec_and_auth or unclassified includes device_pairing on its own. Two more acts can be listed: `unclassified` (a tool or route that is neither a reserved act nor a known read) and `local_read` (a read-only tool, a GET/HEAD route that returns state, an MCP resource read); the health probe, the static page files and the routes that carry their own proof stay open. A claim from a live session that could not be given a token is never refused, except on owner-only tools and routes. The web click of an approval (POST /approvals/:id/decision) is refused too, with no exception: the daemon token is not a proof of a human; the adapter channel routes (/approvals/:id/decision/:channel, Telegram and signed links) carry their own proof and keep working. A value or a file the daemon cannot fully read never opens an act already closed (GET /identity says so in anonymousOperatorProblem). Only a call carrying the operator proof may change this key; a session, an anonymous call or a paired device's call cannot. A call that reaches the daemon through a paired device's channel is `paired`: it still passes the closed acts so the phone keeps working. Limit: until app pages on the phone are isolated from that channel, any script served on the pair page origin counts as `paired`. Read GET /identity (reservedActs, anonymousOperator) before closing an act.",
    default: { refuse: [...DEFAULT_REFUSED_ACTS] },
  },
  {
    path: ORIGIN_AS_TOKEN_KEY,
    schema: ORIGIN_AS_TOKEN_SCHEMA,
    apply: "hot",
    writable: true,
    section: "defaults",
    label: "Whether an Origin may stand in for the daemon token",
    help: "\"allow\" (default): a browser call without the daemon token is accepted on an allowed Origin, as a same-origin read from a daemon app page, or with a widget token, as before. \"refuse\": Origin and Sec-Fetch-Site/Referer no longer replace the token; a valid operator proof or paired-device proof does (a session proof does not), and a widget token (?et=) is still accepted and counted apart. The widget token comes from reading an MCP resource, which `local_read` of anonymousOperator governs: the two settings go together. Origin keeps its other role, refusing a foreign page. It covers the routes that check the daemon token: writes to /sessions, the routes under the write gate, the protected reads and the terminal upgrade. /mcp, /tools and the other local reads are governed by anonymousOperator. Only a call carrying the operator proof may change this key. A value or a file the daemon cannot fully read never opens what was closed (GET /identity says so in originAsTokenProblem). GET /identity (acceptedWithoutToken) counts, per path and route template, the calls accepted without the token. A request that carries a proof waits for its whole body once this is closed.",
    default: "allow",
  },
]
