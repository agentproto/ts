/**
 * A person's consent to run an agent routine, kept by the daemon (never in the
 * card: an `enabled: true` in a card is not consent).
 *
 * Consent is stored under the routine's full name (`agent:<cardKey>/<id>`) next
 * to a fingerprint of what the person agreed to: the schedule and the target
 * (not the description). A card that changes either no longer matches, so the
 * routine goes back off and the change is recorded as `revoked`. Consent for a
 * card that disappears is kept, so the same card coming back unchanged is on again.
 *
 * File shape: `{ consent: { [name]: { fingerprint, at } }, revoked: { [name]: { at, reason } } }`,
 * written atomically (temp file + rename), like the reconciler state.
 */

import { createHash } from "node:crypto"
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"
import type { RoutineFrontmatter } from "@agentproto/routine"

export interface AgentRoutineConsent {
  consent: Map<string, { fingerprint: string; at: string }>
  /** Routines switched back off because their schedule or target changed in the card. */
  revoked: Map<string, { at: string; reason: string }>
}

const stable = (value: unknown): unknown =>
  Array.isArray(value)
    ? value.map(stable)
    : value && typeof value === "object"
      ? Object.fromEntries(Object.keys(value).sort().map(k => [k, stable((value as Record<string, unknown>)[k])]))
      : value

/** Fingerprint of the schedule and the target: what a person consents to. The description is not part of it. */
export function agentRoutineFingerprint(frontmatter: Pick<RoutineFrontmatter, "schedule" | "target">): string {
  return createHash("sha256").update(JSON.stringify(stable({ schedule: frontmatter.schedule, target: frontmatter.target }))).digest("hex")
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

/** What `routine_set_enabled` and `POST /routine-defs/:ref/enabled` accept: `ref` and a boolean `enabled`, nothing else. */
export function parseSetEnabledInput(input: unknown): { ok: true; ref: string; enabled: boolean } | { ok: false; message: string } {
  if (!input || typeof input !== "object" || Array.isArray(input)) return { ok: false, message: "input must be { ref: string, enabled: boolean }" }
  const { ref, enabled, ...rest } = input as Record<string, unknown>
  const extra = Object.keys(rest)
  if (extra.length > 0) return { ok: false, message: `unknown field(s): ${extra.join(", ")}; only ref and enabled are accepted` }
  if (typeof ref !== "string" || ref === "") return { ok: false, message: "ref must be a non-empty string" }
  if (typeof enabled !== "boolean") return { ok: false, message: "enabled must be a boolean" }
  return { ok: true, ref, enabled }
}
