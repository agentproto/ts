/**
 * The daemon config's `hostGuard` block: its type, zod schema and
 * non-exposed key entry, in their own module so the frozen config files
 * stay under their caps.
 */

import { z } from "zod"
import type { ConfigKeyNotExposedEntry } from "./config-schema.js"

/** `hostGuard.health` thresholds (used by `agentproto host health` and `host guard`).
 *  Same keys as the `--warn-*` / `--crit-*` flags. Precedence: flag > config > default. */
export interface HostGuardHealthConfig {
  warnLoadPerCore?: number
  critLoadPerCore?: number
  warnSwapPercent?: number
  critSwapPercent?: number
  warnMemAvailablePercent?: number
  critMemAvailablePercent?: number
  warnDaemonUptimeSec?: number
  warnDaemonMemGb?: number
  warnSessions?: number
  critSessions?: number
  warnBusySessions?: number
  critBusySessions?: number
  warnOrphans?: number
  critOrphans?: number
  warnBusyOrphans?: number
  critBusyOrphans?: number
  warnDiskFreeGb?: number
  critDiskFreeGb?: number
  [unknown: string]: unknown
}

/** `hostGuard` block in config.json. */
export interface HostGuardConfig {
  health?: HostGuardHealthConfig
  /** Low-disk alert threshold (GiB) for the volumes holding the repo and the worktrees root. Default 20. */
  diskFreeGb?: number
  [unknown: string]: unknown
}

const hostGuardHealthConfigSchema: z.ZodType<HostGuardHealthConfig> = z
  .object({
    warnLoadPerCore: z.number().nonnegative().optional(),
    critLoadPerCore: z.number().nonnegative().optional(),
    warnSwapPercent: z.number().nonnegative().optional(),
    critSwapPercent: z.number().nonnegative().optional(),
    warnMemAvailablePercent: z.number().nonnegative().optional(),
    critMemAvailablePercent: z.number().nonnegative().optional(),
    warnDaemonUptimeSec: z.number().nonnegative().optional(),
    warnDaemonMemGb: z.number().nonnegative().optional(),
    warnSessions: z.number().nonnegative().optional(),
    critSessions: z.number().nonnegative().optional(),
    warnBusySessions: z.number().nonnegative().optional(),
    critBusySessions: z.number().nonnegative().optional(),
    warnOrphans: z.number().nonnegative().optional(),
    critOrphans: z.number().nonnegative().optional(),
    warnBusyOrphans: z.number().nonnegative().optional(),
    critBusyOrphans: z.number().nonnegative().optional(),
    warnDiskFreeGb: z.number().nonnegative().optional(),
    critDiskFreeGb: z.number().nonnegative().optional(),
  })
  .passthrough()

export const hostGuardConfigSchema: z.ZodType<HostGuardConfig> = z
  .object({
    health: hostGuardHealthConfigSchema.optional(),
    diskFreeGb: z.number().nonnegative().optional(),
  })
  .passthrough()

export const HOST_GUARD_CONFIG_NOT_EXPOSED: readonly ConfigKeyNotExposedEntry[] = [
  {
    path: "hostGuard",
    reason:
      "Host health/guard thresholds. Hand-edit config.json (`hostGuard.health`); the CLI reads them directly (flag > config > default) and invalid values are reported and ignored.",
  },
]
