/**
 * User-owned spawn presets.
 *
 * This is deliberately separate from `preset-tools.ts`: provider presets are
 * static gateway definitions shipped by packages, while a UserPreset is a
 * private saved combination of the orthogonal session-config axes.
 */

import { agentprotoHome } from "./agentproto-home.js"
import { writeFileAtomic } from "./automation/atomic-write.js"
import { lstat, mkdir, readFile, realpath } from "node:fs/promises"
import { join, resolve } from "node:path"
import { z } from "zod"
import type {
  ContextProfile,
  EffortLevel,
  Posture,
  RouteSpec,
  SessionConfig,
} from "./config/session-config.js"
import type { SpawnBrowserMode } from "./browser/mount.js"
import type { SessionDescriptor } from "./sessions/types.js"
import { turnRetryInputSchema, type TurnRetryInput } from "./lifecycle/turn-retry-policy.js"
import { modelPolicyInputSchema, type ModelPolicy } from "./model-policy.js"
import {
  defaultPresetFor,
  presetChain,
  SessionPresetResolutionError,
} from "./sessions/preset-resolver.js"

const effortSchema = z.enum(["low", "medium", "high", "xhigh", "max", "ultracode"])
const postureSchema = z.union([
  z.enum(["default", "plan", "accept-edits", "bypass", "read-only"]),
  z.object({ harnessModeId: z.string().min(1) }),
])
const routeSchema = z.object({
  gateway: z.string().min(1),
  baseUrl: z.string().url().optional(),
})

/** A reusable, user-scoped subset of the spawn/session config axes. */
export interface UserPreset extends Partial<SessionConfig> {
  /** Stable machine-local id, e.g. `fast-deepseek`. */
  id: string
  /** Human-readable name shown by CLI and editor pickers. */
  label: string
  /** @deprecated Alias of `harness`, kept as a mirrored duplicate for old
   *  readers; removed in the next major of @agentproto/runtime. */
  adapter?: string
  /** Harness to use (canonical). Omitted means the caller selects one. */
  harness?: string
  model?: string
  route?: RouteSpec
  access?: { profileRef?: string }
  posture?: Posture
  effort?: EffortLevel
  contextProfile?: ContextProfile
  /** Working directory the favorite pins to. When set, a spawn from this
   *  preset lands here regardless of the caller's active folder — the axis
   *  that makes a favorite fully location-pinned (true zero-input). Omitted
   *  means the caller's cwd ladder resolves it as before. */
  cwd?: string
  /** Skills to preload for a spawn from this preset — the same axis as
   *  `SpawnAgentSessionInput.skills`. Omitted means the adapter/defaults
   *  decide. */
  skills?: string[]
  /** Capability bundle ids (`bundle_list`) for a spawn from this preset — the
   *  same axis as `SpawnAgentSessionInput.bundles`. Omitted means the
   *  adapter/defaults decide. */
  bundles?: string[]
  /** `agent_start.browser` for spawns from this preset. Ranks below the
   *  role's own default (see `resolveBrowserMode`). */
  browser?: SpawnBrowserMode
  /** `agent_start.turnRetry` for spawns from this preset (opt-in retry of a
   *  turn that failed on a transient provider error). An explicit
   *  `turnRetry` on the spawn wins. */
  turnRetry?: TurnRetryInput
  /** Discovery tags; unioned with the request's when this preset resolves. */
  tags?: string[]
  /** Other session presets applied first, left to right. A missing target or
   *  a cycle is rejected at save time. */
  extends?: string[]
  /** Harness slug this preset is the default for. At most one preset per
   *  harness; a second one is rejected at save time. */
  defaultFor?: string
  /** This implementation's form of the AIP-38 policy (the preset's policy).
   *  Composes with the request's: both apply. */
  modelPolicy?: ModelPolicy
  /** Harness-native options not covered by an axis; merged key by key. */
  options?: Record<string, unknown>
  /** Nested form of the same axes, accepted on input for AIP-46 callers. Flat
   *  fields win when both name an axis. The store persists the flattened
   *  form. */
  config?: Partial<SessionConfig> & { options?: Record<string, unknown> }
  /** ISO 8601 timestamp of the last spawn that resolved a `presetId` to this
   *  preset (agent_start, `/sessions/agent`, `/sessions/chat` — stamped once
   *  in `spawnAgentSession`, the shared core all three route through). Never
   *  set by a caller directly; `saveUserPreset` preserves the existing value
   *  across an edit unless the write explicitly overrides it. Absent for a
   *  preset that has never been used to spawn. */
  lastUsedAt?: string
  /** Free text: the rule this preset encodes. Saving replaces the whole
   *  preset, so a save that omits `note` removes it. */
  note?: string
  /** ISO 8601 date or datetime: when `note` was set. */
  notedAt?: string
}

const presetConfigSchema = z.object({
  harness: z.string().min(1).optional(),
  model: z.string().min(1).optional(),
  route: routeSchema.optional(),
  access: z.object({ profileRef: z.string().min(1).optional() }).optional(),
  posture: postureSchema.optional(),
  effort: effortSchema.optional(),
  contextProfile: z.string().min(1).optional(),
  cwd: z.string().min(1).optional(),
  skills: z.array(z.string().min(1)).optional(),
  bundles: z.array(z.string().min(1)).optional(),
  browser: z.union([z.literal("headless"), z.literal(false)]).optional(),
  options: z.record(z.string(), z.unknown()).optional(),
  turnRetry: turnRetryInputSchema.optional(),
})

export const userPresetSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/),
  label: z.string().min(1),
  adapter: z
    .string()
    .min(1)
    .optional()
    .describe("Deprecated alias of `harness`; removed in the next major of @agentproto/runtime."),
  harness: z.string().min(1).optional().describe("Harness slug this preset spawns."),
  model: z.string().min(1).optional(),
  route: routeSchema.optional(),
  access: z.object({ profileRef: z.string().min(1).optional() }).optional(),
  posture: postureSchema.optional(),
  effort: effortSchema.optional(),
  contextProfile: z.string().min(1).optional(),
  cwd: z.string().min(1).optional(),
  skills: z.array(z.string().min(1)).optional(),
  bundles: z.array(z.string().min(1)).optional(),
  browser: z.union([z.literal("headless"), z.literal(false)]).optional(),
  turnRetry: turnRetryInputSchema.optional(),
  tags: z.array(z.string().min(1)).optional(),
  extends: z.array(z.string().min(1)).optional(),
  defaultFor: z.string().min(1).optional(),
  modelPolicy: modelPolicyInputSchema.optional(),
  options: z.record(z.string(), z.unknown()).optional(),
  config: presetConfigSchema.optional(),
  lastUsedAt: z.string().min(1).optional(),
  note: z.string().optional().describe("Free text: the rule this favorite encodes."),
  notedAt: z.string().min(1).optional().describe("ISO 8601 date or datetime: when `note` was set."),
}) satisfies z.ZodType<UserPreset>

const userPresetsFileSchema = z.object({
  version: z.literal(1),
  presets: z.array(userPresetSchema),
})

export type UserPresetsFile = {
  version: 1
  presets: UserPreset[]
}

/** A save-time invariant failure: a typed, actionable error rather than a
 *  generic parse message. */
export class UserPresetValidationError extends Error {
  constructor(
    readonly code: "unknown_extends" | "extends_cycle" | "duplicate_default_for" | "invalid_noted_at",
    message: string,
  ) {
    super(message)
    this.name = "UserPresetValidationError"
  }
}

/** Flatten the optional nested `config` under the flat fields. The flat field
 *  wins when both name an axis, per the AIP-46 migration note. */
export function normalizeUserPreset(input: UserPreset): UserPreset {
  return mirrorPresetHarness(flattenPresetConfig(input))
}

function flattenPresetConfig(input: UserPreset): UserPreset {
  if (!input.config) return input
  const { config, ...flat } = input
  const options =
    config.options || flat.options
      ? { ...(config.options ?? {}), ...(flat.options ?? {}) }
      : undefined
  return {
    ...config,
    ...flat,
    ...(options ? { options } : {}),
  } as UserPreset
}

/** `harness` is canonical: resolved as `harness ?? adapter`, then mirrored
 *  into the deprecated `adapter` so a reader of either key sees the same
 *  slug. A preset saved by an older daemon (only `adapter`) loads as such. */
function mirrorPresetHarness(preset: UserPreset): UserPreset {
  const harness = preset.harness ?? preset.adapter
  if (!harness) return preset
  return { ...preset, harness, adapter: harness }
}

function validateSessionPresets(presets: readonly UserPreset[]): void {
  for (const preset of presets) {
    try {
      presetChain(preset.id, presets)
    } catch (err) {
      if (err instanceof SessionPresetResolutionError) {
        throw new UserPresetValidationError(err.code, err.message)
      }
      throw err
    }
  }
  const defaults = new Map<string, string>()
  for (const preset of presets) {
    if (!preset.defaultFor) continue
    const existing = defaults.get(preset.defaultFor)
    if (existing && existing !== preset.id) {
      throw new UserPresetValidationError(
        "duplicate_default_for",
        `harness "${preset.defaultFor}" already has default session preset ` +
          `"${existing}"; "${preset.id}" cannot be a second default`,
      )
    }
    defaults.set(preset.defaultFor, preset.id)
  }
}

function emptyFile(): UserPresetsFile {
  return { version: 1, presets: [] }
}

export function userPresetsPath(): string {
  return resolve(agentprotoHome(), "presets.json")
}

/** The presets file exists but could not be read or parsed. Mutations refuse
 *  to run on top of it: rewriting from an empty list would destroy every
 *  preset the file still holds. */
export class UserPresetsFileError extends Error {
  constructor(
    readonly path: string,
    cause: unknown,
  ) {
    const reason = cause instanceof Error ? cause.message : String(cause)
    super(
      `cannot update ${path}: the file exists but could not be read or parsed (${reason}). ` +
        `Nothing was written. Fix the file or move it aside, then retry.`,
      { cause },
    )
    this.name = "UserPresetsFileError"
  }
}

function isMissing(err: unknown): boolean {
  return (err as NodeJS.ErrnoException | undefined)?.code === "ENOENT"
}

/** Strict read for read-modify-write cycles: an absent file is an empty list,
 *  any other failure (unreadable, not JSON, wrong shape) throws. */
async function readUserPresetsStrict(): Promise<UserPresetsFile> {
  const path = userPresetsPath()
  let raw: string
  try {
    raw = await readFile(path, "utf8")
  } catch (err) {
    if (isMissing(err)) return emptyFile()
    throw new UserPresetsFileError(path, err)
  }
  try {
    const parsed = userPresetsFileSchema.parse(JSON.parse(raw))
    return { version: 1, presets: parsed.presets.map(normalizeUserPreset) }
  } catch (err) {
    throw new UserPresetsFileError(path, err)
  }
}

/** Simple reads: a missing or malformed file is treated as empty, so a bad
 *  preset file never prevents the daemon from starting. Mutations do not use
 *  this: they go through the strict read and never overwrite such a file. */
export async function loadUserPresets(): Promise<UserPresetsFile> {
  try {
    return await readUserPresetsStrict()
  } catch {
    return emptyFile()
  }
}

/** Where an atomic write must land. A symlink is followed so the link stays
 *  and its target is replaced. Only a path that really does not exist falls
 *  back to itself; a symlink whose target is missing is refused (renaming
 *  over it would swap the link for a regular file), and any other failure
 *  (access denied, loop) propagates. */
async function resolveWriteTarget(path: string): Promise<string> {
  try {
    return await realpath(path)
  } catch (err) {
    if (!isMissing(err)) throw err
  }
  try {
    if ((await lstat(path)).isSymbolicLink()) {
      throw new Error(
        `cannot update ${path}: it is a symbolic link whose target does not exist. ` +
          `Nothing was written. Create the target file or remove the link, then retry.`,
      )
    }
  } catch (err) {
    if (!isMissing(err)) throw err
  }
  return path
}

/** Replace the file in one atomic rename, so a concurrent reader sees the
 *  previous complete file or the new one, never an empty or partial one. If
 *  the path is a symlink, the file it points to is replaced and the link
 *  stays. */
async function writeUserPresets(file: UserPresetsFile): Promise<void> {
  const path = userPresetsPath()
  await mkdir(agentprotoHome(), { recursive: true })
  const target = await resolveWriteTarget(path)
  await writeFileAtomic(target, JSON.stringify(file, null, 2) + "\n", 0o600)
}

/** In-process write queue: every mutation is a read-modify-write, so two
 *  running at once would lose one update. Mutations chain one after another
 *  per file path (reads stay lock-free). Another process writing the same
 *  file (the CLI) is not covered by this; it is covered only by the atomic
 *  rename, which keeps the file whole but can still drop an update when both
 *  processes read before either writes. */
const mutationChains = new Map<string, Promise<unknown>>()

function withPresetsLock<T>(fn: () => Promise<T>): Promise<T> {
  const key = userPresetsPath()
  const prev = mutationChains.get(key) ?? Promise.resolve()
  const run = prev.then(fn)
  const tail = run.then(
    () => undefined,
    () => undefined,
  )
  mutationChains.set(key, tail)
  void tail.then(() => {
    if (mutationChains.get(key) === tail) mutationChains.delete(key)
  })
  return run
}

export async function listUserPresets(): Promise<UserPreset[]> {
  return (await loadUserPresets()).presets
}

export async function getUserPreset(id: string): Promise<UserPreset | undefined> {
  return (await loadUserPresets()).presets.find(preset => preset.id === id)
}

/** Write-path only: the stored schema stays lenient so a hand-edited value
 *  never makes the whole presets file unreadable. */
function isIsoDateOrDatetime(value: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})(T[\w:.+-]+)?$/.exec(value)
  if (!m || Number.isNaN(Date.parse(value))) return false
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])]
  const cal = new Date(Date.UTC(y, mo - 1, d))
  // Date.parse rolls 2026-02-30 over to March; require the parts to round-trip.
  return cal.getUTCFullYear() === y && cal.getUTCMonth() === mo - 1 && cal.getUTCDate() === d
}

/** Add or replace a preset by id. Throws `UserPresetsFileError` (and writes
 * nothing) when the presets file exists but cannot be read or parsed. The parser makes this the single validation
 * boundary for CLI, MCP and editor callers. An edit that doesn't name its own
 * `lastUsedAt` keeps the existing preset's stamp rather than wiping it — a
 * rename/retune of a favorite must not erase its recency. */
export async function saveUserPreset(preset: UserPreset): Promise<void> {
  const validated = normalizeUserPreset(userPresetSchema.parse(preset))
  if (validated.notedAt !== undefined && !isIsoDateOrDatetime(validated.notedAt)) {
    throw new UserPresetValidationError("invalid_noted_at", "notedAt must be an ISO 8601 date or datetime")
  }
  await withPresetsLock(async () => {
    const file = await readUserPresetsStrict()
    const index = file.presets.findIndex(existing => existing.id === validated.id)
    const lastUsedAt = validated.lastUsedAt ?? (index === -1 ? undefined : file.presets[index]?.lastUsedAt)
    const next: UserPreset = { ...validated, ...(lastUsedAt ? { lastUsedAt } : {}) }
    if (index === -1) file.presets.push(next)
    else file.presets[index] = next
    validateSessionPresets(file.presets)
    await writeUserPresets(file)
  })
}

export async function deleteUserPreset(id: string): Promise<boolean> {
  return withPresetsLock(async () => {
    const file = await readUserPresetsStrict()
    const index = file.presets.findIndex(preset => preset.id === id)
    if (index === -1) return false
    for (const preset of file.presets) {
      if (preset.id === id) continue
      if ((preset.extends ?? []).includes(id)) {
        throw new UserPresetValidationError(
          "unknown_extends",
          `cannot delete session preset "${id}" because "${preset.id}" extends it`,
        )
      }
    }
    file.presets.splice(index, 1)
    await writeUserPresets(file)
    return true
  })
}

/** Stamp `lastUsedAt` on the preset a spawn just resolved `presetId` to.
 * Best-effort: an unknown id is a no-op, and a write failure here must never
 * fail the spawn it's timestamping — callers should await it inside a
 * `.catch(() => {})`. */
export async function touchUserPreset(id: string): Promise<void> {
  await withPresetsLock(async () => {
    let file: UserPresetsFile
    try {
      file = await readUserPresetsStrict()
    } catch (err) {
      // An unreadable file is never rewritten from a stamp.
      if (err instanceof UserPresetsFileError) return
      throw err
    }
    const index = file.presets.findIndex(preset => preset.id === id)
    if (index === -1) return
    file.presets[index] = { ...file.presets[index]!, lastUsedAt: new Date().toISOString() }
    await writeUserPresets(file)
  })
}

/** One de-duplicated recent spawn configuration, derived from session
 *  history rather than persisted — the `user_preset_list({ includeRecent:
 *  true })` / `GET /user-presets?includeRecent=1` companion view to actual
 *  favorites, so a caller can "save as favorite" something they've spawned
 *  before without retyping it. */
export interface RecentSpawnConfig {
  /** Canonical harness slug. */
  harness?: string
  /** @deprecated Mirror of `harness`; removed in the next major of @agentproto/runtime. */
  adapter?: string
  model?: string
  profileRef?: string
  cwd?: string
  /** Always true — the marker that distinguishes a derived row from a
   *  persisted {@link UserPreset} when the two are rendered in one list. */
  recent: true
}

/** Derive up to `limit` distinct recent spawn configurations (adapter,
 *  model, profileRef, cwd) from the registry's own newest-first session
 *  list. Only `agent-cli` sessions carry a spawn config; a session that
 *  named neither `harness` nor `adapterSlug` is skipped (nothing to offer
 *  as a favorite). Distinctness is by the exact (adapter, model, profileRef,
 *  cwd) tuple, keeping only the most recent occurrence of each. */
export function deriveRecentSpawnConfigs(
  descriptors: readonly SessionDescriptor[],
  limit = 5,
): RecentSpawnConfig[] {
  const seen = new Set<string>()
  const out: RecentSpawnConfig[] = []
  for (const desc of descriptors) {
    if (out.length >= limit) break
    if (desc.kind !== "agent-cli") continue
    const adapter = desc.harness ?? desc.adapterSlug
    if (!adapter) continue
    const config: Omit<RecentSpawnConfig, "recent"> = {
      harness: adapter,
      adapter,
      ...(desc.model ? { model: desc.model } : {}),
      ...(desc.accessProfile?.profileRef ? { profileRef: desc.accessProfile.profileRef } : {}),
      ...(desc.cwd ? { cwd: desc.cwd } : {}),
    }
    const key = JSON.stringify(config)
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ ...config, recent: true })
  }
  return out
}
