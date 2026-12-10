import fs from "node:fs"
import path from "node:path"
import {
  BrokerError,
  type AccessRequest,
  type AuditLine,
  type BrokerAgent,
  type RequestAccessInput,
  type SecretMeta,
} from "@agentproto/secrets/broker"
import { unixJson } from "./unix-http.js"

export interface AgentStatus {
  locked: boolean
  secrets: number
  sessions: number
  pendingRequests: number
  auditChain: { lines: number; ok: boolean }
}

const toRequest = (r: Record<string, unknown>): AccessRequest => ({
  id: String(r.id),
  secret: String(r.secret),
  ...(r.methods ? { methods: r.methods as string[] } : {}),
  ...(r.path_prefixes ? { pathPrefixes: r.path_prefixes as string[] } : {}),
  reason: String(r.reason ?? ""),
  ...(r.client ? { client: String(r.client) } : {}),
  status: r.status as AccessRequest["status"],
  created: String(r.created),
  ...(r.decided ? { decided: String(r.decided) } : {}),
  ...(r.note ? { note: String(r.note) } : {}),
})

/** Maps the agent-socket's sanitized secret listing (no value, no fake) to `SecretMeta`. */
export function toAgentSecretMeta(a: Record<string, unknown>): SecretMeta {
  return {
    name: String(a.name),
    ...(a.profile ? { profile: String(a.profile) } : {}),
    mode: a.signature ? ("sign" as const) : ("inject" as const),
    origins: (a.origins as string[]) ?? [],
    methods: (a.methods as string[]) ?? [],
    ...(a.path_prefixes ? { paths: a.path_prefixes as string[] } : {}),
    ...(a.parts ? { parts: a.parts as string[] } : {}),
    ...(a.env_vars ? { envVars: a.env_vars as string[] } : {}),
  }
}

/**
 * Agent-plane client. Built from the agent socket ONLY: it has no notion of the
 * admin socket and refuses a path that looks like one.
 */
export class LocalBrokerAgent implements BrokerAgent {
  readonly socketPath: string
  constructor(opts: { agentSocket: string }) {
    if (path.basename(opts.agentSocket) !== "agent.sock") {
      throw new BrokerError(
        "plane_violation",
        "an agent client only accepts an 'agent.sock' path (never the admin socket)",
      )
    }
    this.socketPath = opts.agentSocket
    this.checkedSocket()
  }

  /**
   * Re-verified before every call: the path must resolve (symlinks followed) to a
   * socket still named `agent.sock`, never to an admin socket planted behind a link.
   * A path that does not exist yet is accepted on its name alone; the daemon also
   * exposes no admin route on this socket, which is the real enforcement.
   */
  private checkedSocket(): string {
    let real = this.socketPath
    try {
      real = fs.realpathSync(this.socketPath)
    } catch {
      /* not created yet */
    }
    if (path.basename(real) !== "agent.sock") {
      throw new BrokerError("plane_violation", "agent socket path resolves to a non agent.sock target")
    }
    // Connect to the path that was verified, not the original (closes the check/connect swap window).
    return real
  }

  async requestAccess(i: RequestAccessInput): Promise<AccessRequest> {
    const r = await unixJson<Record<string, unknown>>(this.checkedSocket(), {opaqueErrors: true,
      method: "POST",
      path: "/v1/requests",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        secret: i.secret,
        methods: i.methods,
        path_prefixes: i.pathPrefixes,
        reason: i.reason,
        client: "secrets-broker-local",
      }),
    })
    return toRequest(r)
  }

  async requestStatus(id: string): Promise<AccessRequest> {
    return toRequest(
      await unixJson<Record<string, unknown>>(this.checkedSocket(), {opaqueErrors: true,
        method: "GET",
        path: `/v1/requests/${encodeURIComponent(id)}`,
      }),
    )
  }

  /** Read-only views the agent socket serves. */
  async status(): Promise<AgentStatus> {
    const s = await unixJson<Record<string, any>>(this.checkedSocket(), { opaqueErrors: true, method: "GET", path: "/v1/status" })
    return {
      locked: !!s.locked,
      secrets: s.secrets,
      sessions: s.sessions,
      pendingRequests: s.pending_requests ?? 0,
      auditChain: { lines: s.audit_chain?.lines ?? 0, ok: !!s.audit_chain?.ok },
    }
  }
  async listSecrets(): Promise<SecretMeta[]> {
    const l = await unixJson<Array<Record<string, unknown>> | null>(this.checkedSocket(), { opaqueErrors: true, method: "GET", path: "/v1/secrets" })
    return (l ?? []).map(toAgentSecretMeta)
  }
  async auditTail(n: number): Promise<AuditLine[]> {
    return unixJson<AuditLine[]>(this.checkedSocket(), { opaqueErrors: true, method: "GET", path: `/v1/log?n=${Math.min(100, Math.max(1, n | 0))}` })
  }
}

export { toRequest }
