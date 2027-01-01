/**
 * Config for the repeated-tool-failure notice: a session that reports the
 * same failing tool with the same error class N times in one turn gets one
 * bounded notice telling the agent to change approach or report the failure.
 * Notify only: never kills the session and never blocks a tool.
 */

import { z } from "zod"
import type { ConfigKeyEntry } from "./config-schema.js"

export interface ToolFailureNoticeConfig {
  /** Notify the agent after a repeated same-tool failure streak. Default true. */
  enabled?: boolean
  /** Consecutive same-tool, same-error-class failures before one notice. Default 3. */
  threshold?: number
}

export const DEFAULT_TOOL_FAILURE_NOTICE_THRESHOLD = 3

export const toolFailureNoticeConfigSchema: z.ZodType<ToolFailureNoticeConfig> = z
  .object({
    enabled: z.boolean().optional(),
    threshold: z.number().int().positive().optional(),
  })
  .passthrough()

export function resolveToolFailureNoticeConfig(
  config: ToolFailureNoticeConfig | undefined,
): { enabled: boolean; threshold: number } {
  const raw = config?.threshold
  const threshold =
    typeof raw === "number" && Number.isFinite(raw) && raw >= 1
      ? Math.floor(raw)
      : DEFAULT_TOOL_FAILURE_NOTICE_THRESHOLD
  return { enabled: config?.enabled !== false, threshold }
}

export const TOOL_FAILURE_NOTICE_CONFIG_KEYS: readonly ConfigKeyEntry[] = [
  {
    path: "sessions.toolFailureNotice.enabled",
    schema: z.boolean(),
    apply: "restart",
    writable: true,
    section: "defaults",
    label: "Repeated tool failure notice",
    help:
      "Tell the agent once when the same tool fails N times in a row in one turn with the same error class. " +
      "Notify only: the session is never killed and no tool is blocked.",
    default: true,
  },
  {
    path: "sessions.toolFailureNotice.threshold",
    schema: z.number().int().positive(),
    apply: "restart",
    writable: true,
    section: "defaults",
    label: "Repeated tool failure threshold",
    help: "How many consecutive same-tool, same-error-class failures trigger the one-time notice.",
    default: DEFAULT_TOOL_FAILURE_NOTICE_THRESHOLD,
  },
]
