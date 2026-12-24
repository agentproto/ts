/** The form Claude Code gives its permission rules (verified): `Tool`, `Tool(spec)`, and a trailing `*` on a tool name for `deny` and `ask`. */

import type { NativeVerdict } from "./types.js"

const TOOL_NAME = /^[A-Za-z][A-Za-z0-9_-]*$/

export interface Rendered { tool: string; spec?: string; text: string }

/** A tool name, a name prefix, or a name and a command pattern, as Claude Code writes it. Undefined: not expressible without changing the meaning. */
export function renderClaudeLine(kind: "exact" | "prefix", name: string, glob: string | undefined, globStar: boolean, verdict: NativeVerdict): Rendered | undefined {
  if (kind === "prefix") {
    // A name prefix with `*` is only for `deny` and `ask`, and takes no command pattern.
    if (verdict === "allow" || glob !== undefined || !TOOL_NAME.test(name)) return undefined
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
