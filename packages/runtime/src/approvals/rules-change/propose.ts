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
import { hashRulesBlock, readRulesSeal } from "../rules/seal.js"
import { parseRulesBlock } from "../rules/parse.js"
import { ApprovalError } from "../types.js"
import { describeDiff, diffRules } from "./diff.js"
import { RULES_CHANGE_KIND } from "./kind.js"
import { NO_SEAL, configPathOf, copyHashOf, readConfigCopy, sealedHash, type RulesChangePayload } from "./apply.js"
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
      const diff = diffRules(seal.kind === "ok" ? seal.seal.block : undefined, input.rules)
      // The yes replaces the unsealed copy in the configuration too: what it holds and the proposal drops or loosens is shown.
      const lostDiff = copy.state === "block" && hashRulesBlock(copy.block) !== (seal.kind === "ok" ? seal.seal.hash : "") ? diffRules(copy.block, input.rules) : undefined
      const lostFromCopy = lostDiff === undefined ? [] : [...lostDiff.loosens, ...lostDiff.other]
      const summary = describeDiff(diff) + (lostFromCopy.length === 0 ? "" : `\nDisappears from the unsealed rules in the configuration (a yes replaces them):\n${lostFromCopy.map(l => `  ${l}`).join("\n")}`)
      const payload: RulesChangePayload = { block: input.rules, hash: hashRulesBlock(input.rules), baseHash, copyHash: copyHashOf(copy), proposedBy: operator }
      try {
        const { record } = engine.openRequest(
          {
            kind: RULES_CHANGE_KIND,
            title: `Change the approval rules (${diff.loosens.length} loosen, ${diff.tightens.length} tighten, ${diff.other.length} other)`,
            // `full`: only a surface that shows all of it can take a yes. The short card sends the owner to the page.
            preview: {
              full: true,
              summary: "Open the approval page to read the whole change before you answer: this card shows only a part.",
              changes: { ...diff, lostFromUnsealedCopy: lostFromCopy },
              text: summary,
              block: input.rules,
              replaces: baseHash === NO_SEAL ? "no sealed rules" : `sealed rules ${baseHash.slice(0, 12)}`,
              // The agent's own words, said to be so: nothing in them is checked.
              ...(input.reason !== undefined ? { agentText: { writtenBy: "the proposing agent, not checked", text: input.reason } } : {}),
            },
            payload,
            facts: { source: { type: "host", id: "approval_rules_propose", verified: true }, category: "authority", control: "host" },
            intake: { operationId: newOperationId(), personal: true },
            ruleChangeMark: mintRulesChangeMark(),
          },
          { sessionId: callerSessionId },
        )
        return text({ id: record.id, status: record.status, changes: { ...diff, lostFromUnsealedCopy: lostFromCopy } })
      } catch (err) {
        if (err instanceof ApprovalError) return text({ error: err.code, message: err.message })
        return text({ error: err instanceof Error ? err.message : String(err) })
      }
    },
  )
}
