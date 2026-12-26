/**
 * `approval_rules_propose`: an agent proposes a whole `approvals.rules` block. The tool only opens a request for the
 * owner, in person; no path an agent can call writes the seal (AIP-7, "Two limits no setting changes"). A session
 * with no attested operator cannot propose, and one identity has at most one proposal open.
 *
 * The request is bound to the exact block proposed AND to the hash of the seal it starts from: if the seal moved
 * before the owner answered, the yes writes nothing and says so (`apply.ts`).
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { z } from "zod"

import { jsonTolerant } from "../../json-tolerant.js"
import type { ApprovalsEngine } from "../engine.js"
import { newOperationId } from "../request-intake/operation-id.js"
import { readRulesSeal } from "../rules/seal.js"
import { parseRulesBlock } from "../rules/parse.js"
import { ApprovalError } from "../types.js"
import { configPathOf, copyHashOf, readConfigCopy, sealedHash, type RulesChangePayload } from "./apply.js"
import { openingOf, rulesChangeRequest } from "./request.js"
import { RULES_CHANGE_KIND } from "./kind.js"
import { mintRulesChangeMark } from "./mark.js"

export interface RulesProposeOptions {
  engine?: ApprovalsEngine
  callerSessionId?: string
  /** The operator the daemon attested when it launched the session (`attestedOperatorOf`). */
  operatorOf: (sessionId: string) => string | undefined
  /** Where the seal lives. */
  stateDir: () => string
  /** The configuration file whose `approvals.rules` copy a yes replaces. Defaults to the daemon's own. */
  configPath?: string
}

const text = (payload: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(payload) }] })

export function registerRulesProposeTool(server: McpServer, opts: RulesProposeOptions): void {
  server.tool(
    "approval_rules_propose",
    "Propose a new `approvals.rules` block (the whole block, never a patch). Opens one request for the owner in person: " +
      "the owner reads the full change on the approval page and only then answers. A yes seals the block; nothing here writes it. " +
      "Needs a session whose operator the daemon attested; one open proposal per identity (cancel it with `approval_cancel` to replace it).",
    {
      rules: jsonTolerant(z.unknown()).describe("The whole `approvals.rules` block: { defaults?, groups?, agents? }."),
      reason: z.string().max(2000).optional().describe("Why, for the owner."),
    },
    async input => {
      const { engine, callerSessionId } = opts
      if (!engine) return text({ error: "approvals engine not available" })
      const operator = callerSessionId === undefined ? undefined : opts.operatorOf(callerSessionId)
      if (callerSessionId === undefined || operator === undefined) {
        return text({ error: "identity_required", message: "only a session whose operator the daemon attested can propose rules" })
      }
      const parsed = parseRulesBlock(input.rules)
      if (parsed.state !== "ok") {
        return text({ error: "rules_unreadable", message: parsed.state === "unreadable" ? parsed.reason : "an empty block cannot be proposed" })
      }
      if (parsed.rules.rejected.length > 0) return text({ error: "rules_unreadable", message: parsed.rules.rejected.join("; ") })
      const dir = opts.stateDir()
      const baseHash = sealedHash(dir)
      if (baseHash === "corrupt") return text({ error: "seal_corrupt", message: "the sealed rules cannot be read: the owner must look at them first" })
      for (const open of engine.list({ status: "pending" })) {
        if (open.kind !== RULES_CHANGE_KIND) continue
        if ((engine.getPayload(open.id) as Partial<RulesChangePayload> | undefined)?.proposedBy === operator) {
          return text({ error: "proposal_open", message: "this identity already has a rules proposal open", approvalId: open.id })
        }
      }
      const copy = readConfigCopy(configPathOf(opts))
      if (copy.state === "unreadable") return text({ error: "config_unreadable", message: `the configuration cannot be read (${copy.reason}): nothing can be proposed until it can` })
      const seal = readRulesSeal(dir)
      const built = rulesChangeRequest({
        block: input.rules, sealedBlock: seal.kind === "ok" ? seal.seal.block : undefined, baseHash, copy, copyHash: copyHashOf(copy), proposedBy: operator,
        ...(input.reason !== undefined ? { reason: input.reason } : {}),
      })
      try {
        const { record } = engine.openRequest(
          {
            ...openingOf(built),
            facts: { source: { type: "host", id: "approval_rules_propose", verified: true }, category: "authority", control: "host" },
            intake: { operationId: newOperationId(), personal: true },
            ruleChangeMark: mintRulesChangeMark(),
          },
          { sessionId: callerSessionId },
        )
        return text({ id: record.id, status: record.status, changes: built.changes })
      } catch (err) {
        if (err instanceof ApprovalError) return text({ error: err.code, message: err.message })
        return text({ error: err instanceof Error ? err.message : String(err) })
      }
    },
  )
}
