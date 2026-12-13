/**
 * Zod schema and documented config keys of the top-level `followups` block,
 * kept beside the follow-up code (`config-schema.ts` re-exports and spreads
 * them).
 */

import { z } from "zod"

import type { ConfigKeyEntry } from "../config/config-schema.js"
import type { FollowupsConfig } from "./config.js"

export const followupsLauncherSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("mcp_imported_call"),
    alias: z.string().min(1),
    toolName: z.string().min(1),
    args: z.record(z.string(), z.unknown()).optional(),
  }),
  z.object({
    type: z.literal("command"),
    command: z.string().min(1),
    args: z.array(z.string()).optional(),
    timeoutMs: z.number().int().min(1000).optional(),
  }),
])

export const followupsConfigSchema: z.ZodType<FollowupsConfig> = z
  .object({
    launcher: followupsLauncherSchema.optional(),
    actOnYesMs: z.number().int().min(0).optional(),
    testChannel: z
      .object({
        enabled: z.boolean().optional(),
        actOnYesMs: z.number().int().min(1000).optional(),
        cardTtlMs: z.number().int().min(60_000).optional(),
      })
      .optional(),
  })
  .passthrough()

export const FOLLOWUPS_CONFIG_KEYS: readonly ConfigKeyEntry[] = [
  {
    path: "followups.launcher",
    schema: followupsLauncherSchema,
    apply: "restart",
    writable: false,
    section: "daemon",
    label: "Follow-up launcher",
    help: "How the daemon starts a fresh session of an agent (by its operator-assigned label) when a follow-up comes due or a wait is answered and no live session carries that label. { type: \"mcp_imported_call\", alias, toolName, args? } calls an imported MCP tool with args merged with { label, prompt } (same shape as the cron action of that name; the prompt is a neutral wake-up, the notice follows as a message once a live root session carrying that operatorLabel exists, so the launcher must start the session with label = operatorLabel and no caller session); { type: \"command\", command, args?, timeoutMs? } runs a program without a shell with { label, prompt } as JSON on stdin. The notice is always IN the prompt. Unset (default): such notices stay queued and the ledger shows them undelivered. Owner-only: an agent cannot choose what the daemon launches.",
  },
  {
    path: "followups.actOnYesMs",
    schema: z.number().int().min(0),
    apply: "restart",
    writable: false,
    section: "daemon",
    label: "Act-on-yes commitment (ms)",
    help: "When a human approves a request, the daemon opens a commitment for the requesting agent to act on that yes within this many ms. 0 turns it off. Default 86400000 (24 h).",
    default: 86_400_000,
  },
  {
    path: "followups.testChannel",
    schema: z.object({
      enabled: z.boolean().optional(),
      actOnYesMs: z.number().int().min(1000).optional(),
      cardTtlMs: z.number().int().min(60_000).optional(),
    }),
    apply: "restart",
    writable: false,
    section: "daemon",
    label: "Follow-up test channel",
    help: "{ enabled, actOnYesMs?, cardTtlMs? }. With enabled: true an agent may open a TEST card (tool followup_test_channel), delivered to its own session as a message, and answer it itself: yes, later, drop it. It proves the re-presentation, snooze, drop and act-on-yes mechanics without a human. A test card is never announced on Telegram or any REACH route, is decidable only through the test channel by the session that opened it, and never touches a real approval. actOnYesMs: the act-on-yes delay of a test card (default 120000, a real one is 24 h). cardTtlMs: how long it stays pending (default 3600000). Off by default. Owner-only.",
  },
]
