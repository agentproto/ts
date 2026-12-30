/**
 * The lineage-handover MCP verbs - the explicit half of the generic
 * succession mechanism (see `lineage-handover.ts`).
 *
 * `session_adopt { childIds, from }` re-parents the named children of
 * `from` onto `from`'s DECLARED successor (the row that took over `from`'s
 * position - recorded as `from.succeededBy`). Authorized to the human
 * operator, the declared successor, or an owner/ancestor of `from`.
 *
 * An authorized caller may also pass `to`: it declares the successor on the
 * spot and then does the handover - the repair path for a replacement that
 * was spawned without `succeeds`, so no succession was ever declared. For a
 * non-operator caller, `to` must be the caller itself or one of its recorded
 * descendants.
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { z } from "zod"

import type { SessionDescriptor, SessionsRegistry } from "../sessions/types.js"
import { effectiveCallerSessionId, promptCallerLabel } from "../sessions/owner.js"
import { checkAdoptAuthority, handoverLineage, isLiveSession, isOwnerOrAncestorOf } from "./lineage-handover.js"

export interface RegisterLineageToolsOptions {
  registry: SessionsRegistry
  /** The scoped orchestrator gateway's verified scope, when the call came
   *  through one. */
  callerScope?: { ownerSessionId?: string }
  /** The trusted `?callerSessionId=` identity, when the call carried one. */
  callerSessionId?: string
}

/** Resolve a session by id (exact match only - no fuzzy lookup: an adopt
 *  must name the row explicitly). */
function findById(registry: SessionsRegistry, id: string): SessionDescriptor | undefined {
  return registry.get(id)
}

export function registerLineageTools(server: McpServer, opts: RegisterLineageToolsOptions): void {
  const { registry } = opts
  const effectiveCaller = (): string | undefined =>
    effectiveCallerSessionId(opts.callerScope, opts.callerSessionId)

  server.tool(
    "session_adopt",
    "Lineage handover: adopt the named CHILDREN of a replaced session onto its " +
      "DECLARED successor - the session recorded as that row's successor (the one " +
      "that took over its place in the spawn tree, e.g. after a continue-fresh or an " +
      "`agent_start.succeeds` declaration). The adopted children's `parentSessionId` " +
      "moves, so the successor can DRIVE them (agent_prompt / agent_interrupt / " +
      "session_restart) and their `message_parent` reports reach the successor instead " +
      "of the dead row they were spawned under. The human operator, the declared " +
      "successor, or an owner/ancestor of `from` may run this. When no successor " +
      "was declared, the operator or an owner/ancestor of `from` may pass `to` " +
      "(a live session id) to declare it and adopt in one call; for a non-operator " +
      "caller, `to` must be the caller itself or one of its recorded descendants.",
    {
      from: z
        .string()
        .min(1)
        .describe("The session whose children are being adopted (the replaced row)."),
      childIds: z
        .array(z.string().min(1))
        .min(1)
        .describe("Ids of the children to move onto the successor."),
      to: z
        .string()
        .min(1)
        .optional()
        .describe(
          "The live session that takes over `from`. Declares the succession " +
            "(`from.succeededBy` / `to.succeeds`) before adopting. For a non-operator " +
            "caller, `to` must be the caller itself or one of its recorded descendants. " +
            "Refused when `from` already has a different declared successor, or `to` " +
            "already succeeds another session.",
        ),
    },
    async input => {
      const fail = (text: string) => ({
        content: [{ type: "text" as const, text }],
        isError: true,
      })
      const from = findById(registry, input.from)
      if (!from) {
        return fail(`session_adopt: no session "${input.from}" found.`)
      }
      const caller = effectiveCaller()
      let successorId = from.succeededBy
      if (input.to !== undefined) {
        if (caller !== undefined && !isOwnerOrAncestorOf(registry, caller, from)) {
          return fail(
            `session_adopt: only the human operator or an owner/ancestor of "${from.id}" may name \`to\` (declare the successor) - this call came from session "${caller}".`,
          )
        }
        const target = findById(registry, input.to)
        if (!target) {
          return fail(`session_adopt: no session "${input.to}" found for \`to\`.`)
        }
        if (caller !== undefined && target.id !== caller && !isOwnerOrAncestorOf(registry, caller, target)) {
          return fail(
            `session_adopt: \`to\` must be the calling session ("${caller}") or one of its recorded descendants.`,
          )
        }
        if (target.id === from.id) {
          return fail(`session_adopt: "${from.id}" cannot adopt onto itself.`)
        }
        if (!isLiveSession(target)) {
          return fail(
            `session_adopt: \`to\` session "${target.id}" is not running (status: ${target.status}).`,
          )
        }
        if (from.succeededBy && from.succeededBy !== target.id) {
          return fail(
            `session_adopt: "${from.id}" already has the declared successor "${from.succeededBy}" - ` +
              `refusing to redirect it to "${target.id}".`,
          )
        }
        if (target.succeeds && target.succeeds !== from.id) {
          return fail(
            `session_adopt: \`to\` session "${target.id}" already succeeds "${target.succeeds}".`,
          )
        }
        successorId = target.id
      }
      if (!successorId) {
        return fail(
          `session_adopt: session "${from.id}" has no DECLARED successor - nothing to adopt ` +
            "onto. Declare the succession first (agent_start { succeeds: \"" +
            from.id +
            "\" } by the operator or by the replaced session itself, or a " +
            "session_continue_fresh of that session), or pass `to` as an authorized caller.",
        )
      }
      const successor = findById(registry, successorId)
      if (!successor) {
        return fail(
          `session_adopt: the declared successor "${successorId}" of "${from.id}" no longer exists.`,
        )
      }
      if (successor.id === from.id) {
        return fail(`session_adopt: "${from.id}" cannot adopt onto itself.`)
      }
      const gate = checkAdoptAuthority({
        callerSessionId: caller,
        from,
        successorId,
        registry,
      })
      if (!gate.ok) {
        return fail(`session_adopt: ${gate.message}`)
      }
      const outcome = handoverLineage({
        registry,
        from: from.id,
        to: successor.id,
        childIds: input.childIds,
        reason: "session_adopt",
        actor: promptCallerLabel(caller),
      })
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(
              {
                ok: true,
                from: outcome.from,
                to: outcome.to,
                adopted: outcome.adopted,
                skipped: outcome.skipped,
              },
              null,
              2,
            ),
          },
        ],
      }
    },
  )
}
