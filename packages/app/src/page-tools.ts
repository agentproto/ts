/**
 * `ui.pageTools`: bundled tools the app's own page may call and an agent
 * session may not. The list is separate from `ui.tools`: a daemon that does not
 * know the field sees the tool in no list and refuses every caller.
 */

/** Ids that can never be page-only: gateway and approval tools, imported ids. */
function reservedIdProblem(id: string): string | undefined {
  if (id === "app_tool_call" || id === "app_link_mint") return `'${id}' is a privileged daemon action`
  if (/^approval/.test(id)) return `an id starting with 'approval' decides approvals, which never goes through an app page`
  if (id.startsWith("imported:")) return `'${id}' is an imported tool, which an agent reaches through its own door`
  return undefined
}

/**
 * Why `ui.pageTools` is invalid, or undefined. `bundledToolIds` are the ids of
 * the app's own TOOL.md files; `elsewhere` are the ids the same app lists in
 * `ui.tools`, `ui.renders`, `ui.toolScope` and `exposes.tools`.
 */
export function pageToolsError(
  pageTools: unknown,
  ctx: { readonly bundledToolIds: readonly string[]; readonly elsewhere: ReadonlyMap<string, string> },
): string | undefined {
  if (pageTools === undefined) return undefined
  if (!Array.isArray(pageTools)) return "`ui.pageTools` must be an array of tool ids."
  const seen = new Set<string>()
  for (const id of pageTools as unknown[]) {
    if (typeof id !== "string" || id.trim() === "") return "`ui.pageTools` entries must be non-empty strings."
    const reserved = reservedIdProblem(id)
    if (reserved !== undefined) return `\`ui.pageTools\` entry ${reserved}.`
    if (seen.has(id)) return `\`ui.pageTools\` lists '${id}' twice.`
    seen.add(id)
    const where = ctx.elsewhere.get(id)
    if (where !== undefined) return `\`ui.pageTools\` entry '${id}' is also in \`${where}\`: a page-only tool is in no other list.`
    if (!ctx.bundledToolIds.includes(id)) {
      return `\`ui.pageTools\` entry '${id}' is not one of the app's own tools (.agentproto/tools/${id}/TOOL.md).`
    }
  }
  return undefined
}
