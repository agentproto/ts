/** Reserved acts reached through HTTP routes: method + path -> act. Observation only. */

import type { ReservedAct } from "./reserved-acts.js"

export interface HttpReservedRoute {
  method: string
  path: RegExp
  /** Stable label shown in the counts. */
  label: string
  act: ReservedAct
}

const SESSION_DRIVE = "(?:prompt|chat|kill|interrupt|restart|handoff|prompt-policy|terminal\\/input|continue-fresh|migrate|reap)"

export const HTTP_RESERVED_ROUTES: readonly HttpReservedRoute[] = [
  { method: "POST", path: /^\/approvals\/[^/]+\/decision(?:\/[^/]+)?$/, label: "POST /approvals/:id/decision", act: "approval_card_decision" },
  { method: "POST", path: /^\/permissions\/[^/]+$/, label: "POST /permissions/:id", act: "permission_answer" },
  { method: "PATCH", path: /^\/config$/, label: "PATCH /config", act: "config_write" },
  { method: "POST", path: /^\/sessions(?:\/(?:agent|chat|browser|terminal))?$/, label: "POST /sessions (launch)", act: "operator_launch" },
  { method: "POST", path: new RegExp(`^\\/sessions\\/[^/]+\\/${SESSION_DRIVE}$`), label: "POST /sessions/:id/<drive>", act: "session_drive" },
  { method: "POST", path: /^\/sessions\/continue-interrupted$/, label: "POST /sessions/continue-interrupted", act: "session_drive" },
  { method: "DELETE", path: /^\/sessions\/[^/]+$/, label: "DELETE /sessions/:id", act: "session_drive" },
  { method: "POST", path: /^\/auth\/profiles$/, label: "POST /auth/profiles", act: "host_exec_and_auth" },
  { method: "PATCH", path: /^\/auth\/profiles\/[^/]+$/, label: "PATCH /auth/profiles/:id", act: "host_exec_and_auth" },
  { method: "DELETE", path: /^\/auth\/profiles\/[^/]+$/, label: "DELETE /auth/profiles/:id", act: "host_exec_and_auth" },
  { method: "POST", path: /^\/cron(?:\/.*)?$/, label: "POST /cron/*", act: "host_exec_and_auth" },
  { method: "PATCH", path: /^\/cron(?:\/.*)?$/, label: "PATCH /cron/*", act: "host_exec_and_auth" },
  { method: "DELETE", path: /^\/cron(?:\/.*)?$/, label: "DELETE /cron/*", act: "host_exec_and_auth" },
  { method: "POST", path: /^\/(?:remote|tunnels)(?:\/.*)?$/, label: "POST /remote|tunnels/*", act: "host_exec_and_auth" },
]

export function httpReservedActOf(method: string, path: string): HttpReservedRoute | undefined {
  return HTTP_RESERVED_ROUTES.find(r => r.method === method && r.path.test(path))
}
