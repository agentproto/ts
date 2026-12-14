/**
 * `approval_routing_explain`: the read-only MCP introspection twin of the
 * `approvals.routing` delivery routing (reach/approval-routing.ts), in the
 * spirit of `permissions_explain`: for one target, the line that answers,
 * the priority level that gave it, the resolved channels and hints, and the
 * table's load-time warnings.
 *
 * Read-only, on purpose: there is no MCP tool that writes the routing
 * table. The write route is the daemon's operator HTTP route
 * (`POST /approvals/routing/<target>`, `approvals/routing-http.ts`), gated
 * by the daemon's bearer token, reachable from the CLI (`agentproto
 * approvals routing set/unset`). A session must never be able to move
 * where its own approvals are delivered, and `config_set` refuses the key
 * on purpose.
 *
 * Registered by `config-tools.ts`'s `registerConfigTools`, next to
 * `config_get`/`config_set` and the tool-mode twins, on the root `/mcp`
 * server only: the routing table belongs to the daemon's operator, so a
 * scoped child orchestrator cannot even read it here.
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { z } from "zod"

import { CONFIG_FILE_PATH, loadConfig, type AgentprotoConfig } from "../config/config.js"
import {
  explainApprovalRouting,
  reachRoutesForPrincipal,
  type ApprovalRoutingExplain,
} from "../reach/approval-routing.js"

export interface ApprovalRoutingToolsDeps {
  /** Defaults to the real `loadConfig`: tests inject a stub bound to a
   *  temp-dir path so nothing here ever touches the real `~/.agentproto`. */
  loadCfg?: () => Promise<AgentprotoConfig>
}

export async function approvalRoutingExplain(
  input: { target: string; principal?: string; action?: string },
  deps: ApprovalRoutingToolsDeps = {},
): Promise<ApprovalRoutingExplain & { path: string }> {
  const loadCfg = deps.loadCfg ?? loadConfig
  const config = await loadCfg()
  // The doc's stated default is `owner`: an explain without a principal
  // resolves the owner's block WITH its route, so the reported channels
  // are what a boot would apply.
  const principal = input.principal ?? "owner"
  const route = reachRoutesForPrincipal(config, principal)
  const explain = explainApprovalRouting(config, {
    target: input.target,
    principal,
    ...(input.action !== undefined ? { action: input.action } : {}),
    ...(route ? { route } : {}),
  })
  return { path: CONFIG_FILE_PATH(), ...explain }
}

function text(value: object): { content: Array<{ type: "text"; text: string }> } {
  return { content: [{ type: "text", text: JSON.stringify(value) }] }
}

export function registerApprovalRoutingTools(server: McpServer, deps: ApprovalRoutingToolsDeps = {}): void {
  server.tool(
    "approval_routing_explain",
    "Explain how ONE target's approval decision would be delivered, over the " +
      "`approvals.routing` table (`~/.agentproto/config.json`): the routing line " +
      "that answers, the priority level that gave it (exact tool line, the declared " +
      "action's line, the longest matching prefix, the app's default, the owner's " +
      "global `default`, or nothing), the resolved `channels` (route entry ids; empty " +
      "with `channelsFixed` means the session chat surface only, without it the whole " +
      "owner route), the `urgency`, `ttlMs` and `onUndelivered` hints, the level that " +
      "fixed each field, and the load-time warnings the table produces (a channel not " +
      "present in the principal's `reach.routes`, a converted legacy setting). Read-only: " +
      "nothing is written anywhere, and there is " +
      "no tool that writes the routing table; the operator writes it through the CLI " +
      "(`agentproto approvals routing set/unset`) over the daemon's token-gated HTTP route.",
    {
      target: z
        .string()
        .describe(
          'The call\'s canonical target id to resolve (e.g. "app:example-books/post-entry", "action:example-books:create" or "agentproto/file_write").',
        ),
      principal: z
        .string()
        .optional()
        .describe('The principal block to read. Only "owner" is read today; omit for it.'),
      action: z
        .string()
        .optional()
        .describe("The action the tool declares, when it does, so the action's line can answer."),
    },
    async ({ target, principal, action }) => {
      const result = await approvalRoutingExplain(
        { target, ...(principal !== undefined ? { principal } : {}), ...(action !== undefined ? { action } : {}) },
        deps,
      )
      return text(result)
    },
  )
}
