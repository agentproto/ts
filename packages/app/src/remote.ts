/**
 * Validation of `ui.remote`: what the owner may do with this app from a messaging client (AIP-53, "Owner opening from a messaging client").
 * Shape only. Whether an `open` tool is in the host's closed set, and whether it has no approval, a trivial cost and a risk level of at most 1,
 * is the host's check, made against the tool's own TOOL.md at install and on every call.
 */

/** Gateway verbs that are never listed in `ui.remote.open`. */
const NEVER_OPEN_TOOLS: readonly string[] = ["app_tool_call", "app_link_mint"]

/**
 * The grammar of `ui.remote.page` is the one of the daemon's sub-path parser (`apps/ui-page-path.ts` of `@agentproto/runtime`; a test there
 * keeps the two equal). The characters are the spec's (letters, digits, `.`, `_`, `~`, `-`); the length, the number of segments and the
 * reserved names are host rules, and a value that breaks one is refused here, with the rule named.
 */
const PAGE_SEGMENT_RE = /^[A-Za-z0-9._~-]+$/
const PAGE_MAX_SEGMENTS = 4
const PAGE_MAX_SEGMENT_LENGTH = 64
const PAGE_RESERVED = new Set(["assets", "tool-call", "external-blob", "ui"])

/** Why one segment of `ui.remote.page` is refused, or undefined. */
function pageSegmentProblem(segment: string): string | undefined {
  if (segment === "" || /^\.+$/.test(segment) || !PAGE_SEGMENT_RE.test(segment)) {
    return `segment "${segment.slice(0, 40)}" is not plain: use letters, digits, \`.\`, \`_\`, \`~\`, \`-\`, with no empty segment and no \`.\`/\`..\`, \`?\` or \`#\``
  }
  if (segment.length > PAGE_MAX_SEGMENT_LENGTH) return `segment "${segment.slice(0, 40)}…" is longer than ${PAGE_MAX_SEGMENT_LENGTH} characters (a host rule)`
  const lower = segment.toLowerCase()
  if (PAGE_RESERVED.has(lower) || lower.startsWith("manifest") || lower.startsWith("icon")) {
    return `segment "${segment}" is reserved by the host (\`assets\`, \`tool-call\`, \`external-blob\`, \`ui\`, \`manifest*\`, \`icon*\`)`
  }
  return undefined
}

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
    const segments = page.split("/")
    if (segments.length > PAGE_MAX_SEGMENTS) return `\`ui.remote.page\` has more than ${PAGE_MAX_SEGMENTS} segments (a host rule).`
    for (const segment of segments) {
      const problem = pageSegmentProblem(segment)
      if (problem !== undefined) return `\`ui.remote.page\`: ${problem}.`
    }
  }
  return undefined
}
