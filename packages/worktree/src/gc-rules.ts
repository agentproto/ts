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
 *     them wins. `minIdleHours` and `activeMinutes` are alternative guards: a layer setting either replaces the lower layers' choice. `minIdleHours` (when set) drives the idle window, judged on commits and tracked/untracked file mtimes — never the git index; an explicit per-call `activeMinutes` overrides it.
 *   - `mergedIdleHours` shortens `minIdleHours` for a finished worktree (PR
 *     merged, clean, no session). It belongs to the layer that set the window:
 *     a higher layer setting `minIdleHours` or `activeMinutes` alone clears it.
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
  /** Shorter window for a worktree whose PR is merged, whose tree is clean and that no session uses. Only read with `minIdleHours`. */
  mergedIdleHours: z.number().nonnegative().optional(),
  /** Legacy index-mtime guard in minutes. Within one layer `minIdleHours` wins if both are set; a higher layer that sets either one replaces the lower layers' choice. */
  activeMinutes: z.number().int().nonnegative().optional(),
})

export type GcRules = z.infer<typeof gcRulesSchema>

export interface ResolvedGcRules {
  ignoredArtifacts: string[]
  minIdleHours?: number
  mergedIdleHours?: number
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
  // The two scalars are alternative idle guards: a layer that sets one takes the
  // decision from the layers below (it clears the other); a layer that sets both
  // gets `minIdleHours` (the content-based window) as the effective guard.
  const setsIdle = overlay.minIdleHours !== undefined
  const setsActive = overlay.activeMinutes !== undefined
  const minIdleHours = setsIdle ? overlay.minIdleHours : setsActive ? undefined : base.minIdleHours
  const activeMinutes = setsActive ? overlay.activeMinutes : setsIdle ? undefined : base.activeMinutes
  // A layer that sets a guard without `mergedIdleHours` asks for that guard on
  // every worktree: a shorter window from a lower layer must not survive it.
  const mergedIdleHours = overlay.mergedIdleHours ?? (setsIdle || setsActive ? undefined : base.mergedIdleHours)
  if (minIdleHours !== undefined) merged.minIdleHours = minIdleHours
  if (mergedIdleHours !== undefined) merged.mergedIdleHours = mergedIdleHours
  if (activeMinutes !== undefined) merged.activeMinutes = activeMinutes
  return merged
}

/** defaults → each layer in order (typically `[global, workspace]`). */
export function resolveGcRules(layers: ReadonlyArray<GcRules | null | undefined>): ResolvedGcRules {
  return layers.reduce<ResolvedGcRules>(mergeGcRules, { ignoredArtifacts: [...DEFAULT_GC_IGNORED_ARTIFACTS] })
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
