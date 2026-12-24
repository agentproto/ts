/**
 * The form Claude Code gives its permission rules. Source: https://code.claude.com/docs/en/permissions (read 24/12), sections
 * "Tool name wildcards" and "Wildcard patterns", and a trial on the pinned version:
 *  - `ask` accepts a glob in the tool-name position (`"*"` matches every tool, `"mcp__*"` every MCP tool) and takes effect in every mode.
 *  - A trailing `*` after a space also matches the bare command, and wrappers such as `timeout` or `nice` are stripped before matching: a rule
 *    on a command may match more than the text says. That is harmless for an `ask`: the daemon decides what it is asked.
 * Only `ask` lines are written (see `types.ts`).
 */

const TOOL_NAME = /^[A-Za-z][A-Za-z0-9_-]*$/

export interface Rendered { tool: string; spec?: string; text: string }

/** Every tool, as an `ask`. */
export const ASK_EVERY_TOOL: Rendered = { tool: "*", text: "*" }

/** A tool name, a name prefix, or a name and a command pattern, as Claude Code writes an `ask`. Undefined: not expressible (the caller asks the tool, or every tool). */
export function renderClaudeAsk(kind: "exact" | "prefix", name: string, glob?: string, globStar = false): Rendered | undefined {
  if (!TOOL_NAME.test(name)) return undefined
  if (kind === "prefix") return glob !== undefined ? undefined : { tool: `${name}*`, text: `${name}*` }
  if (glob === undefined) return { tool: name, text: name }
  // A command pattern: a single line, no parenthesis (they close the pattern).
  if (/[\n\r()]/.test(glob) || glob.length > 190) return undefined
  const spec = globStar ? `${glob}*` : glob
  return spec === "" ? undefined : { tool: name, spec, text: `${name}(${spec})` }
}
