/**
 * A person's consent to run an agent routine, kept by the daemon (never in the
 * card: an `enabled: true` in a card is not consent).
 *
 * Consent is stored under the routine's full name (`agent:<cardKey>/<id>`) next
 * to a fingerprint of what the person agreed to: the schedule and the target
 * (not the description) and, for a workflow target, of the file it points to. A card that changes either no longer matches, so the
 * routine goes back off and the change is recorded as `revoked`. Consent for a
 * card that disappears is kept, so the same card coming back unchanged is on again.
 *
 * File shape: `{ consent: { [name]: { fingerprint, at } }, revoked: { [name]: { at, reason } } }`,
 * written atomically (temp file + rename), like the reconciler state.
 */

import { createHash } from "node:crypto"
import { mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"
import type { RoutineFrontmatter } from "@agentproto/routine"

export interface AgentRoutineConsent {
  consent: Map<string, { fingerprint: string; at: string }>
  /** Routines switched back off because their schedule, target or resolved workflow file (content hash or symlink) changed. */
  revoked: Map<string, { at: string; reason: string }>
}

const stable = (value: unknown): unknown =>
  Array.isArray(value)
    ? value.map(stable)
    : value && typeof value === "object"
      ? Object.fromEntries(Object.keys(value).sort().map(k => [k, stable((value as Record<string, unknown>)[k])]))
      : value

const sha = (text: string | Buffer): string => createHash("sha256").update(text).digest("hex")

/** What a workflow target points to, right now: a digest of its resolved file, or why there is none. */
export type TargetFileState = { realpath: string; sha256: string } | "missing" | "unresolved" | undefined

/** Reads the file a workflow target points to: its real path (a swapped link changes it) and its content. */
export function workflowFileState(path: string): TargetFileState {
  try {
    const real = realpathSync(path)
    return { realpath: real, sha256: sha(readFileSync(real)) }
  } catch {
    return "missing"
  }
}

/**
 * Fingerprint of what a person consents to: `v1:<definition>:<file>`. The definition is the schedule and the
 * target as written (not the description). The file part covers what a workflow target points to (its real
 * path and content hash), so editing the workflow, or swapping a link, changes it. `-` means no file
 * (a tool or agent target: the target as written is all there is), `unresolved` that the target does not
 * resolve at the moment, `missing` that it resolves to a file that cannot be read.
 */
export function fingerprintFilePart(file?: TargetFileState): string {
  return file === undefined ? "-" : typeof file === "string" ? file : sha(`${file.realpath}\n${file.sha256}`)
}

export function agentRoutineFingerprint(frontmatter: Pick<RoutineFrontmatter, "schedule" | "target">, file?: TargetFileState): string {
  const part = fingerprintFilePart(file)
  return `v1:${sha(JSON.stringify(stable({ schedule: frontmatter.schedule, target: frontmatter.target })))}:${part}`
}

/**
 * `changed`: the person must consent again. `held`: only the target stopped resolving (an app lost a bundled
 * workflow, say): the consent stands and an existing cron is kept, the reconcile reports it.
 */
export function compareFingerprint(stored: string, current: string): "same" | "changed" | "held" {
  if (stored === current) return "same"
  const [sv, sd] = stored.split(":")
  const [cv, cd, cf] = current.split(":")
  return sv === cv && sd === cd && cf === "unresolved" ? "held" : "changed"
}

export function loadAgentRoutineConsent(path: string | undefined): AgentRoutineConsent {
  const state: AgentRoutineConsent = { consent: new Map(), revoked: new Map() }
  if (!path) return state
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as { consent?: unknown; revoked?: unknown } | null
    for (const [name, v] of Object.entries((parsed?.consent && typeof parsed.consent === "object" ? parsed.consent : {}) as Record<string, unknown>)) {
      const e = v as { fingerprint?: unknown; at?: unknown } | null
      if (typeof e?.fingerprint === "string") state.consent.set(name, { fingerprint: e.fingerprint, at: typeof e.at === "string" ? e.at : "" })
    }
    for (const [name, v] of Object.entries((parsed?.revoked && typeof parsed.revoked === "object" ? parsed.revoked : {}) as Record<string, unknown>)) {
      const e = v as { at?: unknown; reason?: unknown } | null
      if (typeof e?.reason === "string") state.revoked.set(name, { at: typeof e.at === "string" ? e.at : "", reason: e.reason })
    }
  } catch {
    // Missing or unreadable: nothing is consented to.
  }
  return state
}

export function saveAgentRoutineConsent(path: string | undefined, state: AgentRoutineConsent): void {
  if (!path) return
  try {
    mkdirSync(dirname(path), { recursive: true })
    const tmp = `${path}.tmp.${process.pid}`
    writeFileSync(tmp, JSON.stringify({ consent: Object.fromEntries([...state.consent].sort()), revoked: Object.fromEntries([...state.revoked].sort()) }, null, 2) + "\n", "utf8")
    renameSync(tmp, path)
  } catch {
    // Best-effort, like the reconciler state.
  }
}

/** What `routine_set_enabled` and `POST /routine-defs/:ref/enabled` accept: `ref`, a boolean `enabled` and an optional `fingerprint`, nothing else. */
export function parseSetEnabledInput(input: unknown): { ok: true; ref: string; enabled: boolean; fingerprint?: string } | { ok: false; message: string } {
  if (!input || typeof input !== "object" || Array.isArray(input)) return { ok: false, message: "input must be { ref: string, enabled: boolean, fingerprint?: string }" }
  const { ref, enabled, fingerprint, ...rest } = input as Record<string, unknown>
  const extra = Object.keys(rest)
  if (extra.length > 0) return { ok: false, message: `unknown field(s): ${extra.join(", ")}; only ref, enabled and fingerprint are accepted` }
  if (typeof ref !== "string" || ref === "") return { ok: false, message: "ref must be a non-empty string" }
  if (typeof enabled !== "boolean") return { ok: false, message: "enabled must be a boolean" }
  if (fingerprint !== undefined && (typeof fingerprint !== "string" || fingerprint === "")) return { ok: false, message: "fingerprint must be a non-empty string" }
  return { ok: true, ref, enabled, ...(fingerprint !== undefined ? { fingerprint } : {}) }
}
