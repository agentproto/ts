/**
 * Config of the task steward: `defaults.tasks.steward.{mode, excludeBoards,
 * digestWindowMs}`. The zod schema, the documented keys and the per-pass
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
const windowSchema = z.number().int().min(1_000).max(MAX_DIGEST_WINDOW_MS)

export const taskStewardSchema = z
  .object({
    mode: modeSchema.optional(),
    excludeBoards: boardsSchema.optional(),
    digestWindowMs: windowSchema.optional(),
  })
  .passthrough()

/** The `defaults.tasks.steward` value as written in `config.json`. */
export interface TaskStewardDefaults {
  mode?: TaskStewardConfig["mode"]
  excludeBoards?: string[]
  digestWindowMs?: number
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
]

export function resolveTaskStewardConfig(d: TaskStewardDefaults | undefined): TaskStewardConfig {
  const parsed = taskStewardSchema.safeParse(d ?? {})
  const v = parsed.success ? parsed.data : {}
  return {
    mode: v.mode ?? DEFAULT_TASK_STEWARD_CONFIG.mode,
    excludeBoards: v.excludeBoards ?? DEFAULT_TASK_STEWARD_CONFIG.excludeBoards,
    digestWindowMs: v.digestWindowMs ?? DEFAULT_TASK_STEWARD_CONFIG.digestWindowMs,
  }
}
