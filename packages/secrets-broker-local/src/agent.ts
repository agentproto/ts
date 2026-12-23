import fs from "node:fs"
import os from "node:os"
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

/** What an agent-lane session may be scoped to. At least one of `spaces` / `secrets` is expected. */
export interface AgentSessionInput {
  label: string
  /** Lifetime in seconds; omitted = the daemon's own ceiling (`--agent-max-ttl`). */
  ttlSec?: number
  /** Vault spaces (`project/env`, or `legacy`): the session holds only their fakes and host rules. */
  spaces?: string[]
  /** Individual secret names (combined with `spaces`). */
  secrets?: string[]
  /** Hosts a closed session may tunnel to blindly; must be pre-approved by the daemon's operator. */
  allowHosts?: string[]
  /**
   * Env-template references (`NAME` / `NAME.part`, at most 256): each becomes the session's fake token and
   * widens the scope to its secret, so the broker refuses one that is unknown or outside `spaces`/`secrets`.
   */
  refs?: string[]
}

/** Result of opening an agent-lane session: fakes and the proxy address only, never a real value. */
export interface AgentSession {
  sessionId: string
  expires: string
  proxyUrl: string
  /** Path of the daemon's public CA certificate, written to a private temp dir. */
  caBundlePath: string
  /** ENV VAR → fake token. */
  env: Record<string, string>
  /** Names of the secrets the session covers. */
  secrets: string[]
  /** Reference → fake token, one per requested `refs` entry. */
  tokens: Record<string, string>
}

/** A fake token used as an environment value: printable ASCII without spaces, bounded. */
function validFakeToken(t: unknown): t is string {
  return typeof t === "string" && t.length > 0 && t.length <= 512 && /^[\x21-\x7e]+$/.test(t)
}

const SEGMENT = /^[a-z0-9][a-z0-9_-]{0,31}$/

/** `project/env` (each segment `[a-z0-9_-]`, 32 chars max, never `legacy`) or the literal `legacy`. */
export function isValidSpace(space: unknown): space is string {
  if (typeof space !== "string") return false
  if (space === "legacy") return true
  const parts = space.split("/")
  return parts.length === 2 && parts.every((p) => SEGMENT.test(p) && p !== "legacy")
}

const ENV_ALLOW = /^[A-Z][A-Z0-9_]*(_KEY|_TOKEN|_SECRET|_PASSWORD|_PASS|_PAT|_ID)$/
const ENV_DENY = /^(LD_|DYLD_|GIT_|SSL_CERT_|CONSIGNE_)|^(NODE_OPTIONS|PATH|BASH_ENV|ENV|IFS)$|_PROXY$/i

/** A fake-token variable name the daemon's response may set (the same policy as the broker's own CLI). */
function acceptableEnvName(name: unknown): name is string {
  return typeof name === "string" && ENV_ALLOW.test(name) && !ENV_DENY.test(name)
}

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

/** A part is listed by name only; an object entry never passes through whole (it could carry a fake). */
function partName(p: unknown): string {
  if (p && typeof p === "object" && "name" in p) return String((p as { name: unknown }).name)
  return String(p)
}

/** Maps the agent-socket's sanitized secret listing (no value, no fake) to `SecretMeta`. */
export function toAgentSecretMeta(a: Record<string, unknown>): SecretMeta {
  return {
    name: String(a.name),
    ...(a.profile ? { profile: String(a.profile) } : {}),
    mode: a.signature ? ("sign" as const) : ("inject" as const),
    origins: (a.origins as string[]) ?? [],
    methods: (a.methods as string[]) ?? [],
    ...(a.path_prefixes ? { paths: a.path_prefixes as string[] } : {}),
    ...(Array.isArray(a.parts) ? { parts: a.parts.map(partName) } : {}),
    ...(Array.isArray(a.env_vars) ? { envVars: a.env_vars.map((v) => String(v)) } : {}),
  }
}

/**
 * Agent-plane client. Built from the agent socket ONLY: it has no notion of the
 * admin socket and refuses a path that looks like one.
 */
export class LocalBrokerAgent implements BrokerAgent {
  readonly socketPath: string
  /** Directory under which per-session CA files are written (private, per session). */
  private readonly caRoot: string
  /** sessionId → the private dir holding its CA file, removed on revoke. */
  private readonly caDirs = new Map<string, string>()
  constructor(opts: { agentSocket: string; caDir?: string }) {
    this.caRoot = opts.caDir ?? os.tmpdir()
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
   * socket named `agent.sock`, owned by this user, in a directory that no other user
   * can write. This narrows, but does not close, the window between the check and the
   * connect (a pathname is not a pinned handle) and cannot tell which plane serves the
   * socket: the real separation is the daemon exposing no admin route on agent.sock
   * and the state directory's permissions. A path that does not exist yet is accepted
   * on its name alone.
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
    this.assertTrustedLocation(real)
    // Connect to the path that was verified, not the original (closes the check/connect swap window).
    return real
  }

  /** Existing socket: a socket file owned by this user, in a directory owned by this user and not group/other-writable. */
  private assertTrustedLocation(real: string): void {
    if (typeof process.getuid !== "function") return
    let st: fs.Stats
    let dir: fs.Stats
    try {
      st = fs.lstatSync(real)
      dir = fs.statSync(path.dirname(real))
    } catch {
      return // not created yet
    }
    const me = process.getuid()
    if (!st.isSocket() || st.uid !== me || dir.uid !== me || (dir.mode & 0o022) !== 0) {
      throw new BrokerError("plane_violation", "agent socket is not a user-owned socket in a private directory")
    }
  }

  async requestAccess(i: RequestAccessInput): Promise<AccessRequest> {
    const r = await unixJson<Record<string, unknown>>(this.checkedSocket(), {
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
      await unixJson<Record<string, unknown>>(this.checkedSocket(), {
        method: "GET",
        path: `/v1/requests/${encodeURIComponent(id)}`,
      }),
    )
  }

  /**
   * Opens a closed session on the agent lane, limited to `spaces` and/or `secrets`.
   * Returns the proxy address and the fake-token env; the daemon never sends a real
   * value on this lane and nothing here asks for one. A session that names neither
   * a space nor a secret is refused client-side (the daemon would grant everything
   * unless it runs with `--agent-require-scope`).
   */
  async openSession(i: AgentSessionInput): Promise<AgentSession> {
    const spaces = i.spaces ?? []
    const secrets = i.secrets ?? []
    if (spaces.length === 0 && secrets.length === 0) {
      throw new BrokerError("invalid_argument", "an agent session must name at least one space or secret")
    }
    for (const sp of spaces) {
      if (!isValidSpace(sp)) throw new BrokerError("invalid_argument", "invalid space name (expected project/env or legacy)")
    }
    const refs = i.refs ?? []
    if (refs.length > 256) throw new BrokerError("invalid_argument", "at most 256 references")
    const sock = this.checkedSocket()
    const r = await unixJson<Record<string, unknown>>(sock, {
      method: "POST",
      path: "/v1/run/session",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        label: i.label,
        ...(i.ttlSec !== undefined ? { ttl: `${Math.max(1, Math.round(i.ttlSec * 1000))}ms` } : {}),
        ...(secrets.length ? { secrets } : {}),
        ...(spaces.length ? { spaces } : {}),
        ...(i.allowHosts?.length ? { allow_hosts: i.allowHosts } : {}),
        ...(refs.length ? { refs } : {}),
      }),
    })
    const sessionId = String(r.session_id ?? "")
    const listen = String(r.listen ?? "")
    if (!sessionId || !/^(127\.0\.0\.1|localhost|\[::1\]):\d{1,5}$/.test(listen)) {
      // Never relay a non-loopback proxy: the fakes would travel to a host we did not choose.
      if (sessionId) await this.revokeSession(sessionId).catch(() => undefined)
      throw new BrokerError("internal", "broker returned an unusable session")
    }
    const env: Record<string, string> = {}
    for (const e of Array.isArray(r.env) ? (r.env as Array<Record<string, unknown>>) : []) {
      if (acceptableEnvName(e?.name) && typeof e.value === "string") env[e.name] = e.value
    }
    const tokens: Record<string, string> = {}
    for (const t of Array.isArray(r.tokens) ? (r.tokens as Array<Record<string, unknown>>) : []) {
      const ref = typeof t?.ref === "string" ? t.ref : ""
      if (!refs.includes(ref) || !validFakeToken(t.fake)) {
        await this.revokeSession(sessionId).catch(() => undefined)
        throw new BrokerError("internal", "broker returned an unusable token")
      }
      tokens[ref] = t.fake
    }
    let caBundlePath: string
    try {
      caBundlePath = this.writeCa(sessionId, String(r.ca_pem ?? ""))
    } catch (err) {
      await this.revokeSession(sessionId).catch(() => undefined)
      throw err
    }
    return {
      sessionId,
      expires: String(r.expires ?? ""),
      proxyUrl: `http://session:${encodeURIComponent(sessionId)}@${listen}`,
      caBundlePath,
      env,
      secrets: Array.isArray(r.secrets) ? r.secrets.map((n) => String(n)) : [],
      tokens,
    }
  }

  /**
   * Closes a session this client opened (the daemon refuses any other) and removes its CA file.
   * Idempotent: a session the daemon no longer knows (already revoked or expired, 404) is not an error.
   */
  async revokeSession(sessionId: string): Promise<void> {
    try {
      await unixJson<unknown>(this.checkedSocket(), {
        method: "DELETE",
        path: `/v1/run/session/${encodeURIComponent(sessionId)}`,
      })
    } catch (err) {
      if (!(err instanceof BrokerError && err.code === "not_found")) throw err
    } finally {
      const dir = this.caDirs.get(sessionId)
      if (dir) {
        this.caDirs.delete(sessionId)
        fs.rmSync(dir, { recursive: true, force: true })
      }
    }
  }

  private writeCa(sessionId: string, pem: string): string {
    if (!pem.includes("BEGIN CERTIFICATE")) throw new BrokerError("internal", "broker returned no CA certificate")
    const dir = fs.mkdtempSync(path.join(this.caRoot, "agentproto-ca-"))
    fs.chmodSync(dir, 0o700)
    const file = path.join(dir, "ca.pem")
    fs.writeFileSync(file, pem, { mode: 0o600 })
    this.caDirs.set(sessionId, dir)
    return file
  }

  /** Read-only views the agent socket serves. */
  async status(): Promise<AgentStatus> {
    const s = await unixJson<Record<string, any>>(this.checkedSocket(), { method: "GET", path: "/v1/status" })
    return {
      locked: !!s.locked,
      secrets: s.secrets,
      sessions: s.sessions,
      pendingRequests: s.pending_requests ?? 0,
      auditChain: { lines: s.audit_chain?.lines ?? 0, ok: !!s.audit_chain?.ok },
    }
  }
  async listSecrets(): Promise<SecretMeta[]> {
    const l = await unixJson<Array<Record<string, unknown>> | null>(this.checkedSocket(), { method: "GET", path: "/v1/secrets" })
    return (l ?? []).map(toAgentSecretMeta)
  }
  async auditTail(n: number): Promise<AuditLine[]> {
    return unixJson<AuditLine[]>(this.checkedSocket(), { method: "GET", path: `/v1/log?n=${Math.min(100, Math.max(1, n | 0))}` })
  }
}

export { toRequest }
