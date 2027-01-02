/** Reserved acts reached through HTTP routes: method + path -> act, for the counts and for the refusal of what the operator closed. */

import { routeTemplate } from "../http/request-timing.js"
import type { ReservedAct } from "./reserved-acts.js"

export interface HttpReservedRoute {
  method: string
  path: RegExp
  /** Stable label shown in the counts. */
  label: string
  act: ReservedAct
  /** The route proves a human by its own channel (shared secret, signed link): counted and refused never. */
  proven?: true
  /** Requires operator or paired-device proof when its act is refused, even for a proven session. */
  ownerOnly?: true
}

const SESSION_DRIVE =
  "(?:prompt|chat|kill|interrupt|restart|handoff|terminal\\/input|continue-fresh|migrate|reap|archive|unarchive|retire|messages|queue\\/deliver|queue\\/[^/]+\\/(?:promote|deliver))"

export const HTTP_RESERVED_ROUTES: readonly HttpReservedRoute[] = [
  { method: "POST", path: /^\/approvals\/[^/]+\/decision$/, label: "POST /approvals/:id/decision", act: "approval_card_decision", ownerOnly: true },
  // An adapter channel (Telegram, signed link) carries its own proof: the channel's shared secret or the link session.
  { method: "POST", path: /^\/approvals\/[^/]+\/decision\/[^/]+$/, label: "POST /approvals/:id/decision/:channel", act: "approval_card_decision", proven: true },
  // A rules change answered at the terminal. The gate holds the body and hands it to the route whole, and the route judges the operator's proof once it has read it (`approvals/rules-change/confirm-route.ts`).
  { method: "POST", path: /^\/approvals\/rules\/request\/[^/]+\/decision$/, label: "POST /approvals/rules/request/:id/decision", act: "approval_card_decision" },
  // A rules change proposed at the terminal: it writes nothing, and the route judges the operator's proof itself (`approvals/rules-change/request-route.ts`).
  { method: "POST", path: /^\/approvals\/rules\/request$/, label: "POST /approvals/rules/request", act: "approval_card_decision" },
  { method: "POST", path: /^\/permissions\/[^/]+$/, label: "POST /permissions/:id", act: "permission_answer", ownerOnly: true },
  { method: "POST", path: /^\/pairings\/confirm$/, label: "POST /pairings/confirm", act: "device_pairing", ownerOnly: true },
  { method: "POST", path: /^\/workflows\/([^/]+)\/escalation\/resolve$/, label: "POST /workflows/:id/escalation/resolve", act: "permission_answer", ownerOnly: true },
  { method: "PATCH", path: /^\/config$/, label: "PATCH /config", act: "config_write" },
  { method: "POST", path: /^\/sessions(?:\/(?:agent|chat|browser|terminal))?$/, label: "POST /sessions (launch)", act: "operator_launch" },
  { method: "POST", path: new RegExp(`^\\/sessions\\/[^/]+\\/${SESSION_DRIVE}$`), label: "POST /sessions/:id/<drive>", act: "session_drive" },
  { method: "POST", path: /^\/sessions\/[^/]+\/(?:model|effort|posture|prompt-policy)$/, label: "POST /sessions/:id/<setting>", act: "config_write" },
  { method: "DELETE", path: /^\/sessions\/[^/]+\/queue\/[^/]+$/, label: "DELETE /sessions/:id/queue/:id", act: "session_drive" },
  { method: "POST", path: /^\/approvals\/[^/]+\/cancel$/, label: "POST /approvals/:id/cancel", act: "approval_card_decision", ownerOnly: true },
  { method: "POST", path: /^\/policies\/[^/]+\/ack$/, label: "POST /policies/:id/ack", act: "approval_card_decision", ownerOnly: true },
  { method: "POST", path: /^\/sessions\/continue-interrupted$/, label: "POST /sessions/continue-interrupted", act: "session_drive" },
  { method: "DELETE", path: /^\/sessions\/[^/]+$/, label: "DELETE /sessions/:id", act: "session_drive" },
  { method: "POST", path: /^\/auth\/profiles$/, label: "POST /auth/profiles", act: "host_exec_and_auth" },
  { method: "PATCH", path: /^\/auth\/profiles\/[^/]+$/, label: "PATCH /auth/profiles/:id", act: "host_exec_and_auth" },
  { method: "DELETE", path: /^\/auth\/profiles\/[^/]+$/, label: "DELETE /auth/profiles/:id", act: "host_exec_and_auth" },
  { method: "POST", path: /^\/auth\/logins$/, label: "POST /auth/logins", act: "host_exec_and_auth" },
  { method: "POST", path: /^\/auth\/logins\/[^/]+\/input$/, label: "POST /auth/logins/:id/input", act: "host_exec_and_auth" },
  { method: "DELETE", path: /^\/auth\/logins\/[^/]+$/, label: "DELETE /auth/logins/:id", act: "host_exec_and_auth" },
  { method: "POST", path: /^\/mcps\/login$/, label: "POST /mcps/login", act: "host_exec_and_auth" },
  { method: "POST", path: /^\/mcps\/login\/[^/]+\/complete$/, label: "POST /mcps/login/:id/complete", act: "host_exec_and_auth" },
  { method: "DELETE", path: /^\/mcps\/login\/[^/]+$/, label: "DELETE /mcps/login/:id", act: "host_exec_and_auth" },
  { method: "POST", path: /^\/cron(?:\/.*)?$/, label: "POST /cron/*", act: "host_exec_and_auth" },
  { method: "PATCH", path: /^\/cron(?:\/.*)?$/, label: "PATCH /cron/*", act: "host_exec_and_auth" },
  { method: "DELETE", path: /^\/cron(?:\/.*)?$/, label: "DELETE /cron/*", act: "host_exec_and_auth" },
  { method: "POST", path: /^\/routine-defs\/.+\/enabled$/, label: "POST /routine-defs/:ref/enabled", act: "host_exec_and_auth" },
  { method: "POST", path: /^\/(?:remote|tunnels)(?:\/.*)?$/, label: "POST /remote|tunnels/*", act: "host_exec_and_auth" },
  { method: "PUT", path: /^\/(?:remote|tunnels)(?:\/.*)?$/, label: "PUT /remote|tunnels/*", act: "host_exec_and_auth" },
  { method: "DELETE", path: /^\/(?:remote|tunnels)(?:\/.*)?$/, label: "DELETE /remote|tunnels/*", act: "host_exec_and_auth" },
]

/**
 * The act of an HTTP call. A route in the table is its act; a GET or HEAD is a
 * `local_read`; any other method than OPTIONS (except `/mcp` and `/tools`, judged per tool
 * elsewhere) is `unclassified`. Labelled with the route template (never an
 * identifier), so a new or renamed route stays visible without a change to the
 * table. The routes that are never closed are in `open-routes.ts`.
 */
export function httpReservedActOf(method: string, path: string): HttpReservedRoute | undefined {
  const known = HTTP_RESERVED_ROUTES.find(r => r.method === method && r.path.test(path))
  if (known) return known
  // `/mcp` and `/tools` run the same tools: each call is judged per tool, where the tool is known.
  if (method === "OPTIONS" || path === "/mcp" || path.startsWith("/mcp/") || path === "/tools" || path.startsWith("/tools/")) return undefined
  if (method === "GET" || method === "HEAD") return { method, path: /./, label: `${method} ${routeTemplate(path)}`, act: "local_read" }
  return { method, path: /./, label: `${method} ${routeTemplate(path)}`, act: "unclassified" }
}
