/**
 * Validation of `ui.crossApp`: the tools of OTHER apps a screen may call
 * through the bridge's `callAppTool`. Shape only. Whether the target exists,
 * exposes the tool and lets a page reach it is decided by the daemon per call.
 */

/** Gateway verbs that are never a target tool of a cross-app call. */
const NEVER_CROSS_APP_TOOLS: readonly string[] = ["app_tool_call", "app_link_mint"]

/** The first problem with a `ui.crossApp` value, or undefined when it is well-formed. */
export function crossAppError(value: unknown): string | undefined {
  if (!Array.isArray(value)) {
    return "`ui.crossApp` must be a list of { app, tools } entries."
  }
  const seen = new Set<string>()
  for (const [i, entry] of value.entries()) {
    const where = `\`ui.crossApp[${i}]\``
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      return `${where} must be an object { app, tools }.`
    }
    const { app, tools, ...rest } = entry as Record<string, unknown>
    const extra = Object.keys(rest)
    if (extra.length > 0) {
      return `${where} has unknown key(s): ${extra.join(", ")}.`
    }
    if (typeof app !== "string" || app.trim() === "" || app !== app.trim()) {
      return `${where}.app must be a non-empty app id string.`
    }
    if (seen.has(app)) {
      return `${where}: app '${app}' is declared twice; list its tools in one entry.`
    }
    seen.add(app)
    if (!Array.isArray(tools) || tools.length === 0) {
      return `${where}.tools must be a non-empty list of tool ids.`
    }
    const tooled = new Set<string>()
    for (const tool of tools) {
      if (typeof tool !== "string" || tool.trim() === "" || tool !== tool.trim()) {
        return `${where}.tools must hold non-empty tool id strings.`
      }
      if (NEVER_CROSS_APP_TOOLS.includes(tool)) {
        return `${where}.tools must not include "${tool}": a gateway verb is never a cross-app target.`
      }
      if (tooled.has(tool)) return `${where}.tools lists '${tool}' twice.`
      tooled.add(tool)
    }
  }
  return undefined
}
