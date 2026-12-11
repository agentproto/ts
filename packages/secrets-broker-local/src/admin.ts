import path from "node:path"
import {
  BrokerError,
  type AccessRequest,
  type AccessRequestStatus,
  type AuditLine,
  type BrokerAdmin,
  type BrokerSession,
  type BrokerStatus,
  type ImportSealedInput,
  type OpenSessionInput,
  type SealKeyInfo,
  type SecretMeta,
} from "@agentproto/secrets/broker"
import { toRequest } from "./agent.js"
import { egressToRule } from "./rule.js"
import { unixJson, unixRequest } from "./unix-http.js"

interface DaemonSecret {
  name: string
  fake?: string
  env_var?: string
  rule: { allowed_origins: string[]; methods?: string[]; path_prefixes?: string[]; locations?: Array<{ name: string; scheme: string; user?: string }> }
  profile?: string
  sign?: string
  parts?: Array<{ name: string; fake: string; env_var?: string }>
}

/** Admin metadata: strips every fake token and value. Fakes only leave through `openSession().env`. */
export function toSecretMeta(s: DaemonSecret): SecretMeta {
  return {
    name: s.name,
    ...(s.profile ? { profile: s.profile } : {}),
    mode: s.sign ? "sign" : "inject",
    origins: s.rule.allowed_origins ?? [],
    methods: s.rule.methods ?? [],
    ...(s.rule.path_prefixes?.length ? { paths: s.rule.path_prefixes } : {}),
    locations: (s.rule.locations ?? []).map((l) => ({ in: "header" as const, name: l.name, scheme: l.scheme, ...(l.user ? { user: l.user } : {}) })),
    ...(s.parts?.length ? { parts: s.parts.map((p) => p.name) } : {}),
  }
}

/** Narrow the stored secrets to the requested names (undefined = all). Unknown name = refusal. */
export function selectSecrets(stored: DaemonSecret[], names: string[] | undefined): DaemonSecret[] {
  if (names === undefined) return stored
  const byName = new Map(stored.map((s) => [s.name, s]))
  const out: DaemonSecret[] = []
  for (const n of new Set(names)) {
    const hit = byName.get(n)
    if (!hit) throw new BrokerError("not_found", "a requested secret is not stored")
    out.push(hit)
  }
  return out
}

const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64")
const goDuration = (sec: number) => `${Math.max(1, Math.round(sec * 1000))}ms`

export interface LocalBrokerAdminOptions {
  /** Daemon state directory (holds admin.sock, agent.sock, ca.pem). */
  stateDir: string
}

/** Admin-plane client (full right). `unlock` is deliberately not offered: it takes a passphrase. */
export class LocalBrokerAdmin implements BrokerAdmin {
  readonly stateDir: string
  readonly adminSocket: string
  constructor(opts: LocalBrokerAdminOptions) {
    this.stateDir = opts.stateDir
    this.adminSocket = path.join(opts.stateDir, "admin.sock")
  }

  private j<T>(method: "GET" | "POST" | "DELETE", p: string, extra: { headers?: Record<string, string>; body?: string } = {}) {
    return unixJson<T>(this.adminSocket, { method, path: p, ...extra })
  }

  async openSession(i: OpenSessionInput): Promise<BrokerSession> {
    const q = new URLSearchParams({ label: i.label, ttl: goDuration(i.ttlSec ?? 3600) })
    if ((i.mode ?? "closed") === "closed") q.set("closed", "1")
    if (i.allowHosts?.length) q.set("allow", i.allowHosts.join(","))
    // Resolve the selection BEFORE opening the session: an unknown name must
    // not leave a live session behind.
    const stored = (await this.j<DaemonSecret[] | null>("GET", "/v1/secrets")) ?? []
    const secrets = selectSecrets(stored, i.secrets)
    const st = await this.j<{ listen: string }>("GET", "/v1/status")
    const s = await this.j<{ session_id: string; expires: string }>("POST", `/v1/sessions?${q}`)
    try {
      const env: Record<string, string> = {}
      const relay: Record<string, string> = {}
      for (const sec of secrets) {
        if (sec.env_var && sec.fake) env[sec.env_var] = sec.fake
        for (const p of sec.parts ?? []) if (p.env_var) env[p.env_var] = p.fake
        relay[sec.name] = `http://${st.listen}/relay/${encodeURIComponent(sec.name.toLowerCase())}/`
      }
      return {
        sessionId: s.session_id,
        expires: s.expires,
        proxyUrl: `http://session:${encodeURIComponent(s.session_id)}@${st.listen}`,
        relay,
        caBundlePath: path.join(this.stateDir, "ca.pem"),
        env,
      }
    } catch (err) {
      // The session exists on the daemon but the caller never learns its id: close it here.
      await this.revokeSession(s.session_id).catch(() => undefined)
      throw err
    }
  }

  async revokeSession(sessionId: string): Promise<void> {
    await this.j("DELETE", `/v1/sessions/${encodeURIComponent(sessionId)}`)
  }

  async listSecrets(): Promise<SecretMeta[]> {
    // The daemon serializes an empty vault as JSON `null`.
    return ((await this.j<DaemonSecret[] | null>("GET", "/v1/secrets")) ?? []).map(toSecretMeta)
  }

  async status(): Promise<BrokerStatus> {
    const s = await this.j<{ locked: boolean; secrets: number; sessions: number; mlock_failures: number }>("GET", "/v1/status")
    return { locked: s.locked, secrets: s.secrets, sessions: s.sessions, mlockFailures: s.mlock_failures }
  }

  async auditTail(n: number): Promise<AuditLine[]> {
    const res = await unixRequest(this.adminSocket, { method: "GET", path: `/v1/log?n=${Math.min(1000, Math.max(1, n | 0))}` })
    if (res.status !== 200) throw new BrokerError("internal", `audit tail failed (HTTP ${res.status})`, res.status)
    return res.text
      .split("\n")
      .filter(Boolean)
      .map((l) => {
        try {
          return JSON.parse(l) as AuditLine
        } catch {
          throw new BrokerError("internal", "audit log line is not valid JSON")
        }
      })
  }

  /** The hash chain is verified by the daemon and published on the agent socket's status (read-only). */
  async verifyAudit(): Promise<{ lines: number; ok: boolean }> {
    const s = await unixJson<{ audit_chain?: { lines: number; ok: boolean } }>(path.join(this.stateDir, "agent.sock"), {
      method: "GET",
      path: "/v1/status",
    })
    return { lines: s.audit_chain?.lines ?? 0, ok: !!s.audit_chain?.ok }
  }

  async sealKey(): Promise<SealKeyInfo> {
    return this.j<SealKeyInfo>("GET", "/v1/seal-key")
  }

  async importSealed(i: ImportSealedInput): Promise<{ fake: string }> {
    const r = await this.j<{ fake: string }>("POST", `/v1/import/${encodeURIComponent(i.slug)}`, {
      headers: {
        "x-rule": b64(egressToRule(i.egress)),
        "x-env": i.egress.fake?.env ?? "",
        "x-profile": i.egress.profile ?? "",
      },
      body: i.sealed,
    })
    return { fake: r.fake }
  }

  /** Extension (not in the portable contract): remove a stored secret by name. */
  async removeSecret(name: string): Promise<void> {
    await this.j("DELETE", `/v1/secrets/${encodeURIComponent(name)}`)
  }

  async listRequests(status: AccessRequestStatus | "all" = "all"): Promise<AccessRequest[]> {
    const l = await this.j<Array<Record<string, unknown>>>("GET", `/v1/requests?status=${encodeURIComponent(status)}`)
    return l.map(toRequest)
  }

  async decide(id: string, verdict: "approve" | "deny", note?: string): Promise<AccessRequest> {
    return toRequest(
      await this.j<Record<string, unknown>>("POST", `/v1/requests/${encodeURIComponent(id)}/${verdict}`, { body: note ?? "" }),
    )
  }

  async lock(): Promise<void> {
    await this.j("POST", "/v1/lock")
  }
}
