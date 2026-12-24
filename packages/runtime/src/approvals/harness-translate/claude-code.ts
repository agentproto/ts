/**
 * The form Claude Code gives its permission rules. Source: https://code.claude.com/docs/en/permissions (read 24/12), sections
 * "Tool name wildcards", "What `Read` and `Edit` rules cover", "Wildcard patterns" and "Rule evaluation order":
 *  - `deny` is checked first, then `ask`, then `allow`; "rule specificity doesn't change the order" (a broad deny blocks a narrower allow).
 *  - `deny` and `ask` accept a glob in the tool-name position (`"*"` matches every tool, `"mcp__*"` every MCP tool); an `allow` accepts one
 *    only after a literal `mcp__<server>__` prefix: `"*"`, `"B*"` or `"mcp__*"` as an `allow` are skipped and approve nothing.
 *  - `Edit` rules apply to every built-in tool that edits files; a `Read` deny also blocks Edit and Write (not NotebookEdit); `Read` rules reach Grep and Glob.
 *  - A trailing `*` after a space also matches the bare command, and wrappers such as `timeout` or `nice` are stripped before matching: a rule
 *    on a command may match more than the text says, so only an `ask` is written for a command pattern.
 */

import type { NativeVerdict } from "./types.js"

const TOOL_NAME = /^[A-Za-z][A-Za-z0-9_-]*$/
/** `mcp__<server>__` is complete in the prefix: the only place an `allow` may carry a glob. */
const ALLOW_PREFIX = /^mcp__[A-Za-z0-9_-]+__[A-Za-z0-9_-]*$/

const READ_TOOLS = ["Read", "Grep", "Glob"]
const EDIT_TOOLS = ["Edit", "Write", "NotebookEdit", "MultiEdit"]

/** The tools a native `allow <tool>` pre-approves. */
export const coveredByAllow = (tool: string): string[] => (tool === "Read" ? READ_TOOLS : tool === "Edit" ? EDIT_TOOLS : [tool])
/** The tools a native `deny <tool>` blocks: a `Read` deny also stops Edit and Write, never NotebookEdit. */
export const coveredByDeny = (tool: string): string[] => (tool === "Read" ? [...READ_TOOLS, "Edit", "Write", "MultiEdit"] : tool === "Edit" ? EDIT_TOOLS : [tool])
/** The tools a native `ask <tool>` stops at: wider is allowed for an `ask`. */
export const coveredByAsk = coveredByDeny

export interface Rendered { tool: string; spec?: string; text: string }

/** Every tool, as an `ask` (a `deny` would also remove the tools the rules let through). */
export const ASK_EVERY_TOOL: Rendered = { tool: "*", text: "*" }

/** A tool name, a name prefix, or a name and a command pattern, as Claude Code writes it. Undefined: not expressible without changing the meaning. */
export function renderClaudeLine(kind: "exact" | "prefix", name: string, glob: string | undefined, globStar: boolean, verdict: NativeVerdict): Rendered | undefined {
  if (kind === "prefix") {
    if (glob !== undefined || !TOOL_NAME.test(name)) return undefined
    if (verdict === "allow" && !ALLOW_PREFIX.test(name)) return undefined
    return { tool: `${name}*`, text: `${name}*` }
  }
  if (!TOOL_NAME.test(name)) return undefined
  if (glob === undefined) return { tool: name, text: name }
  // A command pattern: a single line, no parenthesis (they close the pattern).
  if (/[\n\r()]/.test(glob) || glob.length > 190) return undefined
  const spec = globStar ? `${glob}*` : glob
  if (spec === "") return undefined
  return { tool: name, spec, text: `${name}(${spec})` }
}
