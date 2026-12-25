import { z } from "zod"
import type { ContextContinuityPolicy } from "../../lifecycle/context-continuity.js"

export const contextContinuityPolicySchema: z.ZodType<ContextContinuityPolicy> = z
  .object({
    mode: z.enum(["manual", "ask", "auto"]).optional(),
    autoCompactEnabled: z.boolean().optional(),
    autoCompactAtPct: z.number().min(0).max(100).optional(),
    autoCompactMinPct: z.number().min(0).max(100).optional(),
    autoCompactAtTokens: z.number().int().min(0).optional(),
    warnAtPct: z.number().optional(),
    compactAtPct: z.number().optional(),
    continueFreshAtPct: z.number().optional(),
    hardStopAtPct: z.number().optional(),
    handoffAtQuotaRemaining: z.number().min(0).optional(),
    compactRequiresOperator: z.boolean().optional(),
    compactHandoffTurn: z.boolean().optional(),
    coldWakeGuard: z
      .object({
        mode: z.enum(["off", "auto"]).optional(),
        atPct: z.number().min(0).max(100).optional(),
        idleMinutes: z.number().min(0).optional(),
      })
      .optional(),
    goal: z.boolean().optional(),
    plan: z.boolean().optional(),
    decisions: z.boolean().optional(),
    changedFiles: z.boolean().optional(),
    gitStatus: z.boolean().optional(),
    tests: z.boolean().optional(),
    errors: z.boolean().optional(),
    risks: z.boolean().optional(),
    nextStep: z.boolean().optional(),
    config: z.boolean().optional(),
    label: z.string().optional(),
  })
  .passthrough()
