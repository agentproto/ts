/**
 * Layered worktree-gc rules — one vocabulary, three layers, merged in order:
 *
 *   1. built-in defaults  (`DEFAULT_GC_IGNORED_ARTIFACTS`, the default idle window)
 *   2. host-level global  (`$AGENTPROTO_HOME/gc-rules.json`, default `~/.agentproto/`)
 *   3. workspace          (`worktree.gc` in the repo's `agentproto.json`, read from
 *                          the committed base ref — see config.ts SECURITY note)
 *
 * Merge semantics (later layers win, composably):
 *   - `ignoredArtifacts` is ADDITIVE: each layer's list is appended (deduped)
 *     to the layers below. A layer that sets `replaceIgnoredArtifacts: true`
 *     discards everything below it and starts from its own list (`[]` + replace
 *     = "every ignored file is precious").
 *   - `minIdleHours` and `activeMinutes` are scalars: the last layer that sets
 *     them wins. `activeMinutes` (explicit) beats `minIdleHours` (converted ×60).
 *
 * Explicit per-call inputs (`--ignored-artifacts`, `worktree_gc` params) still
 * take precedence over all layers; the layers only replace the defaults.
 */
import { readFile } from "node:fs/promises"
import { homedir } from "node:os"
import { resolve } from "node:path"
import { z } from "zod"
import { DEFAULT_GC_IGNORED_ARTIFACTS } from "./ignored-artifacts.js"

export const GC_RULES_FILENAME = "gc-rules.json"

export const gcRulesSchema = z.object({
  /** Globs of reconstructible gitignored entries: basenames (`dist`, `*.log`) or relative path globs (`envs/**\/.env.local`). */
  ignoredArtifacts: z.array(z.string().min(1)).optional(),
  /** Drop the lower layers' artifact lists instead of extending them. */
  replaceIgnoredArtifacts: z.boolean().optional(),
  /** Hours a worktree must have been idle before gc may touch it. */
  minIdleHours: z.number().nonnegative().optional(),
  /** Same guard in minutes; wins over `minIdleHours` when both are set. */
  activeMinutes: z.number().int().nonnegative().optional(),
})

export type GcRules = z.infer<typeof gcRulesSchema>

export interface ResolvedGcRules {
  ignoredArtifacts: string[]
  minIdleHours?: number
  activeMinutes?: number
}

/** Fold `overlay` onto `base` (see the module doc for the semantics). */
export function mergeGcRules(base: ResolvedGcRules, overlay: GcRules | null | undefined): ResolvedGcRules {
  if (!overlay) return base
  const added = overlay.ignoredArtifacts ?? []
  const ignoredArtifacts = overlay.replaceIgnoredArtifacts
    ? [...new Set(added)]
    : [...new Set([...base.ignoredArtifacts, ...added])]
  const merged: ResolvedGcRules = { ignoredArtifacts }
  const minIdleHours = overlay.minIdleHours ?? base.minIdleHours
  const activeMinutes = overlay.activeMinutes ?? base.activeMinutes
  if (minIdleHours !== undefined) merged.minIdleHours = minIdleHours
  if (activeMinutes !== undefined) merged.activeMinutes = activeMinutes
  return merged
}

/** defaults → each layer in order (typically `[global, workspace]`). */
export function resolveGcRules(layers: ReadonlyArray<GcRules | null | undefined>): ResolvedGcRules {
  return layers.reduce<ResolvedGcRules>(mergeGcRules, { ignoredArtifacts: [...DEFAULT_GC_IGNORED_ARTIFACTS] })
}

/** The `activeMinutes` the engine should use: explicit minutes, else idle hours ×60, else `undefined` (engine default). */
export function effectiveActiveMinutes(rules: ResolvedGcRules): number | undefined {
  if (rules.activeMinutes !== undefined) return rules.activeMinutes
  return rules.minIdleHours !== undefined ? Math.round(rules.minIdleHours * 60) : undefined
}

/**
 * Host-level layer: `$AGENTPROTO_HOME/gc-rules.json`. Missing file → `null`.
 * A malformed file throws (a typo must not silently fall back to weaker rules).
 */
export async function loadGlobalGcRules(
  home: string = process.env.AGENTPROTO_HOME || resolve(homedir(), ".agentproto"),
): Promise<GcRules | null> {
  const file = resolve(home, GC_RULES_FILENAME)
  let raw: string
  try {
    raw = await readFile(file, "utf8")
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null
    throw err
  }
  const parsed = gcRulesSchema.safeParse(JSON.parse(raw))
  if (!parsed.success) {
    throw new Error(`${file} failed validation: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`)
  }
  return parsed.data
}
