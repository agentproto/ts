/**
 * Map the discrete `effort` spawn field onto the option the harness
 * manifest actually declares.
 *
 * Most harnesses declare an `effort` option; codex declares
 * `reasoning_effort` instead. Writing `config.options.effort` blindly makes
 * `composeSpawn` reject the spawn with `unknown_option` for those harnesses.
 * The declared option's enum, when present, is honoured too: levels the
 * harness does not know (e.g. `max`/`ultracode` on pi, `ultracode` on
 * hermes) fold down onto the closest declared level instead of failing
 * `validateOptionValue`.
 */

import type { AgentCliOption } from "@agentproto/harness"

/** Option ids that carry the effort axis, in preference order. */
const EFFORT_OPTION_IDS = ["effort", "reasoning_effort"] as const

/** Canonical effort levels, ascending. Used to fold onto a declared enum. */
const EFFORT_LEVELS = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultracode",
] as const

type EffortOptionDeclaration = Pick<AgentCliOption, "id" | "enum">

/**
 * Fold an effort label down onto the closest level the declared enum accepts.
 * Unknown labels and enums with nothing lower are passed through unchanged so
 * `composeSpawn` reports its clear `option_enum_violation`.
 */
function clampToDeclaredEnum(effort: string, allowed: readonly string[]): string {
  if (allowed.includes(effort)) return effort
  const rank = EFFORT_LEVELS.indexOf(effort as (typeof EFFORT_LEVELS)[number])
  if (rank < 0) return effort
  for (let i = rank - 1; i >= 0; i--) {
    const candidate = EFFORT_LEVELS[i]!
    if (allowed.includes(candidate)) return candidate
  }
  return effort
}

/**
 * Resolve the manifest option that carries effort for this harness. Returns
 * `undefined` when the harness declares no effort axis — callers must surface
 * that explicitly rather than silently dropping an operator-pinned effort.
 */
export function resolveEffortOption(
  declaredOptions: readonly EffortOptionDeclaration[],
  effort: string
): { id: string; value: string } | undefined {
  for (const candidate of EFFORT_OPTION_IDS) {
    const option = declaredOptions.find(o => o.id === candidate)
    if (!option) continue
    const value = option.enum?.length
      ? clampToDeclaredEnum(effort, option.enum)
      : effort
    return { id: option.id, value }
  }
  return undefined
}
