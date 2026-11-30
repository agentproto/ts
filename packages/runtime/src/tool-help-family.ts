/**
 * Fallback answers of `tool_help` / `agentproto help` when a tool has no long
 * doc: the tool's family doc (`tool-docs/`), or a short "close names" message.
 * Kept apart from `tool-help.ts`, which stays free of runtime imports so the
 * bundled-layout test can transpile it alone.
 */

import { DAEMON_TOOL_NAMES } from "./daemon-tool-names.generated.js"
import { TOOL_FAMILY_DOCS } from "./tool-docs/index.js"
import { listToolHelpTopics } from "./tool-help.js"
import { profilesExposingTool } from "./tool-profiles.js"

/** Most close names an unknown-tool answer lists. */
export const MAX_TOOL_SUGGESTIONS = 10

/** Levenshtein distance, two-row. */
function editDistance(a: string, b: string): number {
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i)
  for (let i = 1; i <= a.length; i++) {
    const cur = [i]
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(
        (prev[j] ?? 0) + 1,
        (cur[j - 1] ?? 0) + 1,
        (prev[j - 1] ?? 0) + (a[i - 1] === b[j - 1] ? 0 : 1),
      )
    }
    prev = cur
  }
  return prev[b.length] ?? 0
}

/** At most `limit` known tool names close to `name` (substring match or small
 *  edit distance), closest first. Never the whole list. */
export function suggestToolNames(name: string, limit = MAX_TOOL_SUGGESTIONS): string[] {
  const q = name.toLowerCase()
  const known = new Set<string>([...DAEMON_TOOL_NAMES, ...listToolHelpTopics()])
  const threshold = Math.max(2, Math.floor(q.length / 3))
  const scored: Array<{ tool: string; score: number }> = []
  for (const tool of known) {
    const t = tool.toLowerCase()
    const distance = editDistance(q, t)
    const related = q.length >= 3 && (t.includes(q) || q.includes(t))
    if (related) scored.push({ tool, score: Math.min(distance, threshold) - 0.5 })
    else if (distance <= threshold) scored.push({ tool, score: distance })
  }
  return scored
    .sort((x, y) => x.score - y.score || x.tool.localeCompare(y.tool))
    .slice(0, limit)
    .map(entry => entry.tool)
}

/** True when `name` is a real daemon tool (so a missing doc is not a wrong name). */
export function isKnownDaemonTool(name: string): boolean {
  return (DAEMON_TOOL_NAMES as readonly string[]).includes(name)
}

/** Short answer for a name with neither a long doc nor a family doc. */
export function unknownToolHelpMessage(name: string): string {
  if (isKnownDaemonTool(name)) {
    return (
      `\`${name}\` has no help doc yet; its description and input schema are in tools/list. ` +
      "The `ap-tool-index` skill lists every tool by family."
    )
  }
  const close = suggestToolNames(name)
  return (
    `No help doc for "${name}". ` +
    (close.length > 0 ? `Close names: ${close.join(", ")}. ` : "No close tool name. ") +
    "The `ap-tool-index` skill lists every tool by family."
  )
}

/** Family doc rendered for one tool, or `undefined` when no family documents it. */
export function getToolFamilyHelp(name: string): string | undefined {
  for (const family of TOOL_FAMILY_DOCS) {
    if (!Object.hasOwn(family.tools, name)) continue
    const doc = (family.tools as Record<string, (typeof family.tools)[keyof typeof family.tools]>)[name]
    if (!doc) continue
    const lines: string[] = [`# ${name}`, "", `Family: ${family.title} (\`${family.family}\`). Effect: ${doc.effect}.`, ""]
    lines.push("## Workflow", ...family.workflow.map((step, i) => `${i + 1}. ${step}`), "")
    lines.push("## Examples")
    for (const ex of doc.examples) {
      lines.push(
        `- ${ex.label}`,
        "  ```json",
        `  ${JSON.stringify({ tool: name, args: ex.args })}`,
        "  ```",
        `  Outcome: ${ex.outcome}`,
      )
    }
    lines.push("", `## Returns`, doc.returns)
    if (doc.pitfalls && doc.pitfalls.length > 0) {
      lines.push("", "## Pitfalls", ...doc.pitfalls.map(p => `- ${p}`))
    }
    if (doc.humanGate) {
      lines.push("", "## Human gate", `- When: ${doc.humanGate.when}`, `- Gesture: ${doc.humanGate.action}`)
    }
    const profiles = profilesExposingTool(name)
    if (profiles.length > 0) lines.push("", "## MCP profiles", profiles.join(", "))
    return lines.join("\n").trim()
  }
  return undefined
}
