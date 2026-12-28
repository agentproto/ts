/**
 * The daemon config's `usage` block: the usage journal durability knob.
 * Kept in its own module so the frozen config schema stays at its line cap.
 */

import { z } from "zod"
import type { ConfigKeyEntry } from "./config-schema.js"

/** Durability settings for the local usage journal. */
export interface UsageJournalConfig {
  /**
   * When true, every journal append calls `fsync` before returning, so a
   * record survives a machine crash and not only a process kill. Default
   * false: the line is handed to the kernel synchronously (`O_APPEND`) but
   * not flushed to disk.
   */
  fsync?: boolean
}

/** Top-level `usage` config block. */
export interface UsageConfig {
  journal?: UsageJournalConfig
}

export const usageConfigSchema: z.ZodType<UsageConfig> = z
  .object({
    journal: z
      .object({
        fsync: z.boolean().optional(),
      })
      .passthrough()
      .optional(),
  })
  .passthrough()

export const USAGE_CONFIG_KEYS: readonly ConfigKeyEntry[] = [
  {
    path: "usage.journal.fsync",
    schema: z.boolean(),
    apply: "restart",
    writable: true,
    section: "daemon",
    label: "Fsync the usage journal",
    help: "When true, every usage journal append calls fsync before returning, so a record survives a machine crash and not only a process kill. False (default): the line is handed to the kernel synchronously but not flushed to disk.",
    default: false,
  },
]
