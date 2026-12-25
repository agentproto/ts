/**
 * Zod shapes for `agent_start` spawn fields that the HTTP twin
 * (`POST /sessions/agent`, `buildSpawnSessionHttpArgs`) must validate
 * identically — one definition, so the two surfaces can't drift (the same
 * reason `sandbox-spec-schema.ts` exists).
 */

import { z } from "zod"

/** `commandSandbox` — OS-level confinement mode for the adapter's own
 *  spawned process (`@agentproto/command-sandbox`'s `SandboxMode`). */
export const commandSandboxSchema = z.enum(["off", "workspace", "strict"])

/** `commandSandboxWrites` — write scope of that confinement. Only
 *  `"workspace"` exists; an unknown value is rejected, never ignored. */
export const commandSandboxWritesSchema = z.enum(["workspace"])

/** `commandSandboxUnreadable` — absolute (or `~/`) paths the confined process
 *  may neither read nor write. Anything else is rejected, never guessed. */
export const commandSandboxUnreadableSchema = z
  .array(z.string().min(2).max(4096).regex(/^(\/|~\/)[^\0]*$/, 'must be an absolute path or start with "~/"'))
  .min(1)
  .max(64)

/** `attach` — parent-attach control: `false` = independent root, `true` =
 *  force attach, `{ parent }` = pin an explicit parent. */
export const attachFieldSchema = z.union([
  z.boolean(),
  z.object({ parent: z.string().min(1).optional() }),
])

/** A single ACP-shaped content block, e.g. `{type:"text", text:"..."}` or
 *  `{type:"image", data, mimeType}` — validated loosely (any non-empty
 *  object) so the daemon doesn't duplicate the adapter's own block-shape
 *  rules; an ill-formed block surfaces as a clear turn error from the
 *  adapter instead (see `POST /sessions/:id/prompt`'s doc). */
const contentBlockSchema = z.record(z.string(), z.unknown())

/** `prompt` on `agent_prompt` and `agent_start` — a plain string (the
 *  common case) or a content block / block array for a multimodal turn
 *  (e.g. a pasted image), same loose shape `POST /sessions/:id/prompt`
 *  already accepts over HTTP. Forwarded to the registry verbatim; the
 *  adapter negotiates its own content support. */
export const promptInputSchema = z.union([
  z.string().min(1),
  contentBlockSchema,
  z.array(contentBlockSchema).min(1),
])

/** `contextContinuity` — per-session override of the context-continuity
 *  policy (warn / compact / continue-fresh / hard-stop thresholds + the
 *  carry-over sections). */
export const contextContinuityInputSchema = z.object({
  mode: z.enum(["manual", "ask", "auto"]).optional(),
  autoCompactEnabled: z.boolean().optional().describe("Enable/disable agentproto auto-compaction (overrides harness default)."),
  autoCompactAtPct: z.number().min(0).max(100).optional().describe("Auto-compact threshold as a percentage of the real model context window (catalog)."),
  autoCompactMinPct: z.number().min(0).max(100).optional().describe("Minimum auto-compact threshold as a percentage of the real model context window (relative, no fixed token floor)."),
  autoCompactAtTokens: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe(
      "Absolute token threshold for autocompact: an idle session whose " +
        "context reaches this many tokens is compacted automatically " +
        "(window-independent, unlike the percent thresholds below). " +
        "Clamped to 600000 max; 0 disables. Unset = proportion of the " +
        "real model window (autoCompactAtPct/warnAtPct, catalog-based).",
    ),
  warnAtPct: z.number().int().min(0).max(100).optional(),
  compactAtPct: z.number().int().min(0).max(100).optional(),
  continueFreshAtPct: z.number().int().min(0).max(100).optional(),
  hardStopAtPct: z.number().int().min(0).max(100).optional(),
  handoffAtQuotaRemaining: z.number().min(0).optional(),
  compactRequiresOperator: z.boolean().optional(),
  compactHandoffTurn: z.boolean().optional(),
  coldWakeGuard: z
    .object({
      mode: z.enum(["off", "auto"]).optional(),
      atPct: z.number().min(0).max(100).optional(),
      idleMinutes: z.number().min(0).optional(),
    })
    .optional()
    .describe(
      "Cold-wake guard: with mode \"auto\", a prompt reaching an idle session whose context is at " +
        "or above atPct (default 50) and which has been idle for more than idleMinutes (default 60, " +
        "the provider prompt cache is cold) is delivered to a fresh continuation (checkpoint first) " +
        "instead of replaying the whole history. Default mode \"off\".",
    ),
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
