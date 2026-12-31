/**
 * `agent_start`'s operator-label hand-over helpers, shared by the MCP tool and
 * the HTTP route so the two stay one implementation.
 *
 * Deliberately neutral: it carries the refusals of the exclusive-label path,
 * not the supersession report (see `spawn/session-spawn/label-supersession.ts`
 * for the rule that decides who hands a label over).
 */

/** `exclusiveLabel` is held by a live session that must be named back to the caller. */
export function labelInUseError(holderId: string, label: string): { content: { type: "text"; text: string }[]; isError: true } {
  return {
    isError: true,
    content: [{
      type: "text",
      text:
        `agent_start: label_in_use - live session "${holderId}" already carries the ` +
        `operatorLabel "${label}". Pass \`succeeds: "${holderId}"\` to take it over, or pick another label.`,
    }],
  }
}

/** The refusal when another exclusive spawn with this label is already starting. */
export function exclusiveStartingError(): { content: { type: "text"; text: string }[]; isError: true } {
  return { isError: true, content: [{ type: "text", text: "agent_start: label_in_use - an exclusive spawn with this label is already starting." }] }
}
