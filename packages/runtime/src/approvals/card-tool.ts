/**
 * `approval_card_list`: app-only: hands the card pages the approvals they
 * render, each with a freshly minted one-time ticket.
 *
 * `approval_card_decide` — the ONLY tool that can decide through the
 * `ui_card` channel. Registered through `toMcpTool` (AIP-14/AIP-30) with
 * `ui.visibility: ["app"]` so its definition-level `_meta.ui.visibility`
 * never carries `"model"` — a host that filters tool lists for its model
 * the way the MCP Apps spec asks ("drop anything whose visibility lacks
 * 'model'") drops this one. It is reachable only from the card's own
 * inline JS (`card.ts`), over the same MCP connection, never from an
 * agent's tool-calling loop.
 *
 * The driver body is a trivial local dispatch (`kind: "builtin"`, one
 * `execute` entry) — no HTTP, no resolver-worthy provider choice — mirrors
 * `workflow-tool-registry.ts`'s `daemon-tool-dispatch` driver.
 */

import { z } from "zod"
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { defineTool, catchErrors, type ToolContext } from "@agentproto/tool"
import type { DriverHandle } from "@agentproto/driver"
import { toMcpTool } from "@agentproto/mcp-server"
import { reachContentFromPreview } from "@agentproto/reach"

import { APPROVAL_WITHHELD, isWithheldFor, mayReadByReach } from "./isolated-view.js"
import { CardTicketError, type ApprovalRecord } from "./types.js"
import { byRequester } from "./requester.js"
import type { ApprovalsEngine } from "./engine.js"
import { UI_CARD_CHANNEL } from "./registry.js"
import { approvalCardResourceUri } from "./card.js"
import { approvalOriginSchema } from "./origin.js"

const cardDecideInputSchema = z.object({
  approvalId: z.string().min(1),
  decision: z.enum(["approve", "deny"]),
  ticket: z.string().min(1),
})
type CardDecideInput = z.infer<typeof cardDecideInputSchema>

const cardDecideOutputSchema = z.object({
  approvalId: z.string(),
  status: z.string(),
})
type CardDecideOutput = z.infer<typeof cardDecideOutputSchema>

interface CardDecideContext extends ToolContext {
  engine: ApprovalsEngine
}

const CARD_DECIDE_TOOL_ID = "approval.card_decide"

const cardDecideTool = defineTool<CardDecideInput, CardDecideOutput, CardDecideContext>({
  id: CARD_DECIDE_TOOL_ID,
  description:
    "Decide a pending approval from its ui:// card. App-only: a host must never expose this to its model.",
  inputSchema: cardDecideInputSchema,
  outputSchema: cardDecideOutputSchema,
  mutates: ["approval"],
  approval: "auto",
  riskLevel: 0,
})

function cardDecideDriver(): DriverHandle {
  return {
    id: "approval-card-decide-builtin",
    name: "Approval card decide (builtin)",
    description: "Local, in-process decide body for approval.card_decide.",
    kind: "builtin",
    implements: [{ tool: CARD_DECIDE_TOOL_ID, version: "*" }],
    execute: {
      [CARD_DECIDE_TOOL_ID]: async ({ input, context }) => {
        const { engine } = context as CardDecideContext
        const { approvalId, decision, ticket } = input as CardDecideInput
        // The ticket was minted for a reader who could see the request; whoever uses it now must still be able to. The request stays pending.
        const asked = engine.get(approvalId)
        if (asked !== undefined && isWithheldFor(asked, mayReadByReach)) throw new Error(APPROVAL_WITHHELD)
        try {
          const record = await engine.decideByChannel(
            approvalId,
            decision,
            UI_CARD_CHANNEL,
            { ipAddress: "mcp-app", userAgent: "mcp-app" },
            { ticket },
          )
          return { approvalId: record.id, status: record.status }
        } catch (err) {
          if (err instanceof CardTicketError) {
            throw new Error(`ticket_invalid: ${err.code}`)
          }
          throw err
        }
      },
    },
    install: [],
    network: { egress: [], ingress: [] },
    region: ["global"],
    policyTags: [],
    tags: [],
    metadata: {},
  }
}

export function registerApprovalCardDecideTool(server: McpServer, engine: ApprovalsEngine): void {
  toMcpTool(server, {
    tool: cardDecideTool,
    candidates: [cardDecideDriver()],
    context: { engine },
    transformers: [catchErrors()],
    ui: {
      // Not one specific approval's card — the tool is a shared decide
      // endpoint every card's HTML calls into. Individual cards live at
      // `approvalCardResourceUri(id)`.
      resourceUri: approvalCardResourceUri("_any"),
      visibility: ["app"],
    },
  })
}

const cardListInputSchema = z.object({
  approvalId: z.string().min(1).optional(),
})
type CardListInput = z.infer<typeof cardListInputSchema>

/** The preview already parsed into the one reach convention
 *  (`summary`/`sections`/`links`/`attachments`), so the card page renders a
 *  model and parses nothing of its own. */
const cardListContentSchema = z.object({
  summary: z.string(),
  sections: z.array(z.object({ title: z.string(), text: z.string() })).optional(),
  links: z.array(z.object({ label: z.string(), url: z.string() })).optional(),
  attachments: z.array(z.object({ name: z.string() })).optional(),
})

const cardListItemSchema = z.object({
  id: z.string(),
  title: z.string(),
  kind: z.string(),
  content: cardListContentSchema,
  requestedBy: z.string(),
  /** The session the approval is asked for, when one is recorded. */
  originSessionId: z.string().optional(),
  /** Its origin chain (lineage, workflow, cron), when one is recorded. */
  origin: approvalOriginSchema.optional(),
  status: z.string(),
  /** The approval's own expiry. Never the ticket's. */
  expiresAt: z.string().optional(),
  /** One-time decide ticket; present only while the approval is pending. */
  ticket: z.string().optional(),
  /** Set when the request names an app served on its own origin and this reader may not reach it: the content is left out and no ticket is minted. */
  withheld: z.string().optional(),
})
const cardListOutputSchema = z.object({
  approvals: z.array(cardListItemSchema),
})
type CardListOutput = z.infer<typeof cardListOutputSchema>

const CARD_LIST_TOOL_ID = "approval.card_list"

const cardListTool = defineTool<CardListInput, CardListOutput, CardDecideContext>({
  id: CARD_LIST_TOOL_ID,
  description:
    "List the pending approvals for their ui:// cards, each with a one-time decide ticket. App-only: a host must never expose this to its model.",
  inputSchema: cardListInputSchema,
  outputSchema: cardListOutputSchema,
  mutates: [],
  approval: "auto",
  riskLevel: 0,
})

export function requestedByText(record: ApprovalRecord): string {
  return byRequester(record.requestedBy, {
    session: s => s.sessionId,
    operator: () => "operator",
    appDevice: d => `a page of the app ${d.appId} (key ${d.deviceId.slice(0, 12)}, not the operator)`,
  })
}

function cardListDriver(): DriverHandle {
  return {
    id: "approval-card-list-builtin",
    name: "Approval card list (builtin)",
    description: "Local, in-process list body for approval.card_list.",
    kind: "builtin",
    implements: [{ tool: CARD_LIST_TOOL_ID, version: "*" }],
    execute: {
      [CARD_LIST_TOOL_ID]: async ({ input, context }) => {
        const { engine } = context as CardDecideContext
        const { approvalId } = input as CardListInput
        const records =
          approvalId === undefined
            ? engine.list({ status: "pending" })
            : [engine.get(approvalId)].filter((r): r is ApprovalRecord => r !== undefined)
        const approvals: CardListOutput["approvals"] = []
        for (const record of records) {
          if (isWithheldFor(record, mayReadByReach)) {
            approvals.push({ id: record.id, title: "", kind: record.kind, content: { summary: "" }, requestedBy: "", status: record.status, ...(record.expiresAt !== undefined ? { expiresAt: record.expiresAt } : {}), withheld: APPROVAL_WITHHELD })
            continue
          }
          let ticket: string | undefined
          if (record.status === "pending") {
            try {
              ticket = engine.mintCardTicket(record.id).ticket
            } catch {
              // Decided or expired between the read and the mint: skip it.
              if (approvalId === undefined) continue
            }
          }
          approvals.push({
            id: record.id,
            title: record.title,
            kind: record.kind,
            // The one convention parser, the same one every other surface
            // reads. The card passes an empty fallback summary: the title is
            // already the card's heading, so a summary line appears only
            // when the preview itself carries one.
            content: reachContentFromPreview(record.preview, ""),
            requestedBy: requestedByText(record),
            ...(record.originSessionId !== undefined ? { originSessionId: record.originSessionId } : {}),
            ...(record.origin !== undefined ? { origin: record.origin } : {}),
            status: engine.get(record.id)?.status ?? record.status,
            ...(record.expiresAt !== undefined ? { expiresAt: record.expiresAt } : {}),
            ...(ticket !== undefined ? { ticket } : {}),
          })
        }
        return { approvals }
      },
    },
    install: [],
    network: { egress: [], ingress: [] },
    region: ["global"],
    policyTags: [],
    tags: [],
    metadata: {},
  }
}

export function registerApprovalCardListTool(server: McpServer, engine: ApprovalsEngine): void {
  toMcpTool(server, {
    tool: cardListTool,
    candidates: [cardListDriver()],
    context: { engine },
    transformers: [catchErrors()],
    ui: {
      resourceUri: approvalCardResourceUri("_any"),
      visibility: ["app"],
    },
  })
}
