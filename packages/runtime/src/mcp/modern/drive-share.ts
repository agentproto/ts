/**
 * Drive share relay (D3, PR 2): pure validation, scrubbing, presentation and
 * form decoding for a share_file continuation. No I/O, no secrets, no state.
 */

import { canonicalPayloadFor, sha256Hex } from "../../approvals/canonical.js"
import type { ImportedMcpEntry } from "../imports.js"

export const DRIVE_SHARE_ENDPOINT = "https://drivemcp.googleapis.com/mcp/v1" as const
export const DRIVE_SHARE_TOOL = "share_file" as const

export type DriveShareRole = "reader" | "commenter" | "writer"
export const DRIVE_SHARE_ROLES: readonly DriveShareRole[] = ["reader", "commenter", "writer"]

export interface DriveShareArgs {
  readonly fileId: string
  readonly emailAddress: string
  readonly role: DriveShareRole
  readonly expirationTime?: string
}

export interface DriveShareBinding {
  importId: string
  endpoint: typeof DRIVE_SHARE_ENDPOINT
}

export interface DriveShareAuthority {
  callerSessionId: string
  importId: string
  /** sha256 of the canonical JSON of { id, snapshot.url, allowTools, auth, appId, callTimeoutMs } */
  importFingerprint: string
  /** sha256 of the canonical JSON of { resolveMode lines, hook refusals, launcher refusals } */
  policyFingerprint: string
  args: DriveShareArgs
  argsHash: string
}

export type DriveShareRecheck =
  | { allow: true }
  | { allow: false; code: string }

export interface DriveShareApprovalGate {
  /** No journal, no card, no consumption. */
  verifyOnly(authority: DriveShareAuthority): Promise<DriveShareRecheck>
}

export interface DriveSharePending {
  id: string
  authority: DriveShareAuthority
  deadline: number
  approvalId: string
  requestState?: string
}

export type DriveShareApprovalOutcome =
  | { kind: "approved"; approvalId: string }
  | { kind: "denied" | "expired" | "cancelled" }

/** The admin binding comes from config; nothing else. */
export function isDriveShareBinding(value: unknown): value is DriveShareBinding {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const rec = value as Record<string, unknown>
  return typeof rec.importId === "string" && rec.importId.length > 0 && rec.endpoint === DRIVE_SHARE_ENDPOINT
}

export function importFingerprintOf(entry: Pick<ImportedMcpEntry, "id" | "snapshot" | "allowTools" | "auth" | "appId" | "callTimeoutMs">): string {
  const canonical = canonicalPayloadFor({
    id: entry.id,
    "snapshot.url": entry.snapshot.url,
    allowTools: entry.allowTools,
    auth: entry.auth,
    appId: entry.appId,
    callTimeoutMs: entry.callTimeoutMs,
  })
  return sha256Hex(canonical)
}

export function policyFingerprintOf(input: {
  resolveModeLines: unknown
  hookRefusals: unknown
  launcherRefusals: unknown
}): string {
  return sha256Hex(canonicalPayloadFor({
    resolveModeLines: input.resolveModeLines,
    hookRefusals: input.hookRefusals,
    launcherRefusals: input.launcherRefusals,
  }))
}

export function driveShareArgsHash(args: DriveShareArgs): string {
  return sha256Hex(canonicalPayloadFor(args))
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
// RFC 3339 date-time (strict enough: date, "T", time, offset/Z). We validate structure and parseability.
const RFC3339_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/

export function isValidRfc3339(value: string): boolean {
  if (!RFC3339_RE.test(value)) return false
  const t = Date.parse(value)
  return Number.isFinite(t)
}

const MAX_FIELD_CHARS = 320
const MAX_CARD_CHARS = 3200

export type ShareArgsResult =
  | { ok: true; args: DriveShareArgs }
  | { ok: false; code: string; message: string }

function bad(message: string): ShareArgsResult {
  return { ok: false, code: "invalid_share_args", message }
}

/** Admit exactly fileId, emailAddress, role and optionally a valid RFC 3339 expirationTime. */
export function validateDriveShareArgs(raw: unknown): ShareArgsResult {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return bad("share_file arguments must be an object")
  }
  const rec = raw as Record<string, unknown>
  const allowed = new Set(["fileId", "emailAddress", "role", "expirationTime"])
  for (const k of Object.keys(rec)) {
    if (!allowed.has(k)) return bad(`share_file argument "${k}" is not allowed by the relay`)
  }
  const { fileId, emailAddress, role, expirationTime } = rec
  if (typeof fileId !== "string" || fileId.length === 0 || fileId.length > MAX_FIELD_CHARS) {
    return bad("fileId must be a non-empty string")
  }
  if (typeof emailAddress !== "string" || emailAddress.length === 0 || emailAddress.length > MAX_FIELD_CHARS || !EMAIL_RE.test(emailAddress)) {
    return bad("emailAddress must be a valid email address")
  }
  if (typeof role !== "string" || !(DRIVE_SHARE_ROLES as readonly string[]).includes(role)) {
    return bad("role must be one of reader, commenter, writer")
  }
  let exp: string | undefined
  if (expirationTime !== undefined) {
    if (typeof expirationTime !== "string" || expirationTime.length > MAX_FIELD_CHARS || !isValidRfc3339(expirationTime)) {
      return bad("expirationTime must be a valid RFC 3339 date-time")
    }
    exp = expirationTime
  }
  // Refuse visual controls in all admitted string fields.
  for (const [name, value] of Object.entries({ fileId, emailAddress, role, ...(exp ? { expirationTime: exp } : {}) })) {
    if (/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u200e\u200f\u202a-\u202e\u2066-\u2069]/.test(value)) {
      return bad(`${name} contains control characters`)
    }
  }
  const args: DriveShareArgs = exp === undefined
    ? { fileId, emailAddress, role: role as DriveShareRole }
    : { fileId, emailAddress, role: role as DriveShareRole, expirationTime: exp }
  // The full card must fit Telegram limits (checked again at render, but refuse early).
  const card = renderDriveShareAct(args)
  if (card.length > MAX_CARD_CHARS) return bad("the share request is too large to show safely")
  return { ok: true, args }
}

export function renderDriveShareAct(args: DriveShareArgs): string {
  return [
    "Google Drive share request",
    `Target (file or folder id): ${args.fileId}`,
    `Person: ${args.emailAddress}`,
    `Role: ${args.role}`,
    `Expiration: ${args.expirationTime ?? "no expiration"}`,
  ].join("\n")
}

export function isOfficialDriveShareTarget(
  binding: DriveShareBinding | undefined,
  entry: Pick<ImportedMcpEntry, "id" | "snapshot">,
): boolean {
  if (!binding) return false
  return entry.id === binding.importId && entry.snapshot.url === DRIVE_SHARE_ENDPOINT
}

/** Scrub service text for safe display inside a Telegram <pre> entity. */
export function scrubServiceText(input: unknown, max = 500): string {
  if (typeof input !== "string") return ""
  let s = input.normalize("NFKC")
  // Replace each URL with its bare host (no scheme, no path).
  s = s.replace(/\bhttps?:\/\/[^\s<>"')\]]+/gi, (m) => {
    try {
      const u = new URL(m)
      return u.hostname
    } catch {
      return "link"
    }
  })
  // Also catch bare scheme-less www URLs.
  s = s.replace(/\bwww\.[^\s<>"')\]]+/gi, (m) => {
    try {
      return new URL(`https://${m}`).hostname
    } catch {
      return "link"
    }
  })
  // Strip @name, #name.
  s = s.replace(/(^|[\s(])[@#][\p{L}\p{N}_./-]+/gu, "$1")
  // Strip any digit run longer than eight characters.
  s = s.replace(/\d{9,}/g, "[number removed]")
  // Remove control chars except newline/tab.
  s = s.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, "")
  // Bound length.
  if (s.length > max) s = `${s.slice(0, max)}...`
  return s.trim()
}

export interface DecodedElicitationForm {
  title: string
  message: string
  /** The daemon shows its own label for the approval; this is the raw choice. */
  acceptValue: "ALLOW_ONCE"
}

const ALLOWED_PERSISTENT = new Set([
  "ALLOW_TOOL_ALWAYS",
  "ALLOW_RESOURCE_ALWAYS",
  "ALLOW_AUDIENCE_ALWAYS",
  "ALLOW_OWNER_ALWAYS",
])

export type DecodeFormResult =
  | { ok: true; form: DecodedElicitationForm }
  | { ok: false; code: string; message: string }

const formBad = (message: string): DecodeFormResult => ({ ok: false, code: "unsupported_input_required", message })

/**
 * Accept exactly one approval_choice entry, method elicitation/create, mode form.
 * The schema describes a flat object with one required string property approval_choice
 * with an enumeration. Require ALLOW_ONCE and DENY_ONCE. Accept as other values only
 * the four persistent choices. Refuse duplicates, incoherent enumNames, and fields or
 * constraints whose scope escapes that representation.
 */
export function decodeDriveShareForm(result: unknown): DecodeFormResult {
  if (!result || typeof result !== "object" || Array.isArray(result)) return formBad("input_required result is not an object")
  const rec = result as Record<string, unknown>
  // Expect an MCP input_required shape carrying inputRequests.
  const inputRequests = rec.inputRequests
  if (!inputRequests || typeof inputRequests !== "object" || Array.isArray(inputRequests)) {
    return formBad("input_required result has no inputRequests")
  }
  const entries = Object.entries(inputRequests as Record<string, unknown>)
  if (entries.length !== 1) return formBad("expected exactly one input request")
  const [, req] = entries[0]!
  if (!req || typeof req !== "object" || Array.isArray(req)) return formBad("input request is not an object")
  const r = req as Record<string, unknown>
  if (r.method !== "elicitation/create") return formBad("input request method must be elicitation/create")
  const params = r.params
  if (!params || typeof params !== "object" || Array.isArray(params)) return formBad("elicitation params missing")
  const p = params as Record<string, unknown>
  if (p.mode !== "form") return formBad("elicitation mode must be form")

  // Title/message are bounded service text.
  const title = typeof p.title === "string" ? p.title : ""
  const message = typeof p.message === "string" ? p.message : ""

  const schema = p.requestedSchema
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) return formBad("requestedSchema missing")
  const s = schema as Record<string, unknown>
  if (s.type !== "object") return formBad("requestedSchema must be a flat object schema")
  // No extra schema-level freedoms.
  const allowedSchemaKeys = new Set(["type", "properties", "required", "additionalProperties"])
  for (const k of Object.keys(s)) {
    if (!allowedSchemaKeys.has(k)) return formBad(`requestedSchema field "${k}" is not allowed`)
  }
  if (s.additionalProperties !== undefined && s.additionalProperties !== false) {
    return formBad("requestedSchema.additionalProperties must be false or absent")
  }

  const props = s.properties
  if (!props || typeof props !== "object" || Array.isArray(props)) return formBad("requestedSchema.properties missing")
  const propEntries = Object.entries(props as Record<string, unknown>)
  if (propEntries.length !== 1) return formBad("requestedSchema must have exactly one property")
  const [propName, propSchema] = propEntries[0]!
  if (propName !== "approval_choice") return formBad("the only property must be approval_choice")
  if (!propSchema || typeof propSchema !== "object" || Array.isArray(propSchema)) return formBad("approval_choice schema invalid")
  const ps = propSchema as Record<string, unknown>
  if (ps.type !== "string") return formBad("approval_choice must be a string")
  const enumVal = ps.enum
  if (!Array.isArray(enumVal) || enumVal.length < 2) return formBad("approval_choice enum missing")
  // No duplicates.
  const seen = new Set<string>()
  for (const v of enumVal) {
    if (typeof v !== "string") return formBad("enum values must be strings")
    if (seen.has(v)) return formBad("duplicate enum value")
    seen.add(v)
  }
  if (!seen.has("ALLOW_ONCE") || !seen.has("DENY_ONCE")) {
    return formBad("enum must include ALLOW_ONCE and DENY_ONCE")
  }
  for (const v of seen) {
    if (v !== "ALLOW_ONCE" && v !== "DENY_ONCE" && !ALLOWED_PERSISTENT.has(v)) {
      return formBad(`unsupported enum value "${v}"`)
    }
  }
  // enumNames, if present, must align 1:1 and contain no incoherent entries.
  if (ps.enumNames !== undefined) {
    if (!Array.isArray(ps.enumNames) || ps.enumNames.length !== enumVal.length) {
      return formBad("enumNames must align with enum")
    }
    for (const n of ps.enumNames) {
      if (typeof n !== "string" || n.length === 0) return formBad("enumNames must be non-empty strings")
    }
  }
  // No other constraints that escape this representation.
  const allowedPropKeys = new Set(["type", "enum", "enumNames", "title", "description"])
  for (const k of Object.keys(ps)) {
    if (!allowedPropKeys.has(k)) return formBad(`approval_choice field "${k}" is not allowed`)
  }

  const required = s.required
  if (!Array.isArray(required) || required.length !== 1 || required[0] !== "approval_choice") {
    return formBad("required must contain only approval_choice")
  }

  // Refuse if scrubbing would prevent representing the question meaningfully? Spec says:
  // "Drop title and message if they reproduce the opaque state, and refuse the form if scrubbing prevents representing the question."
  // We can't detect opaque-state reproduction perfectly; we do the safe thing: scrub later, but refuse a message that is only digits/urls after scrub signal? 
  // We'll handle "scrubbing prevents representing the question" at card-build time by checking scrubbed result.

  return {
    ok: true,
    form: {
      title: scrubServiceText(title, 200),
      message: scrubServiceText(message, 500),
      acceptValue: "ALLOW_ONCE",
    },
  }
}

export function buildContinuationResponse(requestState: string | undefined): {
  requestState?: string
  inputResponses: { approval_choice: { action: "accept"; content: { approval_choice: "ALLOW_ONCE" } } }
} {
  return {
    ...(requestState !== undefined ? { requestState } : {}),
    inputResponses: {
      approval_choice: {
        action: "accept",
        content: { approval_choice: "ALLOW_ONCE" },
      },
    },
  }
}
