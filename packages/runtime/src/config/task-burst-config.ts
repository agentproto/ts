/**
 * Zod schema and documented config keys of `defaults.tasks.burst` (task
 * creation burst alerts, see `orchestration/task-burst.ts`), kept in their own
 * module so the frozen `config-schema.ts` stays at its line cap.
 */

import { z } from "zod"
import { DEFAULT_TASK_BURST_CONFIG } from "../orchestration/task-burst.js"
import type { ConfigKeyEntry } from "./config-schema.js"

export const taskBurstConfigSchema = z
  .object({
    enabled: z.boolean().optional(),
    windowMs: z.number().positive().optional(),
    boardRate: z.number().positive().optional(),
    globalRate: z.number().positive().optional(),
    creatorRate: z.number().positive().optional(),
  })
  .passthrough()

const key = (
  field: keyof typeof DEFAULT_TASK_BURST_CONFIG,
  schema: z.ZodType,
  label: string,
  help: string,
): ConfigKeyEntry => ({
  path: `defaults.tasks.burst.${field}`,
  schema,
  apply: "hot",
  writable: true,
  section: "defaults",
  label,
  help: `${help} Re-read within a minute.`,
  default: DEFAULT_TASK_BURST_CONFIG[field],
})

export const TASK_BURST_CONFIG_KEYS: readonly ConfigKeyEntry[] = [
  key("enabled", z.boolean(), "Task burst alerts", "Emit `task:burst` when tasks are created abnormally fast."),
  key("windowMs", z.number().positive(), "Task burst window (ms)", "Sliding window the burst rates are counted over."),
  key("boardRate", z.number().positive(), "Task burst: per-board rate", "Creations on one board in the window above which `board-rate` fires (operator and delegates on a known board are not counted)."),
  key("globalRate", z.number().positive(), "Task burst: global rate", "Creations on all boards in the window above which `global-rate` fires."),
  key("creatorRate", z.number().positive(), "Task burst: per-creator rate", "Creations by one creator in the window above which `creator-rate` fires."),
]
