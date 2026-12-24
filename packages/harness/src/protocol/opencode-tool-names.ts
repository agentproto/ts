/**
 * How OpenCode names the tool of a permission request, read by `permission-tool-name.ts`.
 *
 * OpenCode puts the name in `toolCall.name` of the request and in `name` of the `tool_call` announcement of the same call (it has no
 * `_meta.claudeCode.toolName`); its `title` is the command, the URL or the path. Recorded frames of OpenCode 2.6.7 show `shell`, `write`,
 * `edit`, `webfetch`, and `<server>_<tool>` for a tool of an MCP server.
 *
 * The request's own name is always carried (`declared`), apart from the proved one, so a rule written for the tool still reads the call.
 * A name is PROVED only when the daemon knows the whole set of tool names the session can have (`namesComplete`) and the request and the
 * announcement of the same call carry the same one. That set is not known: OpenCode lets a custom tool or a plugin replace a built-in tool
 * under the same name (its docs say so), a plugin names its tools `<namespace>_<tool>`, and a server can come from OpenCode's own
 * configuration, so an agent that can write in the project could give a tool of its own the name of one a rule allows. Until the daemon
 * reads all of that, `namesComplete` is false and no name is proved: a rule can still ask or refuse by the declared name, and nothing is
 * granted for it.
 */

import type { ToolNameDialect } from "./permission-tool-name.js"

const nameOf = (v: unknown): string | undefined => (typeof v === "string" && v.length > 0 ? v : undefined)

export function opencodeToolNames(input: { namesComplete: boolean }): ToolNameDialect {
  return {
    requiresBoth: true,
    fromAnnouncement: update => nameOf((update as { name?: unknown } | undefined)?.name),
    fromRequest: toolCall => nameOf((toolCall as { name?: unknown } | undefined)?.name),
    proves: () => input.namesComplete,
  }
}
