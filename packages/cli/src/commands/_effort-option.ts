/**
 * Map the discrete `effort` spawn field onto the option id the harness
 * manifest actually declares.
 *
 * Most harnesses declare an `effort` option; codex declares
 * `reasoning_effort` instead. Writing `config.options.effort` blindly makes
 * `composeSpawn` reject the spawn with `unknown_option` for those harnesses.
 */

/** Option ids that carry the effort axis, in preference order. */
const EFFORT_OPTION_IDS = ["effort", "reasoning_effort"] as const

/** Levels a harness may not know, folded onto the closest common one. */
const REASONING_EFFORT_FALLBACK: Record<string, string> = {
  max: "xhigh",
  ultracode: "xhigh",
}

export function resolveEffortOption(
  declaredOptionIds: readonly string[],
  effort: string
): { id: string; value: string } | undefined {
  const id = EFFORT_OPTION_IDS.find(candidate =>
    declaredOptionIds.includes(candidate)
  )
  if (!id) return undefined
  if (id === "effort") return { id, value: effort }
  return { id, value: REASONING_EFFORT_FALLBACK[effort] ?? effort }
}
