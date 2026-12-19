/**
 * ONE classifier for "where did this session run", shared by every surface
 * that needs the answer — the usage rollup's `type` dimension and the Langfuse
 * tracer's `sessionOriginType` label both route through {@link deriveSessionType}
 * here, so the two can never drift apart again.
 *
 * This module is a LEAF on purpose: no imports, no I/O, no clock. It reads
 * fields that already exist on a session descriptor and nothing else.
 *
 * CANONICAL RULES, in order — the first match wins:
 *
 *   1. `origin`, trimmed and lowercased, starts with `ci:`      → `ci`
 *   2. `origin`, trimmed and lowercased, starts with `sandbox:` → `sandbox`
 *   3. any `sandbox*` field (`sandboxId`, `sandboxDeliveryTarget`,
 *      `sandboxConfig`, `sandboxRepoRoot`, `sandboxTeardown`,
 *      `sandboxDelivery`, …) that is present AND non-null AND not an empty
 *      string → `sandbox`
 *   4. anything else — absent origin, unknown origin, null/empty sandbox
 *      fields → `local`
 *
 * "Present" means non-null: a descriptor carrying `sandboxDeliveryTarget: null`
 * is `local`, not `sandbox`, because a null field is a cleared field, not a
 * coordinate. Step 3 is a key scan rather than a fixed field list so a new
 * `sandbox*` descriptor field classifies correctly without touching this file.
 *
 * Rule 1 wins over rule 3: a `ci:` origin on a descriptor that also carries
 * sandbox coordinates is `ci` — the session ran on CI's runner, and the
 * coordinates are what CI used to get there.
 */

/** Where a session ran. Derived, never persisted as its own field. */
export type SessionType = "local" | "sandbox" | "ci"

/** The descriptor signals {@link deriveSessionType} reads. The `sandbox*` index
 *  signature declares the rest of the family the classifier accepts — a
 *  descriptor's `sandboxConfig`, `sandboxRepoRoot`, `sandboxTeardown`,
 *  `sandboxDelivery`, … — so the type follows the rule instead of listing only
 *  two of the keys the rule reads. */
export interface SessionTypeSignals {
  origin?: string
  sandboxId?: string
  sandboxDeliveryTarget?: unknown
  /** Any other `sandbox*` descriptor field (config, repo root, teardown, delivery…). */
  [key: `sandbox${string}`]: unknown
}

/** A `sandbox*` field counts as a coordinate only when it carries a value:
 *  absent, null, and empty/whitespace-only strings are all "no coordinate". */
function isSandboxSignal(key: string, value: unknown): boolean {
  if (!key.startsWith("sandbox")) return false
  if (value === undefined || value === null) return false
  if (typeof value === "string" && value.trim() === "") return false
  return true
}

/**
 * Derive `local | sandbox | ci` from descriptor fields that already exist — no
 * new persisted `type` field, no migration, and historical descriptors classify
 * the same way as fresh ones. Rules are documented on this module.
 *
 * `desc` is `object`, not {@link SessionTypeSignals}, on purpose: the callers
 * pass a `SessionDescriptor` (an INTERFACE), and an interface does not satisfy
 * an index-signature parameter — not `SessionTypeSignals`, and not
 * `Record<string, unknown>` either. Widening here keeps the cast to `object`
 * once, in {@link asSignals}, instead of at every call site.
 */
export function deriveSessionType(desc: object): SessionType {
  const signals = asSignals(desc)
  const origin = typeof signals.origin === "string" ? signals.origin.trim().toLowerCase() : ""
  if (origin.startsWith("ci:")) return "ci"
  if (origin.startsWith("sandbox:")) return "sandbox"
  for (const [key, value] of Object.entries(desc)) {
    if (isSandboxSignal(key, value)) return "sandbox"
  }
  return "local"
}

/** The one place the descriptor is read through {@link SessionTypeSignals}. */
function asSignals(desc: object): SessionTypeSignals {
  return desc as SessionTypeSignals
}
