/**
 * Validation of `ui.remote`: what the owner may do with this app from a messaging client (AIP-53, "Owner opening from a messaging client").
 * Shape only. Whether an `open` tool is in the host's closed set, and whether it has no approval, a trivial cost and a risk level of at most 1,
 * is the host's check, made against the tool's own TOOL.md at install and on every call.
 */

/** Gateway verbs that are never listed in `ui.remote.open`. */
const NEVER_OPEN_TOOLS: readonly string[] = ["app_tool_call", "app_link_mint"]

/** A plain segment of `ui.remote.page`: letters, digits, `.`, `_`, `~`, `-`; never `.` or `..` alone. */
const PAGE_SEGMENT_RE = /^[A-Za-z0-9._~-]+$/

function toolListError(where: string, list: unknown): string | undefined {
  if (!Array.isArray(list)) return `${where} must be a list of tool ids.`
  const seen = new Set<string>()
  for (const tool of list) {
    if (typeof tool !== "string" || tool === "" || tool !== tool.trim()) {
      return `${where} must hold non-empty tool id strings with no surrounding whitespace.`
    }
    if (seen.has(tool)) return `${where} lists '${tool}' twice.`
    seen.add(tool)
  }
  return undefined
}

/** The first problem with a `ui.remote` value, or undefined when it is well-formed. `uiTools` is the app's `ui.tools`. */
export function remoteError(value: unknown, uiTools: readonly string[]): string | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return "`ui.remote` must be an object { open?, close?, page? }."
  }
  const { open, close, page, ...rest } = value as Record<string, unknown>
  const extra = Object.keys(rest)
  if (extra.length > 0) return `\`ui.remote\` has unknown key(s): ${extra.join(", ")}.`
  if (open !== undefined) {
    const problem = toolListError("`ui.remote.open`", open)
    if (problem !== undefined) return problem
    for (const tool of open as string[]) {
      if (NEVER_OPEN_TOOLS.includes(tool)) return `\`ui.remote.open\` must not include "${tool}": a gateway verb is never opened to the owner.`
      if (!uiTools.includes(tool)) return `\`ui.remote.open\` lists '${tool}', which is not in \`ui.tools\`.`
    }
  }
  if (close !== undefined) {
    const problem = toolListError("`ui.remote.close`", close)
    if (problem !== undefined) return problem
  }
  if (page !== undefined) {
    if (typeof page !== "string" || page === "") return "`ui.remote.page` must be a non-empty relative path of plain segments."
    for (const segment of page.split("/")) {
      if (segment === "" || segment === "." || segment === ".." || !PAGE_SEGMENT_RE.test(segment)) {
        return "`ui.remote.page` must be a relative path of plain segments (letters, digits, `.`, `_`, `~`, `-`), with no empty, `.` or `..` segment, no `?` and no `#`."
      }
    }
  }
  return undefined
}
