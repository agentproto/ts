/**
 * The tool list a read-only import is allowed to call: the names the server declared `readOnlyHint: true`, as seen when it was added.
 * An action the server adds later is not in the list, so it stays blocked.
 */

export interface ListedTool {
  name: string
  readOnlyHint?: boolean
}

/** `allowTools` accepts patterns, so a name made of pattern characters could open more than itself. */
const PATTERN_CHARS = /[*?[\]{}()!\\]/

export function readOnlyAllowTools(tools: readonly ListedTool[]): string[] {
  const bad = tools.find(t => PATTERN_CHARS.test(t.name))
  if (bad) {
    throw new Error(
      `the server lists an action whose name holds a pattern character (${JSON.stringify(bad.name.slice(0, 40))}): it could allow more than itself, so nothing was saved`,
    )
  }
  // A name listed twice is allowed only if every listing says read-only: doubt blocks.
  const doubtful = new Set(tools.filter(t => t.readOnlyHint !== true).map(t => t.name))
  return [...new Set(tools.filter(t => t.readOnlyHint === true && !doubtful.has(t.name)).map(t => t.name))]
}
