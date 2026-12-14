/**
 * `approvals.grants`: the AIP-38 grants that delegate approvals to an agent.
 * Same shape as any AIP-38 grant, but only the `approval:decide` action is
 * accepted here. The key is owner-only: `writable: false` for `config_set` and
 * listed in `OPERATOR_ONLY_KEYS`, so no tool a model can call writes it.
 */

import { z } from "zod"

import type { ConfigKeyEntry } from "../config/config-schema.js"

export const APPROVAL_GRANTS_CONFIG_KEY = "approvals.grants"

export const approvalGrantsSchema = z.array(
  z
    .object({
      principal: z.string().min(1),
      effect: z.enum(["allow", "deny"]).optional(),
      actions: z
        .array(z.object({ action: z.literal("approval:decide"), scope: z.string().min(1).optional() }).strict())
        .min(1),
      ttl_seconds: z.number().positive().optional(),
      granted_at: z.string().optional(),
      revoked: z.boolean().optional(),
    })
    // Other AIP-38 fields (conditions, granted_by) pass through to the evaluation.
    .passthrough(),
)

export const APPROVAL_GRANTS_CONFIG_KEYS: readonly ConfigKeyEntry[] = [
  {
    path: APPROVAL_GRANTS_CONFIG_KEY,
    schema: approvalGrantsSchema,
    apply: "hot",
    writable: false,
    section: "daemon",
    label: "Approval delegation grants",
    help: "AIP-38 grants that let an agent decide approvals: { principal: \"operator://<operator ref of the agent session>\", actions: [{ action: \"approval:decide\", scope: <target id or bounded prefix, e.g. app:crm/*> }], ttl_seconds, granted_at }. ttl_seconds and granted_at are required for an allow to count; a lone * scope, a wildcard or class principal and a session-label principal never count. Owner-only: edit config.json or use the CLI, a session cannot write it. Read on every decision. Default: empty, no agent decides.",
    default: [],
  },
]
