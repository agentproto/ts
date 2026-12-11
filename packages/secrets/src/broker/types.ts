/**
 * AIP-19 v2 — Broker contract (Part B). Transport-neutral: an implementation
 * may talk to a local daemon over unix sockets, to a remote service, or be
 * in-memory. Nothing here ever carries a real secret value.
 */

import type { Egress } from "../v2/schema.js"

export type BrokerErrorCode =
  | "locked"
  | "not_found"
  | "forbidden"
  | "invalid_argument"
  | "conflict"
  | "unavailable"
  | "plane_violation"
  | "leak_guard"
  | "internal"

/** Stable error class for every Broker operation. Messages never contain values. */
export class BrokerError extends Error {
  readonly code: BrokerErrorCode
  readonly status?: number
  constructor(code: BrokerErrorCode, message: string, status?: number) {
    super(message)
    this.name = "BrokerError"
    this.code = code
    this.status = status
  }
}

export interface OpenSessionInput {
  label: string
  ttlSec?: number
  mode?: "closed" | "open"
  allowHosts?: string[]
  /**
   * Secret names this session may hold fakes for. Omitted = every stored
   * secret; an empty list = none. A name that is not stored is refused.
   */
  secrets?: string[]
}

export interface BrokerSession {
  sessionId: string
  expires: string
  proxyUrl: string
  /** route name → relay base URL. */
  relay: Record<string, string>
  caBundlePath: string
  /** ENV VAR → fake token (the only token an agent ever holds). */
  env: Record<string, string>
}

/** Metadata about a stored secret. Never contains a value, nor a fake. */
export interface SecretMeta {
  name: string
  profile?: string
  mode?: "inject" | "sign"
  origins?: string[]
  methods?: string[]
  paths?: string[]
  locations?: Array<{ in: "header"; name: string; scheme: string; user?: string }>
  parts?: string[]
  [k: string]: unknown
}

export interface BrokerStatus {
  locked: boolean
  secrets: number
  sessions: number
  mlockFailures: number
}

/** One audit line (v2 §9). Fields are best-effort and never hold values. */
export interface AuditLine {
  ts?: string
  event?: string
  secret?: string
  session?: string
  [k: string]: unknown
}

export interface SealKeyInfo {
  publicKey: string
  keyId: string
  alg: "x25519-hkdf-sha256-aes256gcm"
}

export interface ImportSealedInput {
  slug: string
  /** `seal v1` envelope produced against `sealKey().publicKey`. */
  sealed: string
  egress: Egress
}

export type AccessRequestStatus = "pending" | "approved" | "denied"

export interface AccessRequest {
  id: string
  secret: string
  methods?: string[]
  pathPrefixes?: string[]
  reason: string
  client?: string
  status: AccessRequestStatus
  created: string
  decided?: string
  note?: string
}

export interface RequestAccessInput {
  secret: string
  methods?: string[]
  pathPrefixes?: string[]
  reason: string
}

/** Operations only a human / runtime adapter may call (admin plane). */
export interface BrokerAdmin {
  openSession(i: OpenSessionInput): Promise<BrokerSession>
  revokeSession(sessionId: string): Promise<void>
  listSecrets(): Promise<SecretMeta[]>
  status(): Promise<BrokerStatus>
  auditTail(n: number): Promise<AuditLine[]>
  verifyAudit(): Promise<{ lines: number; ok: boolean }>
  sealKey(): Promise<SealKeyInfo>
  importSealed(i: ImportSealedInput): Promise<{ fake: string }>
  listRequests(status?: AccessRequestStatus | "all"): Promise<AccessRequest[]>
  /** Human only. */
  decide(id: string, verdict: "approve" | "deny", note?: string): Promise<AccessRequest>
  lock(): Promise<void>
}

/** Operations an agent may call (agent plane: read + request only). */
export interface BrokerAgent {
  requestAccess(i: RequestAccessInput): Promise<AccessRequest>
  requestStatus(id: string): Promise<AccessRequest>
}

/**
 * The full portable contract (v2 draft §15). `unlock` takes a passphrase and
 * is deliberately NOT part of it.
 */
export interface Broker extends BrokerAdmin, BrokerAgent {}
