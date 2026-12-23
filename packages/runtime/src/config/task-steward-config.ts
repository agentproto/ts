/**
 * Config of the task steward: `defaults.tasks.steward.{mode, excludeBoards,
 * digestWindowMs, staleDays, closeAfterFlagDays, treeQuietDays, orphanBoard}`. The zod schema, the documented keys and the per-pass
 * resolver (read from disk each time, so a `config_set` applies at once).
 */

import { z } from "zod"

import { DEFAULT_TASK_STEWARD_CONFIG, type TaskStewardConfig } from "../orchestration/task-steward-rules.js"
import type { ConfigKeyEntry } from "./config-schema.js"

export const TASK_STEWARD_MODES = ["off", "dry-run", "apply"] as const

/** Longest digest window: one day. */
export const MAX_DIGEST_WINDOW_MS = 86_400_000

const modeSchema = z.enum(TASK_STEWARD_MODES)
const boardsSchema = z.array(z.string())
/** A sweep delay in days: 1 to a year. */
const daysSchema = z.number().int().min(1).max(365)
const windowSchema = z.number().int().min(1_000).max(MAX_DIGEST_WINDOW_MS)

export const taskStewardSchema = z
  .object({
    mode: modeSchema.optional(),
    excludeBoards: boardsSchema.optional(),
    digestWindowMs: windowSchema.optional(),
    staleDays: daysSchema.optional(),
    closeAfterFlagDays: daysSchema.optional(),
    treeQuietDays: daysSchema.optional(),
    orphanBoard: z.string().min(1).optional(),
  })
  .passthrough()

/** The `defaults.tasks.steward` value as written in `config.json`. */
export interface TaskStewardDefaults {
  mode?: TaskStewardConfig["mode"]
  excludeBoards?: string[]
  digestWindowMs?: number
  staleDays?: number
  closeAfterFlagDays?: number
  treeQuietDays?: number
  orphanBoard?: string
}

export const TASK_STEWARD_CONFIG_KEYS: readonly ConfigKeyEntry[] = [
  {
    path: "defaults.tasks.steward.mode",
    schema: modeSchema,
    apply: "hot",
    writable: true,
    section: "defaults",
    label: "Task steward mode",
    help: "off: the steward does nothing. dry-run (default): it decides from events and logs each decision to task-steward.jsonl, with no write. apply: it also closes, cancels and annotates tasks. Takes effect on the next event.",
    default: "dry-run",
  },
  {
    path: "defaults.tasks.steward.excludeBoards",
    schema: boardsSchema,
    apply: "hot",
    writable: true,
    section: "defaults",
    label: "Task steward excluded boards",
    help: "Board ids the task steward never touches. Default: none.",
    default: [],
  },
  {
    path: "defaults.tasks.steward.digestWindowMs",
    schema: windowSchema,
    apply: "hot",
    writable: true,
    section: "defaults",
    label: "Task steward digest window",
    help: "How long, in milliseconds, the steward groups a board's moves before it emits one task:digest event. Default 600000 (10 minutes).",
    default: 600_000,
  },
  {
    path: "defaults.tasks.steward.staleDays",
    schema: daysSchema,
    apply: "hot",
    writable: true,
    section: "defaults",
    label: "Task steward stale days",
    help: "The daily sweep flags a pending task with no live owner untouched for this many days (and an operator/human-held in_progress task, flag only). Default 14.",
    default: 14,
  },
  {
    path: "defaults.tasks.steward.closeAfterFlagDays",
    schema: daysSchema,
    apply: "hot",
    writable: true,
    section: "defaults",
    label: "Task steward close-after-flag days",
    help: "A task the sweep flagged as stale or expired is cancelled this many days later if nobody wrote to it meanwhile. Any write clears the flag. Default 7.",
    default: 7,
  },
  {
    path: "defaults.tasks.steward.treeQuietDays",
    schema: daysSchema,
    apply: "hot",
    writable: true,
    section: "defaults",
    label: "Task steward tree quiet days",
    help: "A tree:<root> board is closed (open tasks cancelled lineage-ended, or moved to the live successor's board) once its whole session lineage has been finished this many days. Default 3.",
    default: 3,
  },
  {
    path: "defaults.tasks.steward.orphanBoard",
    schema: z.string().min(1),
    apply: "hot",
    writable: true,
    section: "defaults",
    label: "Task steward orphan board",
    help: "Board that receives, flagged, the tasks a finished tree board cannot cancel (open PR, hold, awaiting approval, human owner). Default: unset, they stay where they are.",
  },
]

export function resolveTaskStewardConfig(d: TaskStewardDefaults | undefined): TaskStewardConfig {
  const parsed = taskStewardSchema.safeParse(d ?? {})
  const v = parsed.success ? parsed.data : {}
  return {
    mode: v.mode ?? DEFAULT_TASK_STEWARD_CONFIG.mode,
    excludeBoards: v.excludeBoards ?? DEFAULT_TASK_STEWARD_CONFIG.excludeBoards,
    digestWindowMs: v.digestWindowMs ?? DEFAULT_TASK_STEWARD_CONFIG.digestWindowMs,
    staleDays: v.staleDays ?? DEFAULT_TASK_STEWARD_CONFIG.staleDays,
    closeAfterFlagDays: v.closeAfterFlagDays ?? DEFAULT_TASK_STEWARD_CONFIG.closeAfterFlagDays,
    treeQuietDays: v.treeQuietDays ?? DEFAULT_TASK_STEWARD_CONFIG.treeQuietDays,
    ...(v.orphanBoard !== undefined ? { orphanBoard: v.orphanBoard } : {}),
  }
}
