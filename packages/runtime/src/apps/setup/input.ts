/**
 * The one input contract of `app_setup_run`, shared by the tool and the
 * `agentproto app setup` command so both accept and refuse the same
 * inputs. Strict: an unknown field is refused.
 */

import { z } from "zod"
import type { SetupInput } from "./types.js"

export const appSetupRunShape = {
  appId: z.string().min(1).describe("Installed app id, e.g. `@scope/name`."),
  only: z.array(z.string().min(1)).optional().describe("Run only these step ids, in declared order."),
  force: z.boolean().optional().describe("Ignore the ledger, skip_if and probes; re-run the steps."),
  dryRun: z.boolean().optional().describe("Report what would run; write and spawn nothing."),
  yes: z.boolean().optional().describe("Apply every default that exists. Does not grant command consent."),
  answers: z.record(z.string(), z.union([z.string(), z.boolean()])).optional()
    .describe("Answers by step id: a prompt/choice value, or `true` to confirm an external step."),
  decline: z.array(z.string().min(1)).optional().describe("Optional step ids the user declines."),
  allowSetupCmd: z.boolean().optional().describe("Consent to run app-supplied commands (check.cmd, skip_if.cmd)."),
}

export const appSetupRunSchema = z.object(appSetupRunShape).strict()
export const appSetupStatusSchema = z.object({ appId: appSetupRunShape.appId }).strict()

export type AppSetupRunInput = z.infer<typeof appSetupRunSchema>

export type ParsedSetupRun = { ok: true; appId: string; input: SetupInput } | { ok: false; error: string }

/** Validates raw input with the shared schema. The CLI and the tool both go through here. */
export function parseSetupRunInput(raw: unknown): ParsedSetupRun {
  const parsed = appSetupRunSchema.safeParse(raw)
  if (!parsed.success) {
    return { ok: false, error: parsed.error.issues.map(i => `${i.path.join(".") || "input"}: ${i.message}`).join("; ") }
  }
  const { appId, ...rest } = parsed.data
  const input: SetupInput = {}
  if (rest.only !== undefined) input.only = rest.only
  if (rest.force !== undefined) input.force = rest.force
  if (rest.dryRun !== undefined) input.dryRun = rest.dryRun
  if (rest.yes !== undefined) input.yes = rest.yes
  if (rest.answers !== undefined) input.answers = rest.answers
  if (rest.decline !== undefined) input.decline = rest.decline
  if (rest.allowSetupCmd !== undefined) input.allowSetupCmd = rest.allowSetupCmd
  return { ok: true, appId, input }
}
